import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Store, DEFAULT_SETTINGS } from '../src/storage/store.js';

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
  assert.deepEqual(store2.getSettings().dailyPostSlots, ['08:30', '14:00', '19:30']);
});

test('Store tracks daily stats, slot completions, replied keys, and caps logs at 500', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'fb-store-2-'));
  const store = new Store(dir);
  await store.init();

  store.incrementDailyStat('a1', 'post', '2026-12-16');
  store.incrementDailyStat('a1', 'reply', '2026-12-16');
  assert.deepEqual(store.getDailyStats('a1', '2026-12-16'), { posts: 1, replies: 1, bumps: 0 });

  store.markSlotDone('g1', '2026-12-16', '08:30');
  assert.equal(store.getCompletedSlotKeys().has('g1:2026-12-16:08:30'), true);

  store.recordReply('c-123', { postId: 'p1' });
  assert.equal(store.hasReplied('c-123'), true);

  for (let i = 0; i < 520; i++) store.addLog({ level: 'info', message: `log ${i}` });
  assert.equal(store.listLogs(600).length, 500);
});
