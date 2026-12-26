import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Store, DEFAULT_SETTINGS, VIEWPORT_PRESETS, sanitizeAccountForClient } from '../src/storage/store.js';

test('Store persists atomically and recovers from .bak when db.json is corrupted', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'fb-store-'));
  const store1 = new Store(dir);
  await store1.init();
  const acc = store1.upsertAccount({ name: 'Nick 1' });
  store1.upsertAccount({ id: acc.id, name: 'Nick 1 Updated' });
  await store1.flush();

  await fs.writeFile(path.join(dir, 'db.json'), '{broken json', 'utf8');

  const store2 = new Store(dir);
  await store2.init();
  assert.equal(store2.listAccounts().length, 1);
  assert.equal(store2.getSettings().maxPostsPerDay, DEFAULT_SETTINGS.maxPostsPerDay);
  assert.equal(store2.getSettings().bumpWindowHours, 24);
  assert.deepEqual(store2.getSettings().dailyPostSlots, DEFAULT_SETTINGS.dailyPostSlots);

  const updated = store2.updateSettings({
    dailyPostSlots: ['19:00-21:00', '08:00-10:00', '08:00-10:00', '15:00-13:00', 'bad'],
  });
  assert.deepEqual(updated.dailyPostSlots, ['08:00-10:00', '19:00-21:00']);
});

test('Store tracks daily stats, slot completions, replied keys, and caps logs at 500', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'fb-store-2-'));
  const store = new Store(dir);
  await store.init();

  store.incrementDailyStat('a1', 'post', '2026-12-16');
  store.incrementDailyStat('a1', 'reply', '2026-12-16');
  assert.deepEqual(store.getDailyStats('a1', '2026-12-16'), { posts: 1, replies: 1, bumps: 0, crossComments: 0 });

  store.markSlotDone('g1', '2026-12-16', '08:30');
  assert.equal(store.getCompletedSlotKeys().has('g1:2026-12-16:08:30'), true);

  store.recordReply('c-123', { postId: 'p1' });
  assert.equal(store.hasReplied('c-123'), true);

  for (let i = 0; i < 520; i++) store.addLog({ level: 'info', message: `log ${i}` });
  assert.equal(store.listLogs(600).length, 500);
});

test('DEFAULT_SETTINGS includes multi-account isolation and IP check defaults', () => {
  assert.equal(DEFAULT_SETTINGS.accountStaggerMinSec, 30);
  assert.equal(DEFAULT_SETTINGS.accountStaggerMaxSec, 90);
  assert.equal(DEFAULT_SETTINGS.ipCheckTtlMinutes, 15);
  assert.equal(DEFAULT_SETTINGS.strictIpIsolation, false);
  assert.equal(Array.isArray(VIEWPORT_PRESETS), true);
  assert.equal(VIEWPORT_PRESETS.length, 5);
  assert.deepEqual(VIEWPORT_PRESETS[0], { width: 1366, height: 768 });
});

test('Store assigns distinct viewports, initializes network, and sanitizes proxy passwords in getSnapshot', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'fb-store-net-'));
  const store = new Store(dir);
  await store.init();

  const a1 = store.upsertAccount({
    name: 'Nick 1',
    network: { mode: 'proxy', protocol: 'http', host: '1.2.3.4', port: 8080, username: 'u', password: 'p@ss:123' },
  });
  const a2 = store.upsertAccount({ name: 'Nick 2' });
  const a3 = store.upsertAccount({ name: 'Nick 3' });

  const vpKeys = new Set([a1, a2, a3].map((a) => `${a.viewport.width}x${a.viewport.height}`));
  assert.equal(vpKeys.size, 3);
  for (const acc of [a1, a2, a3]) {
    assert.equal(
      VIEWPORT_PRESETS.some((p) => p.width === acc.viewport.width && p.height === acc.viewport.height),
      true
    );
  }

  assert.equal(a2.network.mode, 'direct');
  assert.equal(store.getAccount(a1.id).network.password, 'p@ss:123');

  // Mutating returned copies must not affect internal state
  const copy = store.getAccount(a1.id);
  copy.network.password = 'hacked';
  copy.viewport.width = 999;
  assert.equal(store.getAccount(a1.id).network.password, 'p@ss:123');
  assert.notEqual(store.getAccount(a1.id).viewport.width, 999);

  const listCopy = store.listAccounts();
  listCopy[0].network.password = 'mutated';
  assert.equal(store.getAccount(a1.id).network.password, 'p@ss:123');

  // getSnapshot() must omit password and expose hasPassword
  const snap = store.getSnapshot();
  const snap1 = snap.accounts.find((a) => a.id === a1.id);
  const snap2 = snap.accounts.find((a) => a.id === a2.id);
  assert.equal(snap1.network.password, undefined);
  assert.equal('password' in snap1.network, false);
  assert.equal(snap1.network.hasPassword, true);
  assert.equal(snap2.network.password, undefined);
  assert.equal('password' in snap2.network, false);
  assert.equal(snap2.network.hasPassword, false);

  const directSanitized = sanitizeAccountForClient(store.getAccount(a1.id));
  assert.equal(directSanitized.network.password, undefined);
  assert.equal('password' in directSanitized.network, false);
  assert.equal(directSanitized.network.hasPassword, true);
});

test('Store.init migrates legacy db.json accounts without network or viewport', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'fb-store-legacy-'));
  const legacyDb = {
    settings: { maxPostsPerDay: 30 },
    accounts: [
      { id: 'legacy-1', name: 'Legacy 1', status: 'READY', enabled: true },
      { id: 'legacy-2', name: 'Legacy 2', status: 'RUNNING', enabled: true },
    ],
  };
  await fs.writeFile(path.join(dir, 'db.json'), JSON.stringify(legacyDb), 'utf8');

  const store = new Store(dir);
  await store.init();

  const acc1 = store.getAccount('legacy-1');
  const acc2 = store.getAccount('legacy-2');
  assert.equal(acc1.network.mode, 'direct');
  assert.equal(acc2.network.mode, 'direct');
  assert.equal(acc2.status, 'READY');
  assert.ok(acc1.viewport?.width > 0 && acc1.viewport?.height > 0);
  assert.ok(acc2.viewport?.width > 0 && acc2.viewport?.height > 0);
  assert.notEqual(
    `${acc1.viewport.width}x${acc1.viewport.height}`,
    `${acc2.viewport.width}x${acc2.viewport.height}`
  );
  assert.equal(store.getSettings().strictIpIsolation, false);
});

test('Store.updateAccountNetwork and updateAccountIpCheck preserve passwords and reset check state on endpoint change', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'fb-store-update-'));
  const store = new Store(dir);
  await store.init();

  const acc = store.upsertAccount({
    name: 'Proxy Nick',
    network: {
      mode: 'proxy',
      protocol: 'http',
      host: '1.2.3.4',
      port: 8080,
      username: 'u',
      password: 'p@ss:123',
    },
  });

  const checked = store.updateAccountIpCheck(acc.id, { ok: true, ip: '113.1.2.3', checkedAt: 1700000000000 });
  assert.equal(checked.network.lastCheckOk, true);
  assert.equal(checked.network.lastCheckedIp, '113.1.2.3');
  assert.equal(checked.network.lastCheckedAt, 1700000000000);
  assert.equal(checked.network.lastCheckError, '');
  assert.equal(checked.network.password, 'p@ss:123');

  const sameRes = store.updateAccountNetwork(acc.id, {
    mode: 'proxy',
    protocol: 'http',
    host: '1.2.3.4',
    port: 8080,
    username: 'u',
    keepPassword: true,
  });
  assert.equal(sameRes.changed, false);
  assert.equal(sameRes.account.network.password, 'p@ss:123');
  assert.equal(sameRes.account.network.lastCheckedIp, '113.1.2.3');

  const changedRes = store.updateAccountNetwork(acc.id, {
    mode: 'proxy',
    protocol: 'http',
    host: '5.6.7.8',
    port: 8080,
    username: 'u',
    password: 'new:pass@word',
  });
  assert.equal(changedRes.changed, true);
  assert.equal(changedRes.account.network.host, '5.6.7.8');
  assert.equal(changedRes.account.network.password, 'new:pass@word');
  assert.equal(changedRes.account.network.lastCheckedIp, '');
  assert.equal(changedRes.account.network.lastCheckedAt, null);
  assert.equal(changedRes.account.network.lastCheckOk, null);
  assert.equal(changedRes.account.network.lastCheckError, '');

  const failChecked = store.updateAccountIpCheck(acc.id, { ok: false, error: 'Proxy timeout' });
  assert.equal(failChecked.network.lastCheckOk, false);
  assert.equal(failChecked.network.lastCheckError, 'Proxy timeout');
  assert.equal(failChecked.network.lastCheckedIp, '');
  assert.equal(failChecked.network.password, 'new:pass@word');

  assert.equal(store.updateAccountNetwork('missing-id', { mode: 'direct' }), null);
  assert.equal(store.updateAccountIpCheck('missing-id', { ok: true, ip: '1.1.1.1' }), null);
});

test('Store cycles VIEWPORT_PRESETS after 5 accounts, preserves fields on partial upsert, and emits sanitized state events', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'fb-store-cycle-'));
  const store = new Store(dir);
  await store.init();

  const emittedSnapshots = [];
  store.on('state', (snap) => emittedSnapshots.push(snap));

  const created = [];
  for (let i = 0; i < 6; i++) {
    created.push(
      store.upsertAccount({
        name: `Acc ${i + 1}`,
        network: i === 0 ? { mode: 'proxy', host: '10.0.0.1', port: 3128, username: 'u', password: 'sec:ret@1' } : undefined,
      })
    );
  }

  assert.equal(new Set(created.slice(0, 5).map((a) => `${a.viewport.width}x${a.viewport.height}`)).size, 5);
  assert.deepEqual(created[5].viewport, VIEWPORT_PRESETS[5 % VIEWPORT_PRESETS.length]);

  const updated = store.upsertAccount({ id: created[0].id, name: 'Acc 1 Renamed' });
  assert.equal(updated.network.password, 'sec:ret@1');
  assert.deepEqual(updated.viewport, created[0].viewport);

  assert.ok(emittedSnapshots.length > 0);
  for (const snap of emittedSnapshots) {
    for (const acc of snap.accounts) {
      assert.equal('password' in acc.network, false);
      assert.equal(acc.network.password, undefined);
    }
  }
});
