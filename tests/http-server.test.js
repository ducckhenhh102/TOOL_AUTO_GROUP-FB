import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../src/storage/store.js';
import { AccountQueueManager } from '../src/engine/account-queue.js';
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
