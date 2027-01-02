import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../src/storage/store.js';
import { AccountQueueManager } from '../src/engine/account-queue.js';
import { ProxyError } from '../src/browser/browser-manager.js';
import { createHttpServer } from '../src/server/http-server.js';

test('HTTP server handles accounts, bulk group paste, templates preview, posts, settings, and pause toggle', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'fb-http-'));
  const publicDir = await fs.mkdtemp(path.join(os.tmpdir(), 'fb-pub-'));
  await fs.writeFile(path.join(publicDir, 'index.html'), '<h1>Bảng điều khiển</h1>', 'utf8');

  const store = new Store(dir);
  await store.init();
  const browserManager = { isManualLoginActive: () => false, openManualLogin: async () => {}, closeManualLogin: async () => {} };
  const adapter = { checkSession: async () => ({ ok: true, fbProfileName: 'Test', fbProfileUrl: '' }) };
  const queue = new AccountQueueManager({ store, browserManager });
  const workflows = {
    runDailyPostSlot: async () => ({ posted: 0, pending: 0, skipped: 0 }),
    runNotificationAndReplyScan: async () => ({ replied: 0, promoted: 0 }),
    runAutoBump: async () => ({ bumped: 0 }),
  };

  const server = createHttpServer({ store, browserManager, adapter, queue, workflows, publicDir });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  const base = `http://127.0.0.1:${port}`;

  try {
    const htmlRes = await fetch(`${base}/`);
    assert.equal(htmlRes.status, 200);
    assert.ok((await htmlRes.text()).includes('Bảng điều khiển'));

    const accRes = await fetch(`${base}/api/accounts`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Nick 1' }),
    });
    const acc = await accRes.json();
    assert.equal(acc.name, 'Nick 1');

    const bulkRes = await fetch(`${base}/api/groups/bulk`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        accountId: acc.id,
        rawText: 'https://m.facebook.com/groups/nhom1/?ref=share\nhttps://www.facebook.com/groups/nhom1/\nhttps://fb.com/groups/nhom2',
      }),
    });
    const bulkData = await bulkRes.json();
    assert.equal(bulkData.added.length, 2);

    const prevRes = await fetch(`${base}/api/templates/preview`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: '{Chào|Chào}' }),
    });
    assert.equal((await prevRes.json()).rendered, 'Chào');

    const postRes = await fetch(`${base}/api/posts`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ accountId: acc.id, postUrl: 'https://www.facebook.com/groups/nhom1/posts/123', contentSnippet: 'Bài cũ' }),
    });
    assert.equal(postRes.status, 201);

    const pauseRes = await fetch(`${base}/api/actions/toggle-pause`, { method: 'POST' });
    assert.equal((await pauseRes.json()).masterPaused, true);

    const stateRes = await fetch(`${base}/api/state`);
    const snap = await stateRes.json();
    assert.equal(snap.accounts.length, 1);
    assert.equal(snap.groups.length, 2);
    assert.equal(snap.posts.length, 1);
    assert.equal(snap.settings.masterPaused, true);
  } finally {
    server.close();
  }
});

async function setupTestServer({ checkIpFn, openManualLogin } = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'fb-http-proxy-'));
  const publicDir = await fs.mkdtemp(path.join(os.tmpdir(), 'fb-pub-proxy-'));
  await fs.writeFile(path.join(publicDir, 'index.html'), '<h1>Dashboard</h1>', 'utf8');

  const store = new Store(dir);
  await store.init();

  const calls = {
    resetAccountNetwork: [],
    closePersistentContext: [],
    openManualLogin: [],
    clearAccount: [],
  };

  const browserManager = {
    isManualLoginActive: () => false,
    openManualLogin: async (id, onClose) => {
      calls.openManualLogin.push(id);
      if (openManualLogin) return openManualLogin(id, onClose);
    },
    closeManualLogin: async () => {},
    resetAccountNetwork: async (id) => {
      calls.resetAccountNetwork.push(id);
    },
    closePersistentContext: async (id) => {
      calls.closePersistentContext.push(id);
    },
  };

  const adapter = { checkSession: async () => ({ ok: true, fbProfileName: 'Test', fbProfileUrl: '' }) };
  const queue = new AccountQueueManager({ store, browserManager });
  const origClear = queue.clearAccount.bind(queue);
  queue.clearAccount = (id) => {
    calls.clearAccount.push(id);
    return origClear(id);
  };

  const workflows = {
    runDailyPostSlot: async () => ({ posted: 0, pending: 0, skipped: 0 }),
    runNotificationAndReplyScan: async () => ({ replied: 0, promoted: 0 }),
    runAutoBump: async () => ({ bumped: 0 }),
  };

  const server = createHttpServer({
    store,
    browserManager,
    adapter,
    queue,
    workflows,
    publicDir,
    ...(checkIpFn ? { checkIpFn } : {}),
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  return { server, base, store, calls };
}

test('POST /api/accounts defaults all accounts to direct home IP unless proxy provided, and validates proxy inputs', async () => {
  const { server, base } = await setupTestServer();
  try {
    const r1 = await fetch(`${base}/api/accounts`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Nick 1' }),
    });
    assert.equal(r1.status, 201);
    const a1 = await r1.json();
    assert.equal(a1.network.mode, 'direct');

    const r2 = await fetch(`${base}/api/accounts`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Nick 2' }),
    });
    assert.equal(r2.status, 201);
    const a2 = await r2.json();
    assert.equal(a2.network.mode, 'direct');
    assert.deepEqual(a2.conflicts, []);

    const r3 = await fetch(`${base}/api/accounts`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Nick 3', rawProxy: '103.10.10.10:8080:u:p' }),
    });
    assert.equal(r3.status, 201);
    const a3 = await r3.json();
    assert.equal(a3.network.mode, 'proxy');
    assert.equal(a3.network.host, '103.10.10.10');
    assert.equal(a3.network.port, 8080);

    // Partial proxy host without port -> 400
    const badPartial = await fetch(`${base}/api/accounts`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Nick Bad', network: { mode: 'proxy', host: '1.2.3.4' } }),
    });
    assert.equal(badPartial.status, 400);

    // Invalid rawProxy -> 400
    const badRaw = await fetch(`${base}/api/accounts`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Nick Bad Raw', rawProxy: 'not-valid' }),
    });
    assert.equal(badRaw.status, 400);
  } finally {
    server.close();
  }
});

test('PUT /api/accounts/:id parses rawProxy with :/@ in password, resets network, never leaks password, and rejects malformed rawProxy', async () => {
  const { server, base, store, calls } = await setupTestServer();
  try {
    const createRes = await fetch(`${base}/api/accounts`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Nick Proxy' }),
    });
    const acc = await createRes.json();

    const putRes = await fetch(`${base}/api/accounts/${acc.id}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ rawProxy: '103.1.2.3:8080:u1:p@ss:123' }),
    });
    assert.equal(putRes.status, 200);
    const updated = await putRes.json();
    assert.equal(updated.network.mode, 'proxy');
    assert.equal(updated.network.host, '103.1.2.3');
    assert.equal(updated.network.port, 8080);
    assert.equal(updated.network.username, 'u1');
    assert.equal(updated.network.hasPassword, true);
    assert.equal(updated.network.password, undefined);
    assert.deepEqual(calls.resetAccountNetwork, [acc.id]);

    // Verify stored password intact internally, but NEVER in /api/state or logs
    assert.equal(store.getAccount(acc.id).network.password, 'p@ss:123');
    const stateJson = JSON.stringify(await (await fetch(`${base}/api/state`)).json());
    assert.equal(stateJson.includes('p@ss:123'), false);

    // Malformed rawProxy -> 400 and store unchanged
    const badPut = await fetch(`${base}/api/accounts/${acc.id}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'ShouldNotMutate', rawProxy: 'bad-proxy' }),
    });
    assert.equal(badPut.status, 400);
    assert.equal(store.getAccount(acc.id).name, 'Nick Proxy');
    assert.equal(store.getAccount(acc.id).network.host, '103.1.2.3');

    // Nonexistent account -> 404
    const notFound = await fetch(`${base}/api/accounts/acc_missing`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'X' }),
    });
    assert.equal(notFound.status, 404);
  } finally {
    server.close();
  }
});

test('PUT /api/accounts/:id allows temporary DUPLICATE_DIRECT role swap and surfaces conflicts in /api/state when strictIpIsolation is enabled; disabling closes context', async () => {
  const { server, base, store, calls } = await setupTestServer();
  try {
    store.updateSettings({ strictIpIsolation: true });
    const a1 = await (
      await fetch(`${base}/api/accounts`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Nick 1' }),
      })
    ).json();
    const a2 = await (
      await fetch(`${base}/api/accounts`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Nick 2', rawProxy: '103.1.2.3:8080' }),
      })
    ).json();

    // Set 2nd enabled account to direct -> 200 with DUPLICATE_DIRECT conflict
    const swapRes = await fetch(`${base}/api/accounts/${a2.id}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ network: { mode: 'direct' } }),
    });
    assert.equal(swapRes.status, 200);
    const swapped = await swapRes.json();
    assert.ok(Array.isArray(swapped.conflicts));
    assert.ok(swapped.conflicts.some((c) => c.code === 'DUPLICATE_DIRECT'));

    const state = await (await fetch(`${base}/api/state`)).json();
    const s1 = state.accounts.find((a) => a.id === a1.id);
    const s2 = state.accounts.find((a) => a.id === a2.id);
    assert.ok(s1.networkConflicts.some((c) => c.code === 'DUPLICATE_DIRECT'));
    assert.ok(s2.networkConflicts.some((c) => c.code === 'DUPLICATE_DIRECT'));

    // Disabling a2 clears queue, closes persistent context, and resolves conflict for a1
    const disableRes = await fetch(`${base}/api/accounts/${a2.id}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ enabled: false }),
    });
    assert.equal(disableRes.status, 200);
    assert.ok(calls.clearAccount.includes(a2.id));
    assert.ok(calls.closePersistentContext.includes(a2.id));

    const stateAfter = await (await fetch(`${base}/api/state`)).json();
    const s1After = stateAfter.accounts.find((a) => a.id === a1.id);
    assert.equal(s1After.networkConflicts.length, 0);
  } finally {
    server.close();
  }
});

test('POST /api/accounts/:id/check-ip updates IP state and detects DUPLICATE_EXIT_IP when strictIpIsolation is enabled', async () => {
  const { server, base, store } = await setupTestServer({
    checkIpFn: async () => ({ ok: true, ip: '203.0.113.55', latencyMs: 42 }),
  });
  try {
    store.updateSettings({ strictIpIsolation: true });
    const a1 = await (
      await fetch(`${base}/api/accounts`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Nick 1' }),
      })
    ).json();
    const a2 = await (
      await fetch(`${base}/api/accounts`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Nick 2', rawProxy: '103.10.10.10:8080:u:p' }),
      })
    ).json();

    const c1 = await (await fetch(`${base}/api/accounts/${a1.id}/check-ip`, { method: 'POST' })).json();
    assert.equal(c1.ok, true);
    assert.equal(c1.ip, '203.0.113.55');
    assert.equal(c1.account.network.lastCheckedIp, '203.0.113.55');
    assert.equal(c1.account.network.lastCheckOk, true);
    assert.equal(c1.conflicts.length, 0);

    const c2 = await (await fetch(`${base}/api/accounts/${a2.id}/check-ip`, { method: 'POST' })).json();
    assert.equal(c2.ok, true);
    assert.equal(c2.ip, '203.0.113.55');
    assert.equal(c2.account.network.lastCheckedIp, '203.0.113.55');
    assert.equal(c2.account.network.lastCheckOk, true);
    assert.equal(c2.account.network.password, undefined);
    assert.ok(c2.conflicts.some((c) => c.code === 'DUPLICATE_EXIT_IP'));
  } finally {
    server.close();
  }
});

test('GET /api/state computes duplicateGroupUrls across enabled groups on >= 2 accounts', async () => {
  const { server, base } = await setupTestServer();
  try {
    const a1 = await (
      await fetch(`${base}/api/accounts`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Nick 1' }),
      })
    ).json();
    const a2 = await (
      await fetch(`${base}/api/accounts`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Nick 2' }),
      })
    ).json();

    const g1 = await (
      await fetch(`${base}/api/groups`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ accountId: a1.id, url: 'https://m.facebook.com/groups/sharedgroup/?ref=share' }),
      })
    ).json();
    const g2 = await (
      await fetch(`${base}/api/groups`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ accountId: a2.id, url: 'https://www.facebook.com/groups/sharedgroup/' }),
      })
    ).json();

    const state1 = await (await fetch(`${base}/api/state`)).json();
    assert.deepEqual(state1.duplicateGroupUrls, ['https://www.facebook.com/groups/sharedgroup']);

    await fetch(`${base}/api/groups/${g2.id}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ enabled: false }),
    });

    const state2 = await (await fetch(`${base}/api/state`)).json();
    assert.deepEqual(state2.duplicateGroupUrls, []);
    assert.ok(g1.id);
  } finally {
    server.close();
  }
});

test('POST /api/accounts/:id/login/open returns 400 on ProxyError and DELETE resets account network', async () => {
  const { server, base, calls } = await setupTestServer({
    openManualLogin: async () => {
      throw new ProxyError('Proxy không hoạt động hoặc trùng IP', 'IP_CONFLICT');
    },
  });
  try {
    const a1 = await (
      await fetch(`${base}/api/accounts`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Nick 1' }),
      })
    ).json();

    const openRes = await fetch(`${base}/api/accounts/${a1.id}/login/open`, { method: 'POST' });
    assert.equal(openRes.status, 400);
    const openData = await openRes.json();
    assert.equal(openData.ok, false);
    assert.equal(openData.code, 'IP_CONFLICT');
    assert.ok(openData.error.includes('Proxy'));

    const delRes = await fetch(`${base}/api/accounts/${a1.id}`, { method: 'DELETE' });
    assert.equal(delRes.status, 200);
    assert.ok(calls.resetAccountNetwork.includes(a1.id));
  } finally {
    server.close();
  }
});

test('POST /api/accounts/:id/browser/open and browser/close open/close per-account Facebook Chrome cleanly', async () => {
  let manualOpen = false;
  const { server, base, calls } = await setupTestServer({
    openManualLogin: async () => {
      manualOpen = true;
    },
  });
  try {
    const a1 = await (
      await fetch(`${base}/api/accounts`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Quang Đức' }),
      })
    ).json();

    const openRes = await fetch(`${base}/api/accounts/${a1.id}/browser/open`, { method: 'POST' });
    assert.equal(openRes.status, 200);
    assert.equal((await openRes.json()).ok, true);
    assert.equal(manualOpen, true);
    assert.ok(calls.openManualLogin.includes(a1.id));

    const closeRes = await fetch(`${base}/api/accounts/${a1.id}/browser/close`, { method: 'POST' });
    assert.equal(closeRes.status, 200);
    assert.equal((await closeRes.json()).ok, true);

    const missingRes = await fetch(`${base}/api/accounts/acc_missing/browser/open`, { method: 'POST' });
    assert.equal(missingRes.status, 404);
  } finally {
    server.close();
  }
});
