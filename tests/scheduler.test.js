import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../src/storage/store.js';
import { Scheduler } from '../src/engine/scheduler.js';

test('Scheduler does nothing outside active hours or when masterPaused', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'fb-sched-1-'));
  const store = new Store(dir);
  await store.init();
  let calls = 0;
  const workflows = {
    runDailyPostSlot: async () => { calls++; },
    runNotificationAndReplyScan: async () => { calls++; },
    runAutoBump: async () => { calls++; },
  };

  const schedNight = new Scheduler({
    store,
    workflows,
    now: () => new Date('2026-12-16T03:00:00').getTime(),
    rng: () => 0.5,
  });
  await schedNight.tick();
  assert.equal(calls, 0);

  store.updateSettings({ masterPaused: true });
  const schedPaused = new Scheduler({
    store,
    workflows,
    now: () => new Date('2026-12-16T10:00:00').getTime(),
    rng: () => 0.5,
  });
  await schedPaused.tick();
  assert.equal(calls, 0);
});

test('Scheduler triggers due 08:30 slot on mid-day restart at 10:00 without triggering 14:00, plus 15m & 60m scans', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'fb-sched-2-'));
  const store = new Store(dir);
  await store.init();
  store.updateSettings({ realtimeComments: false });
  const slotsRun = [];
  let scans = 0;
  let bumps = 0;

  const workflows = {
    runDailyPostSlot: async (slot) => { slotsRun.push(slot); },
    runNotificationAndReplyScan: async () => { scans++; },
    runAutoBump: async () => { bumps++; },
  };

  const sched = new Scheduler({
    store,
    workflows,
    now: () => new Date('2026-12-16T10:00:00').getTime(),
    rng: () => 0.5, // 0 jitter
  });

  await sched.tick();
  assert.deepEqual(slotsRun, ['08:30']);
  assert.equal(scans, 1);
  assert.equal(bumps, 1);

  // Second tick immediately after does not repeat scans or bump
  await sched.tick();
  assert.equal(scans, 1);
  assert.equal(bumps, 1);
});

test('Scheduler supports 1-minute comment scan interval and prevents overlapping scans', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'fb-sched-1m-'));
  const store = new Store(dir);
  await store.init();
  store.updateSettings({ realtimeComments: false, notificationScanIntervalMinutes: 1 });

  let scans = 0;
  let releaseFirst;
  const firstGate = new Promise((r) => (releaseFirst = r));

  const workflows = {
    runDailyPostSlot: async () => {},
    runNotificationAndReplyScan: async () => {
      scans += 1;
      if (scans === 1) await firstGate;
    },
    runAutoBump: async () => {},
  };

  let fakeNow = new Date(2026, 11, 16, 10, 0, 0).getTime();
  const sched = new Scheduler({ store, workflows, now: () => fakeNow, rng: () => 0.5 });

  await sched.tick();
  assert.equal(scans, 1);

  // 65s later while first scan is still running -> must NOT overlap
  fakeNow += 65_000;
  await sched.tick();
  assert.equal(scans, 1);

  // Finish first scan, then next tick triggers scan #2
  releaseFirst();
  await new Promise((r) => setTimeout(r, 10));
  await sched.tick();
  assert.equal(scans, 2);
});

test('Scheduler runs auto-bump only on configured dailyBumpSlots and deduplicates slots in Store', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'fb-sched-bump-slots-'));
  const store = new Store(dir);
  await store.init();

  const saved = store.updateSettings({
    dailyBumpSlots: ['16:30', '11:00', '11:00', 'bad-val'],
    slotJitterMinutes: 0,
    realtimeComments: true,
  });
  assert.deepEqual(saved.dailyBumpSlots, ['11:00', '16:30']);

  const bumpedSlots = [];
  const workflows = {
    runDailyPostSlot: async () => {},
    runNotificationAndReplyScan: async () => {},
    runAutoBump: async (opts = {}) => {
      bumpedSlots.push(opts.slot || 'auto');
    },
  };

  let fakeNow = new Date(2026, 11, 16, 10, 0, 0).getTime();
  const sched = new Scheduler({ store, workflows, now: () => fakeNow, rng: () => 0.5 });

  // At 10:00 -> before first bump slot 11:00 -> must NOT run auto-bump
  await sched.tick();
  assert.deepEqual(bumpedSlots, []);

  // At 11:00 -> triggers 11:00 once
  fakeNow = new Date(2026, 11, 16, 11, 0, 0).getTime();
  await sched.tick();
  assert.deepEqual(bumpedSlots, ['11:00']);

  // At 12:30 -> must NOT re-trigger 11:00 and must NOT trigger 16:30 yet
  fakeNow = new Date(2026, 11, 16, 12, 30, 0).getTime();
  await sched.tick();
  assert.deepEqual(bumpedSlots, ['11:00']);

  // At 16:30 -> triggers 16:30 once
  fakeNow = new Date(2026, 11, 16, 16, 30, 0).getTime();
  await sched.tick();
  assert.deepEqual(bumpedSlots, ['11:00', '16:30']);
});
