import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { normalizeProfileUrl } from '../src/core/normalize.js';
import { isOwnComment } from '../src/core/rules.js';
import { Store } from '../src/storage/store.js';
import { BrowserManager } from '../src/browser/browser-manager.js';
import { AccountQueueManager } from '../src/engine/account-queue.js';
import { WorkflowRunner } from '../src/engine/workflows.js';
import { Scheduler } from '../src/engine/scheduler.js';

test('Bug 2: normalizeProfileUrl handles relative paths and /groups/<gid>/user/<uid> links; isOwnComment falls back to name when accUrl is empty', () => {
  assert.equal(normalizeProfileUrl('/nguyenvana?__tn__=R'), 'https://www.facebook.com/nguyenvana');
  assert.equal(normalizeProfileUrl('/groups/12345/user/1000888999/'), 'https://www.facebook.com/profile.php?id=1000888999');
  assert.equal(
    isOwnComment(
      { authorUrl: 'https://www.facebook.com/groups/12345/user/1000888999/', authorName: 'Shop A' },
      [{ fbProfileUrl: '', fbProfileName: 'Shop A' }]
    ),
    true
  );
  assert.equal(
    isOwnComment(
      { authorUrl: '/groups/12345/user/1000888999/', authorName: 'Other' },
      [{ fbProfileUrl: 'https://www.facebook.com/profile.php?id=1000888999', fbProfileName: 'Shop A' }]
    ),
    true
  );
});

test('Bug 1: openManualLogin waits for active context release without launching concurrently on locked profile', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'fb-lock-race-'));
  let activeLaunches = 0;
  let maxConcurrentLaunches = 0;
  const bm = new BrowserManager({
    profilesDir: dir,
    launchPersistentContext: async () => {
      activeLaunches += 1;
      maxConcurrentLaunches = Math.max(maxConcurrentLaunches, activeLaunches);
      return {
        pages: () => [{ setDefaultTimeout: () => {}, goto: async () => {} }],
        newPage: async () => ({ setDefaultTimeout: () => {}, goto: async () => {} }),
        on: () => {},
        close: async () => {
          activeLaunches -= 1;
        },
      };
    },
  });

  let releaseJob;
  const jobGate = new Promise((r) => (releaseJob = r));
  const jobPromise = bm.withAccountPage('a1', { headless: true }, async () => {
    await jobGate;
  });

  await new Promise((r) => setTimeout(r, 10));
  const loginPromise = bm.openManualLogin('a1');
  assert.equal(bm.isManualLoginActive('a1'), true);
  releaseJob();
  await Promise.all([jobPromise, loginPromise]);
  assert.equal(maxConcurrentLaunches, 1);
  await bm.closeAll();
});

test('Bug 3 & 6: notification matches exact older post URL first and increments replyCount accurately for multiple comments', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'fb-notif-exact-'));
  const store = new Store(dir);
  await store.init();
  store.upsertAccount({ id: 'a1', name: 'Nick 1', status: 'READY' });
  store.addTemplate({ type: 'reply', text: 'Liên hệ 0909' });
  const g1 = store.addGroup({ url: 'https://www.facebook.com/groups/g1', accountId: 'a1', name: 'G1' });

  const oldPost = store.addPost({
    id: 'p-old',
    accountId: 'a1',
    groupId: g1.id,
    groupUrl: g1.url,
    postUrl: 'https://www.facebook.com/groups/g1/posts/111',
    status: 'TRACKED',
    createdAt: Date.now() - 3 * 24 * 3600_000,
  });
  const newPost = store.addPost({
    id: 'p-new',
    accountId: 'a1',
    groupId: g1.id,
    groupUrl: g1.url,
    postUrl: 'https://www.facebook.com/groups/g1/posts/222',
    status: 'TRACKED',
    createdAt: Date.now(),
  });

  const browserManager = { isManualLoginActive: () => false, withAccountPage: async (_id, _o, fn) => fn({}) };
  const queue = new AccountQueueManager({ store, browserManager });
  const scannedUrls = [];
  const adapter = {
    scanNotifications: async () => ({
      approvalNotifications: [],
      commentNotifications: [{ href: 'https://www.facebook.com/groups/g1/posts/111?comment_id=c1', text: 'Khách bình luận' }],
    }),
    extractPostComments: async (_p, postUrl) => {
      scannedUrls.push(postUrl);
      return [
        { commentId: 'c1', authorUrl: 'https://www.facebook.com/k1', authorName: 'K1', text: 'Giá?' },
        { commentId: 'c2', authorUrl: 'https://www.facebook.com/k2', authorName: 'K2', text: 'Còn không?' },
      ];
    },
    replyToComment: async () => true,
  };

  const wf = new WorkflowRunner({ store, browserManager, adapter, queue, sleep: async () => {}, rng: () => 0 });
  const res = await wf.runNotificationAndReplyScan({ includeFallback: false });
  assert.equal(res.replied, 2);
  assert.equal(scannedUrls.length, 1);
  assert.ok(scannedUrls[0].startsWith('https://www.facebook.com/groups/g1/posts/111'));
  assert.equal(store.listPosts().find((p) => p.id === oldPost.id).replyCount, 2);
  assert.equal(store.listPosts().find((p) => p.id === newPost.id).replyCount, 0);
});

test('Bug 4: findPendingPostMatch matches by groupUrl from approval href even when groupName is a slug', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'fb-pending-match-'));
  const store = new Store(dir);
  await store.init();
  store.addPost({
    id: 'p1',
    accountId: 'a1',
    groupUrl: 'https://www.facebook.com/groups/chotot123',
    groupName: 'chotot123',
    status: 'PENDING_APPROVAL',
    contentSnippet: 'Bán hàng',
  });
  store.addPost({
    id: 'p2',
    accountId: 'a1',
    groupUrl: 'https://www.facebook.com/groups/raovat456',
    groupName: 'raovat456',
    status: 'PENDING_APPROVAL',
    contentSnippet: 'Bán hàng',
  });

  const matched = store.findPendingPostMatch(
    'a1',
    'Quản trị viên đã phê duyệt bài viết của bạn trong Chợ Tốt Hà Nội',
    '',
    'https://www.facebook.com/groups/raovat456/posts/999'
  );
  assert.equal(matched?.id, 'p2');
});

test('Bug 6: Store.init resets stale RUNNING account status back to READY', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'fb-stale-run-'));
  const s1 = new Store(dir);
  await s1.init();
  const acc = s1.upsertAccount({ name: 'Nick 1', status: 'RUNNING' });
  await s1.flush();

  const s2 = new Store(dir);
  await s2.init();
  assert.equal(s2.getAccount(acc.id).status, 'READY');
});

test('Bug 6: Scheduler.tick does not block 15m reply scan while daily post slot is in progress', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'fb-sched-nonblock-'));
  const store = new Store(dir);
  await store.init();
  store.updateSettings({ realtimeComments: false });

  let releasePost;
  const postGate = new Promise((r) => (releasePost = r));
  let scans = 0;

  const workflows = {
    runDailyPostSlot: async () => {
      await postGate;
    },
    runNotificationAndReplyScan: async () => {
      scans += 1;
    },
    runAutoBump: async () => {},
  };

  let fakeNow = new Date(2026, 11, 16, 8, 35, 0).getTime();
  const sched = new Scheduler({ store, workflows, now: () => fakeNow, rng: () => 0.5 });

  await sched.tick();
  assert.equal(scans, 1);
  await new Promise((r) => setTimeout(r, 5));

  fakeNow += 16 * 60_000;
  await sched.tick();
  assert.equal(scans, 2);

  releasePost();
});
