import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../src/storage/store.js';
import { AccountQueueManager } from '../src/engine/account-queue.js';
import { WorkflowRunner } from '../src/engine/workflows.js';
import { Scheduler } from '../src/engine/scheduler.js';
import { createHttpServer } from '../src/server/http-server.js';

async function setupCrossEnv() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'fb-cross-'));
  const store = new Store(dir);
  await store.init();
  store.updateSettings({
    accountStaggerMinSec: 0,
    accountStaggerMaxSec: 0,
    commentDelayMinSec: 0,
    commentDelayMaxSec: 0,
    crossCommentEnabled: true,
    crossCommentWindowHours: 120,
    crossCommentDelayMinutes: 10,
    crossCommentMaxPerPost: 2,
    crossCommentMaxPerDay: 25,
  });

  store.upsertAccount({ id: 'a1', name: 'Quang Đức', status: 'READY', fbProfileName: 'Quang Đức' });
  store.upsertAccount({ id: 'a2', name: 'Duk Duk', status: 'READY', fbProfileName: 'Duk Duk' });
  store.upsertAccount({ id: 'a3', name: 'Nick Ba', status: 'READY', fbProfileName: 'Nick Ba' });

  const browserManager = {
    isManualLoginActive: () => false,
    withAccountPage: async (accountId, _opts, fn) => fn({ accountId, goto: async () => {} }),
  };
  const queue = new AccountQueueManager({ store, browserManager });
  return { dir, store, browserManager, queue };
}

test('runCrossComment lets sibling accounts cross-comment each other posts, falls back to bump template, and enforces 1/post/day + delay/window', async () => {
  const { store, browserManager, queue } = await setupCrossEnv();
  store.addTemplate({ type: 'bump', text: 'Up phụ bài ạ' });

  const nowMs = new Date(2026, 11, 27, 14, 0, 0).getTime();
  // Eligible post by a1 (2 hours old)
  const p1 = store.addPost({
    accountId: 'a1',
    groupName: 'Nhóm Chung A',
    groupUrl: 'https://www.facebook.com/groups/nhomchung',
    postUrl: 'https://www.facebook.com/groups/nhomchung/posts/1001',
    status: 'TRACKED',
    createdAt: nowMs - 2 * 3600_000,
  });
  // Eligible post by a2 (1 hour old)
  const p2 = store.addPost({
    accountId: 'a2',
    groupName: 'Nhóm Chung B',
    groupUrl: 'https://www.facebook.com/groups/nhomb',
    postUrl: 'https://www.facebook.com/groups/nhomb/posts/2002',
    status: 'TRACKED',
    createdAt: nowMs - 1 * 3600_000,
  });
  // Too fresh post (2 minutes old < 10m delay) -> skipped in scheduled run
  const pFresh = store.addPost({
    accountId: 'a1',
    groupName: 'Nhóm Mới Đăng',
    groupUrl: 'https://www.facebook.com/groups/nhommoi',
    postUrl: 'https://www.facebook.com/groups/nhommoi/posts/3003',
    status: 'TRACKED',
    createdAt: nowMs - 2 * 60_000,
  });
  // Too old post (6 days > 120h window) -> skipped
  const pOld = store.addPost({
    accountId: 'a1',
    groupName: 'Nhóm Quá Cũ',
    groupUrl: 'https://www.facebook.com/groups/nhomcu',
    postUrl: 'https://www.facebook.com/groups/nhomcu/posts/4004',
    status: 'TRACKED',
    createdAt: nowMs - 144 * 3600_000,
  });

  const actions = [];
  const adapter = {
    verifyPostAuthoredBy: async (_page, ownerAcc) => ({
      allowed: true,
      status: 'match',
      postAuthor: { authorName: ownerAcc.fbProfileName },
    }),
    bumpPost: async (page, postUrl, text, opts) => {
      actions.push({ commenterId: page.accountId, postUrl, text, ownerId: opts.ownerAccount?.id });
      return true;
    },
  };

  const wf = new WorkflowRunner({
    store,
    browserManager,
    adapter,
    queue,
    sleep: async () => {},
    rng: () => 0.5,
    now: () => nowMs,
  });

  const res = await wf.runCrossComment({ manual: false });
  assert.equal(res.commented, 2, 'Exactly 2 eligible posts should each get 1 cross-comment today (never 2 siblings on same post same day)');

  for (const act of actions) {
    assert.notEqual(act.commenterId, act.ownerId, 'Account must NEVER cross-comment its own post');
    assert.equal(act.text, 'Up phụ bài ạ', 'Must fall back to bump template when no cross template exists');
  }
  const commentedUrls = new Set(actions.map((a) => a.postUrl));
  assert.ok(commentedUrls.has(p1.postUrl));
  assert.ok(commentedUrls.has(p2.postUrl));
  assert.ok(!commentedUrls.has(pFresh.postUrl), 'Must respect crossCommentDelayMinutes in scheduled mode');
  assert.ok(!commentedUrls.has(pOld.postUrl), 'Must skip posts older than crossCommentWindowHours (120h)');

  // Now add a dedicated `cross` template and run MANUAL -> pFresh is now eligible (delay=0 in manual), uses `cross` template!
  store.addTemplate({ type: 'cross', text: 'Cho mình xin giá nhé!' });
  actions.length = 0;
  const resManual = await wf.runCrossComment({ manual: true });
  assert.equal(resManual.commented, 1);
  assert.equal(actions[0].postUrl, pFresh.postUrl);
  assert.equal(actions[0].text, 'Cho mình xin giá nhé!');

  const freshUpdated = store.listPosts().find((p) => p.id === pFresh.id);
  assert.equal(freshUpdated.crossCommentCount, 1);
});

test('runCrossComment skips inaccessible private group without stopping owner post, but stops mismatched stranger post', async () => {
  const { store, browserManager, queue } = await setupCrossEnv();
  store.addTemplate({ type: 'cross', text: 'Up phụ!' });

  const nowMs = new Date(2026, 11, 27, 15, 0, 0).getTime();
  const pPrivate = store.addPost({
    accountId: 'a1',
    groupName: 'Nhóm Kín',
    postUrl: 'https://www.facebook.com/groups/kin/posts/5001',
    status: 'TRACKED',
    createdAt: nowMs - 3600_000,
  });
  const pStranger = store.addPost({
    accountId: 'a1',
    groupName: 'Nhóm Lẫn Bài Người Khác',
    postUrl: 'https://www.facebook.com/groups/stranger/posts/5002',
    status: 'TRACKED',
    createdAt: nowMs - 3600_000,
  });

  let bumpCalled = 0;
  const adapter = {
    verifyPostAuthoredBy: async (page, _ownerAcc) => {
      // Simulate unknown (private group inaccessible to sibling) vs mismatch (stranger post)
      if (page._lastUrl === pPrivate.postUrl) {
        return { allowed: false, status: 'unknown', postAuthor: { authorName: '' } };
      }
      return { allowed: false, status: 'mismatch', postAuthor: { authorName: 'Người Lạ' } };
    },
    bumpPost: async () => {
      bumpCalled += 1;
      return true;
    },
  };
  const bmWithUrl = {
    isManualLoginActive: () => false,
    withAccountPage: async (accountId, _opts, fn) => {
      const p = { accountId, _lastUrl: '', goto: async (u) => { p._lastUrl = u; } };
      return fn(p);
    },
  };
  const q2 = new AccountQueueManager({ store, browserManager: bmWithUrl });
  const wf = new WorkflowRunner({
    store,
    browserManager: bmWithUrl,
    adapter,
    queue: q2,
    sleep: async () => {},
    now: () => nowMs,
  });

  const res = await wf.runCrossComment({ manual: true });
  assert.equal(res.commented, 0);
  assert.equal(bumpCalled, 0);

  const afterPrivate = store.listPosts().find((p) => p.id === pPrivate.id);
  const afterStranger = store.listPosts().find((p) => p.id === pStranger.id);
  assert.equal(afterPrivate.status, 'TRACKED', 'Inaccessible private group must NOT stop owner post');
  assert.equal(afterStranger.status, 'STOPPED', 'Confirmed stranger post mismatch MUST be stopped');
});

test('Scheduler triggers runCrossComment on its own dailyCrossCommentSlots and HTTP API exposes POST /api/actions/cross-comment-now', async () => {
  const { dir, store, browserManager, queue } = await setupCrossEnv();
  store.updateSettings({
    activeHoursStart: '07:00',
    activeHoursEnd: '22:00',
    dailyPostSlots: [],
    dailyBumpSlots: ['11:30'],
    dailyCrossCommentSlots: ['11:30'],
    slotJitterMinutes: 0,
    crossCommentEnabled: true,
    realtimeComments: true,
  });

  const calls = [];
  const workflows = {
    runDailyPostSlot: async () => {},
    runNotificationAndReplyScan: async () => {},
    runAutoBump: async (opts) => calls.push({ fn: 'bump', opts }),
    runCrossComment: async (opts) => calls.push({ fn: 'cross', opts }),
  };

  const sched = new Scheduler({
    store,
    workflows,
    now: () => new Date(2026, 11, 27, 11, 31, 0).getTime(),
    rng: () => 0.5,
  });
  await sched.tick();
  assert.equal(calls.some((c) => c.fn === 'bump' && c.opts?.slot === '11:30'), true);
  assert.equal(calls.some((c) => c.fn === 'cross' && c.opts?.slot === '11:30'), true);

  const server = createHttpServer({ store, browserManager, adapter: {}, queue, workflows, publicDir: dir });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const res = await fetch(`${base}/api/actions/cross-comment-now`, { method: 'POST' });
    assert.equal(res.status, 202);
    assert.equal(calls.some((c) => c.fn === 'cross' && c.opts?.manual === true), true);
  } finally {
    server.close();
  }
});
