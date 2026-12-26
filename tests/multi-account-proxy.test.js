import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { BrowserManager, ProxyError } from '../src/browser/browser-manager.js';
import { Socks5BridgeManager } from '../src/core/network.js';
import { AccountQueueManager, PRIORITY } from '../src/engine/account-queue.js';
import { RealtimeWatcher } from '../src/engine/realtime-watcher.js';
import { WorkflowRunner } from '../src/engine/workflows.js';
import { Store } from '../src/storage/store.js';
import { startApp } from '../src/index.js';

function createMockContext({ onClose, onNewPage } = {}) {
  let closed = false;
  const closeListeners = [];
  const watcherPage = {
    setDefaultTimeout: () => {},
    goto: async () => {},
    isClosed: () => closed,
  };
  const ctx = {
    pages: () => [watcherPage],
    newPage: async () => {
      if (onNewPage) onNewPage();
      return {
        setDefaultTimeout: () => {},
        goto: async () => {},
        close: async () => {},
      };
    },
    on: (event, cb) => {
      if (event === 'close') closeListeners.push(cb);
    },
    close: async () => {
      if (closed) return;
      closed = true;
      if (onClose) onClose();
    },
    emitCloseForTest: () => {
      closed = true;
      for (const cb of closeListeners) cb();
    },
    isClosedForTest: () => closed,
  };
  return ctx;
}

async function canConnectTcp(host, port) {
  return new Promise((resolve) => {
    const sock = net.createConnection({ host, port });
    sock.once('connect', () => {
      sock.destroy();
      resolve(true);
    });
    sock.once('error', () => {
      sock.destroy();
      resolve(false);
    });
  });
}

test('3-account isolated launch attaches distinct viewports, exact proxy options, SOCKS5 bridge, and proxy-only WebRTC flags', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'fb-bm-3acc-'));
  const store = new Store(dir);
  await store.init();

  const accDirect = store.upsertAccount({
    id: 'acc-direct',
    name: 'Direct Nick',
    status: 'READY',
    network: { mode: 'direct' },
  });
  const accHttp = store.upsertAccount({
    id: 'acc-http',
    name: 'HTTP Proxy Nick',
    status: 'READY',
    network: {
      mode: 'proxy',
      protocol: 'http',
      host: '10.10.0.2',
      port: 8080,
      username: 'httpUser',
      password: 'httpPass@:1',
    },
  });
  const accSocksAuth = store.upsertAccount({
    id: 'acc-socks-auth',
    name: 'SOCKS5 Auth Nick',
    status: 'READY',
    network: {
      mode: 'proxy',
      protocol: 'socks5',
      host: '10.10.0.3',
      port: 1080,
      username: 'socksUser',
      password: 'socksPass@:2',
    },
  });
  const accSocksNoAuth = store.upsertAccount({
    id: 'acc-socks-noauth',
    name: 'SOCKS5 Open Nick',
    status: 'READY',
    network: {
      mode: 'proxy',
      protocol: 'socks5',
      host: '10.10.0.4',
      port: 1081,
    },
  });

  const launchCalls = new Map();
  const bm = new BrowserManager({
    profilesDir: store.profilesDir,
    store,
    checkIpFn: async (netCfg) => {
      if (netCfg.mode === 'direct') return { ok: true, ip: '198.51.100.1', latencyMs: 5 };
      if (netCfg.host === '10.10.0.2') return { ok: true, ip: '203.0.113.2', latencyMs: 5 };
      if (netCfg.host === '10.10.0.3') return { ok: true, ip: '203.0.113.3', latencyMs: 5 };
      return { ok: true, ip: '203.0.113.4', latencyMs: 5 };
    },
    launchPersistentContext: async (profileDir, opts) => {
      const accountId = path.basename(profileDir);
      launchCalls.set(accountId, opts);
      return createMockContext();
    },
  });

  try {
    await bm.withAccountPage(accDirect.id, { headless: true }, async () => {});
    await bm.withAccountPage(accHttp.id, { headless: true }, async () => {});
    await bm.ensurePersistentContext(accSocksAuth.id, { headless: true });
    await bm.withAccountPage(accSocksNoAuth.id, { headless: true }, async () => {});

    const directOpts = launchCalls.get(accDirect.id);
    const httpOpts = launchCalls.get(accHttp.id);
    const socksAuthOpts = launchCalls.get(accSocksAuth.id);
    const socksNoAuthOpts = launchCalls.get(accSocksNoAuth.id);

    // Distinct viewports per account
    const viewportKeys = new Set(
      [directOpts, httpOpts, socksAuthOpts, socksNoAuthOpts].map((o) => `${o.viewport.width}x${o.viewport.height}`)
    );
    assert.equal(viewportKeys.size, 4);
    assert.deepEqual(directOpts.viewport, accDirect.viewport);
    assert.deepEqual(httpOpts.viewport, accHttp.viewport);
    assert.deepEqual(socksAuthOpts.viewport, accSocksAuth.viewport);

    // Exact proxy options
    assert.equal(directOpts.proxy, undefined);
    assert.deepEqual(httpOpts.proxy, {
      server: 'http://10.10.0.2:8080',
      username: 'httpUser',
      password: 'httpPass@:1',
    });
    assert.match(socksAuthOpts.proxy.server, /^http:\/\/127\.0\.0\.1:\d+$/);
    assert.equal('username' in socksAuthOpts.proxy, false);
    assert.equal('password' in socksAuthOpts.proxy, false);
    assert.deepEqual(socksNoAuthOpts.proxy, { server: 'socks5://10.10.0.4:1081' });

    // Local SOCKS5 bridge is live while persistent context is active
    const bridgePort = Number(new URL(socksAuthOpts.proxy.server).port);
    assert.equal(await canConnectTcp('127.0.0.1', bridgePort), true);

    // WebRTC leak protection flags ONLY on proxy accounts
    const webrtcFlags = [
      '--force-webrtc-ip-handling-policy=disable_non_proxied_udp',
      '--enforce-webrtc-ip-permission-check',
    ];
    for (const flag of webrtcFlags) {
      assert.equal(directOpts.args.includes(flag), false);
      assert.equal(httpOpts.args.includes(flag), true);
      assert.equal(socksAuthOpts.args.includes(flag), true);
      assert.equal(socksNoAuthOpts.args.includes(flag), true);
    }

    // No-store backward compatibility and HTTP proxy without auth
    let noStoreOpts;
    const bmNoStore = new BrowserManager({
      profilesDir: dir,
      launchPersistentContext: async (_d, opts) => {
        noStoreOpts = opts;
        return createMockContext();
      },
    });
    await bmNoStore.withAccountPage('legacy-nostore', { headless: true }, async () => {});
    assert.deepEqual(noStoreOpts.viewport, { width: 1366, height: 768 });
    assert.equal(noStoreOpts.proxy, undefined);
    assert.equal(noStoreOpts.args.includes(webrtcFlags[0]), false);

    await bm.closeAll();
    assert.equal(await canConnectTcp('127.0.0.1', bridgePort), false);
  } finally {
    await bm.closeAll();
  }
});

test('Gate 1 fails closed on invalid or dead proxy even when strictIpIsolation is false across all 3 launch paths', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'fb-bm-gate1-'));
  const store = new Store(dir);
  await store.init();
  store.updateSettings({ strictIpIsolation: false });

  const invalidProxyAcc = store.upsertAccount({
    id: 'acc-invalid',
    name: 'Invalid Proxy',
    network: { mode: 'proxy', protocol: 'http', host: '', port: 0 },
  });
  const deadProxyAcc = store.upsertAccount({
    id: 'acc-dead',
    name: 'Dead Proxy',
    network: {
      mode: 'proxy',
      protocol: 'socks5',
      host: '10.20.30.40',
      port: 1080,
      username: 'user1',
      password: 'superSecretPassword123',
    },
  });

  let launchCount = 0;
  let checkCalls = 0;
  const bm = new BrowserManager({
    profilesDir: store.profilesDir,
    store,
    checkIpFn: async () => {
      checkCalls += 1;
      await new Promise((r) => setTimeout(r, 20));
      return {
        ok: false,
        errorCode: 'PROXY_AUTH_FAILED',
        message: 'Xác thực proxy thất bại (leaked? superSecretPassword123)',
      };
    },
    launchPersistentContext: async () => {
      launchCount += 1;
      return createMockContext();
    },
  });

  try {
    // Invalid proxy blocked on all 3 paths without launching Chrome
    await assert.rejects(
      () => bm.ensurePersistentContext(invalidProxyAcc.id, { headless: true }),
      (err) => err instanceof ProxyError && err.code === 'INVALID_PROXY'
    );
    await assert.rejects(
      () => bm.withAccountPage(invalidProxyAcc.id, { headless: true }, async () => {}),
      (err) => err instanceof ProxyError && err.code === 'INVALID_PROXY'
    );
    await assert.rejects(
      () => bm.openManualLogin(invalidProxyAcc.id),
      (err) => err instanceof ProxyError && err.code === 'INVALID_PROXY'
    );
    assert.equal(bm.isManualLoginActive(invalidProxyAcc.id), false);

    // Dead proxy blocked fail-closed even with strictIpIsolation=false across all 3 paths
    await assert.rejects(
      () => bm.ensurePersistentContext(deadProxyAcc.id, { headless: true }),
      (err) =>
        err instanceof ProxyError &&
        err.code === 'PROXY_ERROR' &&
        !err.message.includes('superSecretPassword123')
    );
    await assert.rejects(
      () => bm.withAccountPage(deadProxyAcc.id, { headless: true }, async () => {}),
      (err) =>
        err instanceof ProxyError &&
        err.code === 'PROXY_ERROR' &&
        !err.message.includes('superSecretPassword123')
    );
    await assert.rejects(
      () => bm.openManualLogin(deadProxyAcc.id),
      (err) =>
        err instanceof ProxyError &&
        err.code === 'PROXY_ERROR' &&
        !err.message.includes('superSecretPassword123')
    );
    assert.equal(bm.isManualLoginActive(deadProxyAcc.id), false);
    assert.equal(launchCount, 0);

    // Password must not leak into stored error or client snapshot
    const savedDead = store.getAccount(deadProxyAcc.id);
    assert.equal(savedDead.network.lastCheckOk, false);
    assert.equal(savedDead.network.lastCheckError.includes('superSecretPassword123'), false);

    // Concurrent _verifyAccountNetwork calls share 1 in-flight IP check promise
    const callsBefore = checkCalls;
    const [r1, r2] = await Promise.allSettled([
      bm._verifyAccountNetwork(deadProxyAcc.id, { forceCheck: true }),
      bm._verifyAccountNetwork(deadProxyAcc.id, { forceCheck: true }),
    ]);
    assert.equal(r1.status, 'rejected');
    assert.equal(r2.status, 'rejected');
    assert.equal(checkCalls - callsBefore, 1);
  } finally {
    await bm.closeAll();
  }
});

test('Gate 2 enforces DUPLICATE_DIRECT (including legacy db.json), DUPLICATE_PROXY, DUPLICATE_EXIT_IP, role swap, relaxation, and direct IP-check warning tolerance', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'fb-bm-gate2-'));
  // Seed legacy db.json with 2 accounts missing network/viewport -> both default to direct
  await fs.writeFile(
    path.join(dir, 'db.json'),
    JSON.stringify({
      accounts: [
        { id: 'leg-1', name: 'Legacy 1', status: 'READY', enabled: true },
        { id: 'leg-2', name: 'Legacy 2', status: 'READY', enabled: true },
      ],
    }),
    'utf8'
  );

  const store = new Store(dir);
  await store.init();
  store.updateSettings({ strictIpIsolation: true });

  let launchCount = 0;
  let directIpMode = 'ok';
  const bm = new BrowserManager({
    profilesDir: store.profilesDir,
    store,
    checkIpFn: async (netCfg) => {
      if (netCfg.mode === 'direct') {
        if (directIpMode === 'fail') {
          return { ok: false, errorCode: 'IP_CHECK_FAILED', message: 'ipify timeout' };
        }
        return { ok: true, ip: '198.51.100.50', latencyMs: 10 };
      }
      if (netCfg.host === 'proxy-colliding.local') {
        return { ok: true, ip: '198.51.100.50', latencyMs: 10 };
      }
      return { ok: true, ip: '203.0.113.88', latencyMs: 10 };
    },
    launchPersistentContext: async () => {
      launchCount += 1;
      return createMockContext();
    },
  });

  try {
    // 1. Legacy db.json with 2 direct accounts -> blocked with IP_CONFLICT when strictIpIsolation=true
    await assert.rejects(
      () => bm.withAccountPage('leg-1', { headless: true }, async () => {}),
      (err) => err instanceof ProxyError && err.code === 'IP_CONFLICT'
    );
    assert.equal(launchCount, 0);

    // 2. Role swap partial state: leg-2 moved to proxy using same proxy as another account -> DUPLICATE_PROXY
    const proxyA = store.upsertAccount({
      id: 'proxy-a',
      name: 'Proxy A',
      network: { mode: 'proxy', protocol: 'http', host: 'proxy1.local', port: 8080 },
    });
    store.updateAccountNetwork('leg-2', { mode: 'proxy', protocol: 'http', host: 'PROXY1.local', port: 8080 });
    await assert.rejects(
      () => bm.ensurePersistentContext('leg-2', { headless: true }),
      (err) => err instanceof ProxyError && err.code === 'IP_CONFLICT'
    );
    assert.equal(launchCount, 0);

    // 3. Complete role swap: leg-2 gets unique proxy, leg-1 stays direct -> both launch
    store.updateAccountNetwork('leg-2', { mode: 'proxy', protocol: 'http', host: 'proxy2.local', port: 8080 });
    await bm.withAccountPage('leg-1', { headless: true }, async () => {});
    await bm.withAccountPage('leg-2', { headless: true }, async () => {});
    assert.equal(launchCount, 2);

    // 4. DUPLICATE_EXIT_IP: proxy-a resolves to same exit IP as leg-1 (direct) -> blocked
    store.updateAccountNetwork(proxyA.id, { mode: 'proxy', protocol: 'http', host: 'proxy-colliding.local', port: 8080 });
    await assert.rejects(
      () => bm.openManualLogin(proxyA.id),
      (err) => err instanceof ProxyError && err.code === 'IP_CONFLICT'
    );
    assert.equal(launchCount, 2);

    // 5. Direct account when checkIpFn fails: logs warn, preserves previous IP, still launches!
    store.updateAccountNetwork(proxyA.id, { mode: 'proxy', protocol: 'http', host: 'proxy-unique.local', port: 8080 });
    store.updateAccountIpCheck('leg-1', { ok: true, ip: '198.51.100.50', checkedAt: Date.now() - 20 * 60_000 });
    directIpMode = 'fail';
    await bm.withAccountPage('leg-1', { headless: true }, async () => {});
    assert.equal(launchCount, 3);
    assert.equal(store.getAccount('leg-1').network.lastCheckedIp, '198.51.100.50');
    assert.equal(
      store.listLogs().some((l) => l.accountId === 'leg-1' && l.level === 'warn'),
      true
    );

    // 6. Strict isolation disabled -> allows 2 direct accounts to launch without IP_CONFLICT
    store.updateSettings({ strictIpIsolation: false });
    store.updateAccountNetwork('leg-2', { mode: 'direct' });
    await bm.withAccountPage('leg-2', { headless: true }, async () => {});
    assert.equal(launchCount, 4);
  } finally {
    await bm.closeAll();
  }
});

test('Mid-day TTL expiry during persistent context reuse tears down persistent context and bridge without falling back to host IP', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'fb-bm-ttl-'));
  const store = new Store(dir);
  await store.init();
  store.updateSettings({ strictIpIsolation: true });

  let nowMs = 1_000_000;
  let proxyHealth = 'ok';
  let proxyExitIp = '203.0.113.10';
  let checkIpCalls = 0;
  let launchCount = 0;
  let newPageCount = 0;
  let contextCloseCount = 0;

  const acc = store.upsertAccount({
    id: 'acc-watch',
    name: 'Watcher Proxy',
    status: 'READY',
    network: {
      mode: 'proxy',
      protocol: 'socks5',
      host: '10.99.0.1',
      port: 1080,
      username: 'watchUser',
      password: 'watchPass999',
    },
  });

  const sibling = store.upsertAccount({
    id: 'acc-sibling',
    name: 'Sibling Proxy',
    status: 'READY',
    network: {
      mode: 'proxy',
      protocol: 'http',
      host: '10.99.0.2',
      port: 8080,
    },
  });
  store.updateAccountIpCheck(sibling.id, { ok: true, ip: '203.0.113.99', checkedAt: nowMs });

  let lastBridgePort = 0;
  const bm = new BrowserManager({
    profilesDir: store.profilesDir,
    store,
    now: () => nowMs,
    checkIpFn: async () => {
      checkIpCalls += 1;
      if (proxyHealth === 'dead') {
        return { ok: false, errorCode: 'PROXY_UNREACHABLE', message: 'Proxy ngắt kết nối giữa chừng' };
      }
      return { ok: true, ip: proxyExitIp, latencyMs: 5 };
    },
    launchPersistentContext: async (_dir, opts) => {
      launchCount += 1;
      lastBridgePort = Number(new URL(opts.proxy.server).port);
      return createMockContext({
        onClose: () => {
          contextCloseCount += 1;
        },
        onNewPage: () => {
          newPageCount += 1;
        },
      });
    },
  });

  try {
    // T=0: start persistent watcher context
    await bm.ensurePersistentContext(acc.id, { headless: true });
    assert.equal(launchCount, 1);
    assert.equal(checkIpCalls, 1);
    assert.equal(await canConnectTcp('127.0.0.1', lastBridgePort), true);

    // T+10m (<15m TTL): ensurePersistentContext fast path does not re-check; withAccountPage reuses without new check
    nowMs += 10 * 60_000;
    await bm.ensurePersistentContext(acc.id, { headless: true });
    assert.equal(checkIpCalls, 1);
    await bm.withAccountPage(acc.id, { headless: true }, async () => {});
    assert.equal(checkIpCalls, 1);
    assert.equal(newPageCount, 1);
    assert.equal(launchCount, 1);

    // T+16m (>=15m TTL): proxy dies -> withAccountPage tears down persistent context & bridge, throws PROXY_ERROR, no fallback
    nowMs += 6 * 60_000;
    proxyHealth = 'dead';
    await assert.rejects(
      () => bm.withAccountPage(acc.id, { headless: true }, async () => {}),
      (err) => err instanceof ProxyError && err.code === 'PROXY_ERROR'
    );
    assert.equal(checkIpCalls, 2);
    assert.equal(newPageCount, 1);
    assert.equal(launchCount, 1);
    assert.equal(contextCloseCount, 1);
    assert.equal(bm.isPersistentActive(acc.id), false);
    assert.equal(await canConnectTcp('127.0.0.1', lastBridgePort), false);

    // Recover proxy, re-open persistent context, then collide exit IP on next TTL expiry -> IP_CONFLICT teardown
    proxyHealth = 'ok';
    proxyExitIp = '203.0.113.10';
    await bm.ensurePersistentContext(acc.id, { headless: true });
    assert.equal(launchCount, 2);
    assert.equal(await canConnectTcp('127.0.0.1', lastBridgePort), true);

    nowMs += 16 * 60_000;
    proxyExitIp = '203.0.113.99'; // matches sibling's exit IP
    await assert.rejects(
      () => bm.withAccountPage(acc.id, { headless: true }, async () => {}),
      (err) => err instanceof ProxyError && err.code === 'IP_CONFLICT'
    );
    assert.equal(newPageCount, 1);
    assert.equal(launchCount, 2);
    assert.equal(contextCloseCount, 2);
    assert.equal(bm.isPersistentActive(acc.id), false);
    assert.equal(await canConnectTcp('127.0.0.1', lastBridgePort), false);
  } finally {
    await bm.closeAll();
  }
});

test('resetAccountNetwork and natural context close tear down contexts and SOCKS5 bridges; startApp passes store to BrowserManager', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'fb-bm-reset-'));
  const store = new Store(dir);
  await store.init();

  const acc = store.upsertAccount({
    id: 'acc-reset',
    name: 'Reset Nick',
    status: 'READY',
    network: {
      mode: 'proxy',
      protocol: 'socks5',
      host: '10.88.0.1',
      port: 1080,
      username: 'u',
      password: 'p',
    },
  });

  const bridgeManager = new Socks5BridgeManager();
  const closeBridgeCalls = [];
  const origCloseBridge = bridgeManager.closeBridge.bind(bridgeManager);
  bridgeManager.closeBridge = async (id) => {
    closeBridgeCalls.push(id);
    return origCloseBridge(id);
  };

  const createdContexts = [];
  const bm = new BrowserManager({
    profilesDir: store.profilesDir,
    store,
    bridgeManager,
    checkIpFn: async () => ({ ok: true, ip: '203.0.113.77', latencyMs: 5 }),
    launchPersistentContext: async () => {
      const ctx = createMockContext();
      createdContexts.push(ctx);
      return ctx;
    },
  });

  try {
    // Persistent context + bridge -> resetAccountNetwork closes both
    await bm.ensurePersistentContext(acc.id, { headless: true });
    assert.equal(bm.isPersistentActive(acc.id), true);
    await bm.resetAccountNetwork(acc.id);
    assert.equal(bm.isPersistentActive(acc.id), false);
    assert.equal(createdContexts[0].isClosedForTest(), true);
    assert.equal(closeBridgeCalls.includes(acc.id), true);

    // Manual login context + bridge -> resetAccountNetwork closes both
    await bm.openManualLogin(acc.id);
    assert.equal(bm.isManualLoginActive(acc.id), true);
    await bm.resetAccountNetwork(acc.id);
    assert.equal(bm.isManualLoginActive(acc.id), false);
    assert.equal(createdContexts[1].isClosedForTest(), true);

    // Natural manual close event also closes bridge when idle
    closeBridgeCalls.length = 0;
    await bm.openManualLogin(acc.id);
    createdContexts[2].emitCloseForTest();
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(bm.isManualLoginActive(acc.id), false);
    assert.equal(closeBridgeCalls.includes(acc.id), true);

    // HTTP proxy without credentials omits username/password from Playwright proxy option
    const httpNoAuthAcc = store.upsertAccount({
      id: 'acc-http-noauth',
      name: 'HTTP Open',
      network: { mode: 'proxy', protocol: 'http', host: '10.88.0.2', port: 3128 },
    });
    const proxyOpt = await bm._resolvePlaywrightProxy(httpNoAuthAcc.id, httpNoAuthAcc.network);
    assert.deepEqual(proxyOpt, { server: 'http://10.88.0.2:3128' });
    assert.equal('username' in proxyOpt, false);
    assert.equal('password' in proxyOpt, false);

    // Cancelling openManualLogin mid-launch via resetAccountNetwork closes newly launched context & bridge
    const raceAcc = store.upsertAccount({
      id: 'acc-race',
      name: 'Race Nick',
      network: {
        mode: 'proxy',
        protocol: 'socks5',
        host: '10.88.0.3',
        port: 1080,
        username: 'u',
        password: 'p',
      },
    });
    let releaseIpGate;
    const gate = new Promise((r) => (releaseIpGate = r));
    let launchedRaceCtx = null;
    const bmRace = new BrowserManager({
      profilesDir: store.profilesDir,
      store,
      checkIpFn: async () => {
        await gate;
        return { ok: true, ip: '203.0.113.78', latencyMs: 5 };
      },
      launchPersistentContext: async () => {
        launchedRaceCtx = createMockContext();
        return launchedRaceCtx;
      },
    });
    const manualPromise = bmRace.openManualLogin(raceAcc.id);
    await new Promise((r) => setTimeout(r, 10));
    await bmRace.resetAccountNetwork(raceAcc.id);
    releaseIpGate();
    await assert.rejects(() => manualPromise, (err) => err instanceof ProxyError);
    assert.equal(bmRace.isManualLoginActive(raceAcc.id), false);
    assert.equal(launchedRaceCtx, null);
    await bmRace.closeAll();

    // startApp wires store into BrowserManager
    const appDir = await fs.mkdtemp(path.join(os.tmpdir(), 'fb-app-store-'));
    const app = await startApp({ dataDir: appDir, port: 0, enableScheduler: false });
    try {
      assert.equal(app.browserManager.store, app.store);
    } finally {
      await app.shutdown();
    }
  } finally {
    await bm.closeAll();
  }
});

test('Concurrency: stale IP check after proxy change, resetAccountNetwork during newPage(), and closeAll() during in-flight verify cancel cleanly', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'fb-bm-conc-'));
  const store = new Store(dir);
  await store.init();

  // 1. Slow in-flight checkIpFn superseded by proxy change + resetAccountNetwork
  const acc1 = store.upsertAccount({
    id: 'acc-stale',
    name: 'Stale Check',
    network: { mode: 'proxy', protocol: 'http', host: '10.1.0.1', port: 8080 },
  });

  let releaseOldCheck;
  const oldCheckGate = new Promise((r) => (releaseOldCheck = r));
  const seenHosts = [];
  const launchedHosts = [];

  const bm1 = new BrowserManager({
    profilesDir: store.profilesDir,
    store,
    checkIpFn: async (netCfg) => {
      seenHosts.push(netCfg.host);
      if (netCfg.host === '10.1.0.1') {
        await oldCheckGate;
        return { ok: false, errorCode: 'PROXY_TIMEOUT', message: 'proxy1 timeout' };
      }
      return { ok: true, ip: '203.0.113.200', latencyMs: 5 };
    },
    launchPersistentContext: async (_dir, opts) => {
      launchedHosts.push(opts.proxy?.server);
      return createMockContext();
    },
  });

  try {
    // Start a slow in-flight IP check (without holding _accountLocks, e.g. concurrent verification)
    const oldVerify = bm1._verifyAccountNetwork(acc1.id);
    await new Promise((r) => setTimeout(r, 10));

    // Reconfigure to proxy2 and reset network while proxy1's check is still blocked
    store.updateAccountNetwork(acc1.id, { mode: 'proxy', protocol: 'http', host: '10.2.0.2', port: 8080 });
    await bm1.resetAccountNetwork(acc1.id);

    // Relaunch with proxy2 while proxy1's check is STILL pending: must NOT wait on or reuse proxy1's promise
    await bm1.withAccountPage(acc1.id, { headless: true }, async () => {});
    assert.deepEqual(seenHosts, ['10.1.0.1', '10.2.0.2']);
    assert.deepEqual(launchedHosts, ['http://10.2.0.2:8080']);
    assert.equal(store.getAccount(acc1.id).network.lastCheckOk, true);
    assert.equal(store.getAccount(acc1.id).network.lastCheckedIp, '203.0.113.200');

    // Now release the old check and confirm it rejects cleanly without overwriting proxy2's store state
    releaseOldCheck();
    await assert.rejects(() => oldVerify, (err) => err instanceof ProxyError);
    assert.equal(store.getAccount(acc1.id).network.lastCheckOk, true);
    assert.equal(store.getAccount(acc1.id).network.lastCheckedIp, '203.0.113.200');
    assert.equal(store.getAccount(acc1.id).network.lastCheckError, '');
  } finally {
    await bm1.closeAll();
  }

  // 2. resetAccountNetwork during await context.newPage() in ensurePersistentContext
  const acc2 = store.upsertAccount({
    id: 'acc-newpage-race',
    name: 'NewPage Race',
    network: {
      mode: 'proxy',
      protocol: 'socks5',
      host: '10.3.0.1',
      port: 1080,
      username: 'u',
      password: 'p',
    },
  });

  let releaseNewPage;
  const newPageGate = new Promise((r) => (releaseNewPage = r));
  let enteredNewPage;
  const enteredNewPagePromise = new Promise((r) => (enteredNewPage = r));
  let createdCtx = null;
  let bridgePortDuringNewPage = 0;

  const bm2 = new BrowserManager({
    profilesDir: store.profilesDir,
    store,
    checkIpFn: async () => ({ ok: true, ip: '203.0.113.201', latencyMs: 5 }),
    launchPersistentContext: async (_dir, opts) => {
      bridgePortDuringNewPage = Number(new URL(opts.proxy.server).port);
      let closed = false;
      createdCtx = {
        pages: () => [],
        newPage: async () => {
          enteredNewPage();
          await newPageGate;
          return { setDefaultTimeout: () => {}, isClosed: () => closed };
        },
        on: () => {},
        close: async () => {
          closed = true;
        },
        isClosedForTest: () => closed,
      };
      return createdCtx;
    },
  });

  try {
    const persistAttempt = bm2.ensurePersistentContext(acc2.id, { headless: true });
    await enteredNewPagePromise;
    assert.equal(await canConnectTcp('127.0.0.1', bridgePortDuringNewPage), true);

    await bm2.resetAccountNetwork(acc2.id);
    releaseNewPage();

    await assert.rejects(() => persistAttempt, (err) => err instanceof ProxyError);
    assert.equal(bm2.isPersistentActive(acc2.id), false);
    assert.equal(createdCtx.isClosedForTest(), true);
    assert.equal(await canConnectTcp('127.0.0.1', bridgePortDuringNewPage), false);
  } finally {
    await bm2.closeAll();
  }

  // 3. closeAll() during in-flight _verifyAccountNetwork prevents post-close Chrome launch & bridge leak
  const acc3 = store.upsertAccount({
    id: 'acc-closeall-race',
    name: 'CloseAll Race',
    network: {
      mode: 'proxy',
      protocol: 'socks5',
      host: '10.4.0.1',
      port: 1080,
      username: 'u',
      password: 'p',
    },
  });

  let releaseVerify;
  const verifyGate = new Promise((r) => (releaseVerify = r));
  let enteredVerify;
  const enteredVerifyPromise = new Promise((r) => (enteredVerify = r));
  let acc3Launches = 0;
  const bridgeManager3 = new Socks5BridgeManager();

  const bm3 = new BrowserManager({
    profilesDir: store.profilesDir,
    store,
    bridgeManager: bridgeManager3,
    checkIpFn: async () => {
      enteredVerify();
      await verifyGate;
      return { ok: true, ip: '203.0.113.202', latencyMs: 5 };
    },
    launchPersistentContext: async () => {
      acc3Launches += 1;
      return createMockContext();
    },
  });

  const jobAttempt = bm3.withAccountPage(acc3.id, { headless: true }, async () => {});
  await enteredVerifyPromise;
  await bm3.closeAll();
  releaseVerify();

  await assert.rejects(() => jobAttempt, (err) => err instanceof ProxyError);
  assert.equal(acc3Launches, 0);
  assert.equal(bridgeManager3._bridges.size, 0);
  assert.equal(store.getAccount(acc3.id).network.lastCheckedIp, '');
});

test('AccountQueueManager isolates ProxyError to affected account, clears its queue, and lets sibling accounts finish', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'fb-queue-proxy-'));
  const store = new Store(dir);
  await store.init();
  store.upsertAccount({ id: 'acc1', name: 'Nick 1', status: 'READY' });
  store.upsertAccount({ id: 'acc2', name: 'Nick 2', status: 'READY' });
  store.upsertAccount({ id: 'acc3', name: 'Nick 3', status: 'READY' });

  const queue = new AccountQueueManager({
    store,
    browserManager: { isManualLoginActive: () => false },
  });

  let acc2SecondRan = false;
  const p1 = queue.enqueue('acc1', { kind: 'post', label: 'p1', run: async () => 'ok-1' });
  const p2a = queue.enqueue('acc2', {
    kind: 'post',
    label: 'p2a',
    run: async () => {
      throw new ProxyError('Trùng IP', 'IP_CONFLICT');
    },
  });
  const p2b = queue.enqueue('acc2', {
    kind: 'bump',
    priority: PRIORITY.BUMP,
    label: 'p2b',
    run: async () => {
      acc2SecondRan = true;
      return 'should-not-run';
    },
  });
  const p3 = queue.enqueue('acc3', { kind: 'post', label: 'p3', run: async () => 'ok-3' });

  const [r1, r2a, r2b, r3] = await Promise.all([p1, p2a, p2b, p3]);
  assert.equal(r1, 'ok-1');
  assert.equal(r3, 'ok-3');
  assert.deepEqual(r2a, { error: 'Trùng IP', code: 'IP_CONFLICT' });
  assert.deepEqual(r2b, { skipped: 'cleared' });
  assert.equal(acc2SecondRan, false);
  assert.equal(store.getAccount('acc2').status, 'NEEDS_ATTENTION');
  assert.equal(store.getAccount('acc2').statusNote, 'Trùng IP');
  assert.equal(store.getAccount('acc1').status, 'READY');
  assert.equal(store.getAccount('acc3').status, 'READY');
  assert.equal(
    store.listLogs().some((l) => l.accountId === 'acc2' && l.level === 'error' && l.message.includes('IP_CONFLICT')),
    true
  );
});

test('WorkflowRunner.runDailyPostSlot staggers scheduled multi-account starts, skips stagger when manual=true, and aborts mid-stagger on masterPaused', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'fb-wf-stagger-post-'));
  const store = new Store(dir);
  await store.init();
  store.updateSettings({ accountStaggerMinSec: 30, accountStaggerMaxSec: 90, maxPostsPerGroupPerDay: 0 });
  store.upsertAccount({ id: 'a1', name: 'Nick 1', status: 'READY' });
  store.upsertAccount({ id: 'a2', name: 'Nick 2', status: 'READY' });
  store.upsertAccount({ id: 'a3', name: 'Nick 3', status: 'READY' });
  store.addTemplate({ type: 'post', text: 'Nội dung bài đăng' });
  store.addGroup({ url: 'https://www.facebook.com/groups/g1', accountId: 'a1', name: 'G1' });
  store.addGroup({ url: 'https://www.facebook.com/groups/g2', accountId: 'a2', name: 'G2' });
  store.addGroup({ url: 'https://www.facebook.com/groups/g3', accountId: 'a3', name: 'G3' });

  let totalSleepMs = 0;
  let sleepCalls = 0;
  let pauseAfterCalls = Infinity;
  let nowMs = new Date(2026, 11, 16, 8, 30, 0).getTime();
  const openEvents = [];

  const browserManager = {
    isManualLoginActive: () => false,
    withAccountPage: async (accountId, _opts, fn) => {
      openEvents.push({ accountId, sleepMsSoFar: totalSleepMs });
      return fn({ accountId });
    },
  };
  const queue = new AccountQueueManager({ store, browserManager });
  const adapter = {
    postDiscussionToGroup: async (_page, groupUrl) => ({
      status: 'TRACKED',
      postUrl: `${groupUrl}/posts/1`,
    }),
  };

  const wf = new WorkflowRunner({
    store,
    browserManager,
    adapter,
    queue,
    sleep: async (ms) => {
      sleepCalls += 1;
      totalSleepMs += ms;
      if (sleepCalls >= pauseAfterCalls) {
        store.updateSettings({ masterPaused: true });
      }
    },
    rng: () => 0.5,
    now: () => nowMs,
  });

  // 1. Scheduled multi-account slot -> cumulative stagger [0, 60s, 120s] (total 180s) before opening 2nd & 3rd pages
  const resScheduled = await wf.runDailyPostSlot('08:30', { manual: false });
  assert.equal(resScheduled.posted, 3);
  assert.equal(openEvents.length, 3);
  assert.equal(openEvents[0].sleepMsSoFar, 0);
  assert.ok(openEvents[1].sleepMsSoFar >= 30_000, `expected 2nd account to wait >= 30s, got ${openEvents[1].sleepMsSoFar}`);
  assert.equal(openEvents[2].sleepMsSoFar, 180_000);
  assert.equal(totalSleepMs, 180_000);

  // 2. Manual run in 14:00 slot -> 0 stagger
  nowMs = new Date(2026, 11, 16, 14, 0, 0).getTime();
  totalSleepMs = 0;
  sleepCalls = 0;
  openEvents.length = 0;
  const resManual = await wf.runDailyPostSlot('14:00', { manual: true });
  assert.equal(resManual.posted, 3);
  assert.equal(openEvents.length, 3);
  assert.equal(totalSleepMs, 0);

  // 3. masterPaused triggered mid-stagger in 19:30 slot -> staggered accounts abort without opening pages
  nowMs = new Date(2026, 11, 16, 19, 30, 0).getTime();
  totalSleepMs = 0;
  sleepCalls = 0;
  openEvents.length = 0;
  pauseAfterCalls = 3;
  const resPaused = await wf.runDailyPostSlot('19:30', { manual: false });
  assert.equal(resPaused.posted, 1);
  assert.equal(openEvents.length, 1);
});

test('WorkflowRunner.runAutoBump staggers scheduled multi-account bumps and skips stagger when manual=true', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'fb-wf-stagger-bump-'));
  const store = new Store(dir);
  await store.init();
  store.updateSettings({ accountStaggerMinSec: 30, accountStaggerMaxSec: 90, maxPostsPerGroupPerDay: 0 });

  const nowMs = new Date(2026, 11, 16, 18, 0, 0).getTime();
  const h = 3600_000;

  for (const id of ['a1', 'a2', 'a3']) {
    store.upsertAccount({ id, name: `Nick ${id}`, status: 'READY' });
    const grp = store.addGroup({ url: `https://www.facebook.com/groups/g-${id}`, accountId: id, name: `G ${id}` });
    store.addPost({
      id: `post-${id}`,
      accountId: id,
      groupId: grp.id,
      postUrl: `https://www.facebook.com/groups/g-${id}/posts/1`,
      status: 'TRACKED',
      createdAt: nowMs - 14 * h,
      bumpCount: 0,
    });
  }
  store.addTemplate({ type: 'bump', text: 'Up bài ạ' });

  let totalSleepMs = 0;
  const openEvents = [];
  const browserManager = {
    isManualLoginActive: () => false,
    withAccountPage: async (accountId, _opts, fn) => {
      openEvents.push({ accountId, sleepMsSoFar: totalSleepMs });
      return fn({ accountId });
    },
  };
  const queue = new AccountQueueManager({ store, browserManager });
  const adapter = {
    bumpPost: async () => true,
  };

  const wf = new WorkflowRunner({
    store,
    browserManager,
    adapter,
    queue,
    sleep: async (ms) => {
      totalSleepMs += ms;
    },
    rng: () => 0,
    now: () => nowMs,
  });

  // Scheduled bump -> cumulative stagger [0, 30s, 60s] (total 90s)
  const resScheduled = await wf.runAutoBump({ manual: false });
  assert.equal(resScheduled.bumped, 3);
  assert.equal(openEvents.length, 3);
  assert.equal(openEvents[0].sleepMsSoFar, 0);
  assert.ok(openEvents[1].sleepMsSoFar >= 30_000);
  assert.equal(openEvents[2].sleepMsSoFar, 90_000);
  assert.equal(totalSleepMs, 90_000);

  // Add second group + post per account for manual run -> 0 stagger
  for (const id of ['a1', 'a2', 'a3']) {
    const grp2 = store.addGroup({ url: `https://www.facebook.com/groups/g2-${id}`, accountId: id, name: `G2 ${id}` });
    store.addPost({
      id: `post2-${id}`,
      accountId: id,
      groupId: grp2.id,
      postUrl: `https://www.facebook.com/groups/g2-${id}/posts/1`,
      status: 'TRACKED',
      createdAt: nowMs - 2 * h,
      bumpCount: 0,
    });
  }
  totalSleepMs = 0;
  openEvents.length = 0;
  const resManual = await wf.runAutoBump({ manual: true });
  assert.equal(resManual.bumped, 3);
  assert.equal(openEvents.length, 3);
  assert.equal(totalSleepMs, 0);
});

test('WorkflowRunner.runNotificationAndReplyScan with accountId scans only that account', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'fb-wf-scope-'));
  const store = new Store(dir);
  await store.init();
  store.addTemplate({ type: 'reply', text: 'Inbox ngay ạ' });

  for (const id of ['acc1', 'acc2', 'acc3']) {
    store.upsertAccount({ id, name: `Nick ${id}`, status: 'READY', fbProfileName: `Nick ${id}` });
    const grp = store.addGroup({ url: `https://www.facebook.com/groups/g-${id}`, accountId: id, name: `G ${id}` });
    store.addPost({
      id: `p-${id}`,
      accountId: id,
      groupId: grp.id,
      groupUrl: grp.url,
      groupName: grp.name,
      postUrl: `${grp.url}/posts/555`,
      status: 'TRACKED',
      createdAt: Date.now(),
    });
  }

  const openedAccountIds = [];
  const browserManager = {
    isManualLoginActive: () => false,
    withAccountPage: async (accountId, _opts, fn) => {
      openedAccountIds.push(accountId);
      return fn({ accountId });
    },
  };
  const queue = new AccountQueueManager({ store, browserManager });
  const adapter = {
    scanNotifications: async () => ({
      approvalNotifications: [],
      commentNotifications: [
        { href: 'https://www.facebook.com/groups/g-acc1/posts/555?comment_id=c100', text: 'Khách bình luận về bài viết của bạn' },
      ],
    }),
    extractPostComments: async () => [
      { commentId: 'c100', authorUrl: 'https://www.facebook.com/khach1', authorName: 'Khách 1', text: 'Giá sao?' },
    ],
    replyToComment: async () => true,
  };

  const wf = new WorkflowRunner({
    store,
    browserManager,
    adapter,
    queue,
    sleep: async () => {},
    rng: () => 0,
  });

  const res = await wf.runNotificationAndReplyScan({ accountId: 'acc1', includeFallback: false });
  assert.deepEqual(openedAccountIds, ['acc1']);
  assert.equal(res.replied, 1);
});

test('RealtimeWatcher._triggerBellCheck scopes runNotificationAndReplyScan to triggering accountId', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'fb-rt-bell-scope-'));
  const store = new Store(dir);
  await store.init();

  const scanCalls = [];
  const watcher = new RealtimeWatcher({
    store,
    browserManager: { isPersistentActive: () => false, isManualLoginActive: () => false },
    workflows: {
      runNotificationAndReplyScan: async (opts) => {
        scanCalls.push(opts);
        return { replied: 0, promoted: 0 };
      },
    },
    sleep: async () => {},
  });

  const mockPage = {
    url: () => 'https://www.facebook.com/groups/999',
    evaluate: async () => [],
    locator: () => ({ first: () => ({ isVisible: async () => false }) }),
    keyboard: { press: async () => {} },
  };

  await watcher._triggerBellCheck('acc-target', mockPage, 'chuông thông báo tăng');
  assert.deepEqual(scanCalls, [{ accountId: 'acc-target', includeFallback: false }]);
});

test('RealtimeWatcher staggers multi-account startup, isolates ProxyError in _watchAccount, and keeps siblings running after 15m TTL expiry', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'fb-rt-proxy-iso-'));
  const store = new Store(dir);
  await store.init();
  store.updateSettings({
    realtimeComments: true,
    headless: true,
    activeHoursStart: '00:00',
    activeHoursEnd: '23:59',
    ipCheckTtlMinutes: 15,
    strictIpIsolation: true,
  });
  store.addTemplate({ type: 'reply', text: 'Liên hệ ngay ạ' });

  const acc1 = store.upsertAccount({
    id: 'acc-1',
    name: 'Nick 1',
    status: 'READY',
    network: { mode: 'proxy', protocol: 'http', host: '10.50.0.1', port: 8080 },
  });
  const acc2 = store.upsertAccount({
    id: 'acc-2',
    name: 'Nick 2',
    status: 'READY',
    network: { mode: 'proxy', protocol: 'http', host: '10.50.0.2', port: 8080 },
  });
  const acc3 = store.upsertAccount({
    id: 'acc-3',
    name: 'Nick 3',
    status: 'READY',
    network: { mode: 'proxy', protocol: 'http', host: '10.50.0.3', port: 8080 },
  });
  const grp2 = store.addGroup({ url: 'https://www.facebook.com/groups/g2', accountId: acc2.id, name: 'G2' });
  store.addPost({
    id: 'post-acc2',
    accountId: acc2.id,
    groupId: grp2.id,
    groupUrl: grp2.url,
    groupName: grp2.name,
    postUrl: `${grp2.url}/posts/777`,
    status: 'TRACKED',
    createdAt: 1_000_000,
  });

  let nowMs = 1_000_000;
  let acc2Mode = 'dead';
  const bm = new BrowserManager({
    profilesDir: store.profilesDir,
    store,
    now: () => nowMs,
    checkIpFn: async (netCfg) => {
      if (netCfg.host === '10.50.0.1') return { ok: true, ip: '203.0.113.1', latencyMs: 5 };
      if (netCfg.host === '10.50.0.3') return { ok: true, ip: '203.0.113.3', latencyMs: 5 };
      if (acc2Mode === 'dead') return { ok: false, errorCode: 'PROXY_UNREACHABLE', message: 'Proxy ngắt kết nối' };
      if (acc2Mode === 'collide') return { ok: true, ip: '203.0.113.1', latencyMs: 5 };
      return { ok: true, ip: '203.0.113.2', latencyMs: 5 };
    },
    launchPersistentContext: async () => {
      let closed = false;
      const watcherPage = {
        setDefaultTimeout: () => {},
        goto: async () => {},
        reload: async () => {},
        waitForSelector: async () => {},
        url: () => 'https://www.facebook.com/notifications',
        isClosed: () => closed,
        on: () => {},
        waitForTimeout: async () => {},
        keyboard: { press: async () => {} },
        locator: () => ({
          first: () => ({ isVisible: async () => false }),
          count: async () => 0,
          innerText: async () => 'Thông báo',
        }),
        evaluate: async (fn) => (String(fn).includes('titleCount') ? { toasts: [], bellCount: 0, titleCount: 0 } : []),
      };
      return {
        pages: () => [watcherPage],
        newPage: async () => ({
          setDefaultTimeout: () => {},
          goto: async () => {},
          close: async () => {},
        }),
        on: () => {},
        close: async () => {
          closed = true;
        },
      };
    },
  });

  const queue = new AccountQueueManager({ store, browserManager: bm });
  const workflows = new WorkflowRunner({
    store,
    browserManager: bm,
    adapter: {},
    queue,
    sleep: async () => {},
    now: () => nowMs,
  });

  const watcherSleepCalls = [];
  const watcher = new RealtimeWatcher({
    store,
    browserManager: bm,
    workflows,
    startupStaggerMs: 2000,
    sleep: async (ms) => {
      watcherSleepCalls.push(ms);
    },
    now: () => nowMs,
  });

  try {
    // 1. acc-2 fails initial launch with ProxyError -> isolated; acc-1 & acc-3 both watch in same tick with 1 stagger sleep
    await watcher.syncOnce();
    assert.equal(store.getAccount('acc-2').status, 'NEEDS_ATTENTION');
    assert.equal(bm.isPersistentActive('acc-2'), false);
    assert.equal(watcher.isListening('acc-2'), false);
    assert.equal(watcher.isListening('acc-1'), true);
    assert.equal(watcher.isListening('acc-3'), true);
    assert.deepEqual(watcherSleepCalls, [2000, 2000]);
    assert.equal(
      store.listLogs().some((l) => l.accountId === 'acc-2' && l.level === 'error' && /Proxy\/IP/i.test(l.message)),
      true
    );

    // Subsequent tick with acc-1 & acc-3 already active does not sleep again
    watcherSleepCalls.length = 0;
    await watcher.syncOnce();
    assert.deepEqual(watcherSleepCalls, []);

    // 2. Recover acc-2, launch all 3, then collide acc-2's exit IP after 15m TTL during a long session
    acc2Mode = 'ok';
    watcherSleepCalls.length = 0;
    store.setAccountStatus('acc-2', 'READY', '');
    await watcher.syncOnce();
    assert.equal(watcher.isListening('acc-2'), true);

    nowMs += 16 * 60_000;
    acc2Mode = 'collide';

    // Queue attempts realtime reply for acc-2 + a second queued job -> BrowserManager throws IP_CONFLICT -> isolated
    const pReply = workflows.handleRealtimeCommentNotification('acc-2', {
      href: 'https://www.facebook.com/groups/g2/posts/777?comment_id=c999&notif_t=group_comment',
      text: 'Khách bình luận về bài viết của bạn',
    });
    let acc2SecondRan = false;
    const pQueued = queue.enqueue('acc-2', {
      kind: 'bump',
      run: async () => {
        acc2SecondRan = true;
      },
    });
    await Promise.all([pReply, pQueued]);
    await watcher.syncOnce();

    assert.equal(acc2SecondRan, false);
    assert.equal(store.getAccount('acc-2').status, 'NEEDS_ATTENTION');
    assert.equal(bm.isPersistentActive('acc-2'), false);
    assert.equal(watcher.isListening('acc-2'), false);
    assert.equal(store.getAccount('acc-1').status, 'READY');
    assert.equal(store.getAccount('acc-3').status, 'READY');
    assert.equal(watcher.isListening('acc-1'), true);
    assert.equal(watcher.isListening('acc-3'), true);
  } finally {
    await watcher.stop();
    await bm.closeAll();
  }
});

function createWatcherMockContext() {
  let closed = false;
  const watcherPage = {
    setDefaultTimeout: () => {},
    goto: async () => {},
    reload: async () => {},
    waitForSelector: async () => {},
    url: () => 'https://www.facebook.com/notifications',
    isClosed: () => closed,
    on: () => {},
    waitForTimeout: async () => {},
    keyboard: { press: async () => {} },
    locator: () => ({
      first: () => ({ isVisible: async () => false }),
      count: async () => 0,
      innerText: async () => 'Thông báo',
    }),
    evaluate: async (fn) => (String(fn).includes('titleCount') ? { toasts: [], bellCount: 0, titleCount: 0 } : []),
  };
  return {
    pages: () => [watcherPage],
    newPage: async () => ({
      setDefaultTimeout: () => {},
      goto: async () => {},
      close: async () => {},
    }),
    on: () => {},
    close: async () => {
      closed = true;
    },
  };
}

test('RealtimeWatcher.stop() while syncOnce() awaits startupStaggerMs aborts launching remaining accounts', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'fb-rt-stop-stagger-'));
  const store = new Store(dir);
  await store.init();
  store.updateSettings({
    realtimeComments: true,
    headless: true,
    activeHoursStart: '00:00',
    activeHoursEnd: '23:59',
  });
  store.upsertAccount({
    id: 'acc-1',
    name: 'Nick 1',
    status: 'READY',
    network: { mode: 'proxy', protocol: 'http', host: '10.60.0.1', port: 8080 },
  });
  store.upsertAccount({
    id: 'acc-2',
    name: 'Nick 2',
    status: 'READY',
    network: { mode: 'proxy', protocol: 'http', host: '10.60.0.2', port: 8080 },
  });

  const bm = new BrowserManager({
    profilesDir: store.profilesDir,
    store,
    checkIpFn: async (netCfg) => ({
      ok: true,
      ip: netCfg.host === '10.60.0.1' ? '203.0.113.11' : '203.0.113.12',
      latencyMs: 5,
    }),
    launchPersistentContext: async () => createWatcherMockContext(),
  });

  const ensureCalls = [];
  const origEnsure = bm.ensurePersistentContext.bind(bm);
  bm.ensurePersistentContext = async (accountId, opts) => {
    ensureCalls.push(accountId);
    return origEnsure(accountId, opts);
  };

  let releaseStagger;
  const staggerGate = new Promise((r) => (releaseStagger = r));
  let enteredStagger;
  const enteredStaggerPromise = new Promise((r) => (enteredStagger = r));

  const watcher = new RealtimeWatcher({
    store,
    browserManager: bm,
    workflows: {},
    startupStaggerMs: 2000,
    sleep: async () => {
      enteredStagger();
      await staggerGate;
    },
  });

  try {
    const syncPromise = watcher.syncOnce();
    await enteredStaggerPromise;
    assert.deepEqual(ensureCalls, ['acc-1']);

    const stopPromise = watcher.stop();
    releaseStagger();
    await Promise.all([syncPromise, stopPromise]);

    assert.deepEqual(ensureCalls, ['acc-1']);
    assert.equal(bm.isPersistentActive('acc-1'), false);
    assert.equal(bm.isPersistentActive('acc-2'), false);
    assert.equal(watcher.isListening('acc-1'), false);
    assert.equal(watcher.isListening('acc-2'), false);
  } finally {
    await watcher.stop();
    await bm.closeAll();
  }

  // Also verify stop() during in-flight ensurePersistentContext closes the newly created context immediately
  let releaseInFlight;
  const inFlightGate = new Promise((r) => (releaseInFlight = r));
  let enteredInFlight;
  const enteredInFlightPromise = new Promise((r) => (enteredInFlight = r));
  let inFlightCtxClosed = false;

  const bmInFlight = new BrowserManager({
    profilesDir: store.profilesDir,
    store,
    checkIpFn: async () => ({ ok: true, ip: '203.0.113.15', latencyMs: 5 }),
    launchPersistentContext: async () => {
      enteredInFlight();
      await inFlightGate;
      const ctx = createWatcherMockContext();
      const origClose = ctx.close;
      ctx.close = async () => {
        inFlightCtxClosed = true;
        return origClose();
      };
      return ctx;
    },
  });

  const watcherInFlight = new RealtimeWatcher({
    store,
    browserManager: bmInFlight,
    workflows: {},
    startupStaggerMs: 0,
    sleep: async () => {},
  });

  try {
    const syncInFlight = watcherInFlight.syncOnce();
    await enteredInFlightPromise;
    const stopInFlight = watcherInFlight.stop();
    releaseInFlight();
    await Promise.all([syncInFlight, stopInFlight]);

    assert.equal(inFlightCtxClosed, true);
    assert.equal(bmInFlight.isPersistentActive('acc-1'), false);
    assert.equal(bmInFlight.isPersistentActive('acc-2'), false);
    assert.equal(watcherInFlight.isListening('acc-1'), false);
  } finally {
    await watcherInFlight.stop();
    await bmInFlight.closeAll();
  }
});

test('RealtimeWatcher re-checks masterPaused and account eligibility after startupStaggerMs sleep', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'fb-rt-pause-stagger-'));
  const store = new Store(dir);
  await store.init();
  store.updateSettings({
    realtimeComments: true,
    headless: true,
    activeHoursStart: '00:00',
    activeHoursEnd: '23:59',
  });
  store.upsertAccount({
    id: 'acc-1',
    name: 'Nick 1',
    status: 'READY',
    network: { mode: 'proxy', protocol: 'http', host: '10.61.0.1', port: 8080 },
  });
  store.upsertAccount({
    id: 'acc-2',
    name: 'Nick 2',
    status: 'READY',
    network: { mode: 'proxy', protocol: 'http', host: '10.61.0.2', port: 8080 },
  });
  store.upsertAccount({
    id: 'acc-3',
    name: 'Nick 3',
    status: 'READY',
    network: { mode: 'proxy', protocol: 'http', host: '10.61.0.3', port: 8080 },
  });

  const bm = new BrowserManager({
    profilesDir: store.profilesDir,
    store,
    checkIpFn: async (netCfg) => ({
      ok: true,
      ip: `203.0.113.${netCfg.host.split('.').pop()}`,
      latencyMs: 5,
    }),
    launchPersistentContext: async () => createWatcherMockContext(),
  });

  const ensureCalls = [];
  const origEnsure = bm.ensurePersistentContext.bind(bm);
  bm.ensurePersistentContext = async (accountId, opts) => {
    ensureCalls.push(accountId);
    return origEnsure(accountId, opts);
  };

  let sleepCount = 0;
  let releaseFirstStagger;
  const firstStaggerGate = new Promise((r) => (releaseFirstStagger = r));
  let enteredFirstStagger;
  const enteredFirstStaggerPromise = new Promise((r) => (enteredFirstStagger = r));

  const watcher1 = new RealtimeWatcher({
    store,
    browserManager: bm,
    workflows: {},
    startupStaggerMs: 2000,
    sleep: async () => {
      sleepCount += 1;
      if (sleepCount === 1) {
        enteredFirstStagger();
        await firstStaggerGate;
      }
    },
  });

  try {
    // 1. Disabling acc-2 during stagger skips acc-2 without calling ensurePersistentContext, while acc-3 still launches
    const sync1 = watcher1.syncOnce();
    await enteredFirstStaggerPromise;
    assert.deepEqual(ensureCalls, ['acc-1']);

    store.upsertAccount({ id: 'acc-2', enabled: false });
    releaseFirstStagger();
    await sync1;

    assert.deepEqual(ensureCalls, ['acc-1', 'acc-3']);
    assert.equal(bm.isPersistentActive('acc-2'), false);
    assert.equal(watcher1.isListening('acc-1'), true);
    assert.equal(watcher1.isListening('acc-3'), true);
  } finally {
    await watcher1.stop();
    await bm.closeAll();
  }

  // 2. Setting masterPaused: true during stagger aborts launching acc-2
  ensureCalls.length = 0;
  store.upsertAccount({ id: 'acc-2', enabled: true });

  let releasePauseStagger;
  const pauseStaggerGate = new Promise((r) => (releasePauseStagger = r));
  let enteredPauseStagger;
  const enteredPauseStaggerPromise = new Promise((r) => (enteredPauseStagger = r));

  const watcher2 = new RealtimeWatcher({
    store,
    browserManager: bm,
    workflows: {},
    startupStaggerMs: 2000,
    sleep: async () => {
      enteredPauseStagger();
      await pauseStaggerGate;
    },
  });

  try {
    const sync2 = watcher2.syncOnce();
    await enteredPauseStaggerPromise;
    assert.deepEqual(ensureCalls, ['acc-1']);

    store.updateSettings({ masterPaused: true });
    releasePauseStagger();
    await sync2;

    assert.deepEqual(ensureCalls, ['acc-1']);
    assert.equal(bm.isPersistentActive('acc-2'), false);
    assert.equal(bm.isPersistentActive('acc-3'), false);
  } finally {
    await watcher2.stop();
    await bm.closeAll();
  }
});
