import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../src/storage/store.js';
import { Scheduler } from '../src/engine/scheduler.js';
import { AccountQueueManager } from '../src/engine/account-queue.js';
import { WorkflowRunner } from '../src/engine/workflows.js';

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
  store.updateSettings({
    realtimeComments: false,
    dailyPostSlots: ['08:30', '14:00', '19:30'],
  });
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

test('Scheduler runs time-range slots randomly inside window, never runs outside window, and passes windowEndMs', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'fb-sched-range-'));
  const store = new Store(dir);
  await store.init();
  store.updateSettings({
    activeHoursStart: '07:00',
    activeHoursEnd: '22:00',
    dailyPostSlots: ['08:00-10:00', '22:30-23:30'],
    dailyBumpSlots: ['10:00-12:00'],
    dailyCrossCommentSlots: ['14:00-16:00'],
    crossCommentEnabled: true,
    realtimeComments: true,
  });

  const events = [];
  const workflows = {
    runDailyPostSlot: async (slot, opts = {}) => events.push({ kind: 'post', slot, windowEndMs: opts.windowEndMs }),
    runNotificationAndReplyScan: async () => {},
    runAutoBump: async (opts = {}) => events.push({ kind: 'bump', slot: opts.slot, windowEndMs: opts.windowEndMs }),
    runCrossComment: async (opts = {}) => events.push({ kind: 'cross', slot: opts.slot, windowEndMs: opts.windowEndMs }),
  };

  let fakeNow = new Date(2026, 11, 16, 7, 55, 0).getTime();
  const sched = new Scheduler({ store, workflows, now: () => fakeNow, rng: () => 0.5 });

  // 07:55 -> before 08:00-10:00 -> must NOT run
  await sched.tick();
  assert.equal(events.length, 0);

  // 08:25 -> inside 08:00-10:00 (span 120m, maxOffset 42m, rng 0.5 => offset 21m => target 08:21) -> runs!
  fakeNow = new Date(2026, 11, 16, 8, 25, 0).getTime();
  await sched.tick();
  assert.equal(events.length, 1);
  assert.equal(events[0].kind, 'post');
  assert.equal(events[0].slot, '08:00-10:00');
  assert.equal(events[0].windowEndMs, new Date(2026, 11, 16, 10, 0, 0).getTime());

  // 12:05 -> past 10:00-12:00 bump window (never ticked inside) -> must NOT trigger late!
  fakeNow = new Date(2026, 11, 16, 12, 5, 0).getTime();
  await sched.tick();
  assert.equal(events.filter((e) => e.kind === 'bump').length, 0);

  // 14:30 -> inside 14:00-16:00 cross window -> runs with exact 16:00 cutoff
  fakeNow = new Date(2026, 11, 16, 14, 30, 0).getTime();
  await sched.tick();
  const crossEv = events.find((e) => e.kind === 'cross');
  assert.ok(crossEv);
  assert.equal(crossEv.slot, '14:00-16:00');
  assert.equal(crossEv.windowEndMs, new Date(2026, 11, 16, 16, 0, 0).getTime());

  // 22:50 -> explicit range 22:30-23:30 runs even though activeHoursEnd is 22:00
  fakeNow = new Date(2026, 11, 16, 22, 50, 0).getTime();
  await sched.tick();
  const latePost = events.find((e) => e.slot === '22:30-23:30');
  assert.ok(latePost);
  assert.equal(latePost.windowEndMs, new Date(2026, 11, 16, 23, 30, 0).getTime());
});

test('WorkflowRunner stops mid-run when windowEndMs is reached during posting', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'fb-wf-cutoff-'));
  const store = new Store(dir);
  await store.init();
  store.updateSettings({
    postDelayMinSec: 0,
    postDelayMaxSec: 0,
    accountStaggerMinSec: 0,
    accountStaggerMaxSec: 0,
  });
  store.upsertAccount({ id: 'a1', name: 'Nick 1', status: 'READY' });
  store.addGroup({ accountId: 'a1', url: 'https://www.facebook.com/groups/g1', name: 'Nhóm 1' });
  store.addGroup({ accountId: 'a1', url: 'https://www.facebook.com/groups/g2', name: 'Nhóm 2' });
  store.addTemplate({ type: 'post', text: 'Nội dung bài' });

  let fakeNow = new Date(2026, 11, 16, 9, 59, 0).getTime();
  const windowEndMs = new Date(2026, 11, 16, 10, 0, 0).getTime();

  const postedGroups = [];
  const browserManager = {
    isManualLoginActive: () => false,
    withAccountPage: async (_id, _opts, fn) => fn({}),
  };
  const queue = new AccountQueueManager({ store, browserManager });
  const adapter = {
    postDiscussionToGroup: async (_page, url) => {
      postedGroups.push(url);
      // After posting group 1, clock advances past 10:00 cutoff!
      fakeNow = new Date(2026, 11, 16, 10, 0, 5).getTime();
      return { status: 'TRACKED', postUrl: `${url}/posts/1` };
    },
  };

  const wf = new WorkflowRunner({
    store,
    browserManager,
    adapter,
    queue,
    sleep: async () => {},
    rng: () => 0.5,
    now: () => fakeNow,
  });

  const res = await wf.runDailyPostSlot('08:00-10:00', { windowEndMs });
  assert.equal(res.posted, 1, 'Must stop immediately once windowEndMs is reached instead of posting group 2');
  assert.equal(postedGroups.length, 1);
  assert.ok(store.listLogs().some((l) => l.message.includes('Đã hết khoảng giờ đăng 08:00-10:00')));
});
