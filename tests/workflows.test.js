import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../src/storage/store.js';
import { AccountQueueManager } from '../src/engine/account-queue.js';
import { WorkflowRunner } from '../src/engine/workflows.js';
import { CheckpointError } from '../src/browser/browser-manager.js';

async function setupWorkflowEnv() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'fb-wf-'));
  const store = new Store(dir);
  await store.init();
  store.upsertAccount({ id: 'a1', name: 'Nick 1', status: 'READY', fbProfileUrl: 'https://www.facebook.com/nick1', fbProfileName: 'Nick Một' });
  store.upsertAccount({ id: 'a2', name: 'Nick 2', status: 'READY', fbProfileUrl: 'https://www.facebook.com/nick2', fbProfileName: 'Nick Hai' });
  store.addTemplate({ type: 'post', text: 'Bán hàng uy tín' });
  store.addTemplate({ type: 'reply', text: 'Liên hệ 0909123456 ạ' });
  store.addTemplate({ type: 'bump', text: 'Up bài ạ' });

  const browserManager = {
    isManualLoginActive: () => false,
    withAccountPage: async (_accountId, _opts, fn) => fn({ accountId: _accountId }),
  };
  const queue = new AccountQueueManager({ store, browserManager });
  return { store, browserManager, queue };
}

test('runDailyPostSlot posts to due groups, saves TRACKED & PENDING_APPROVAL, and isolates CheckpointError', async () => {
  const { store, browserManager, queue } = await setupWorkflowEnv();
  const g1 = store.addGroup({ url: 'https://www.facebook.com/groups/g1', accountId: 'a1', name: 'G1' });
  const g2 = store.addGroup({ url: 'https://www.facebook.com/groups/g2', accountId: 'a1', name: 'G2' });
  const g3 = store.addGroup({ url: 'https://www.facebook.com/groups/g3', accountId: 'a2', name: 'G3' });

  const adapter = {
    postDiscussionToGroup: async (page, groupUrl) => {
      if (page.accountId === 'a1' && groupUrl.includes('/g1')) {
        throw new CheckpointError('Checkpoint', 'CHECKPOINT');
      }
      if (groupUrl.includes('/g3')) {
        return { status: 'PENDING_APPROVAL', reason: 'Chờ duyệt' };
      }
      return { status: 'TRACKED', postUrl: `${groupUrl}/posts/100` };
    },
  };

  const wf = new WorkflowRunner({
    store,
    browserManager,
    adapter,
    queue,
    sleep: async () => {},
    rng: () => 0.99,
    now: () => new Date(2026, 11, 16, 8, 30, 0).getTime(),
  });

  const res = await wf.runDailyPostSlot('08:30');
  assert.equal(store.getAccount('a1').status, 'NEEDS_ATTENTION');
  assert.equal(store.getAccount('a2').status, 'READY');
  assert.equal(res.pending, 1);
  assert.equal(store.listPosts().some((p) => p.groupId === g3.id && p.status === 'PENDING_APPROVAL'), true);
  assert.equal(store.listPosts().some((p) => p.groupId === g2.id), false);
  assert.equal(store.listPosts().some((p) => p.groupId === g1.id), false);

  // Moderated group g3 must be automatically disabled so next day will NOT post to it again
  const g3After = store.listGroups().find((g) => g.id === g3.id);
  assert.equal(g3After.enabled, false);
  assert.ok(g3After.disabledReason);

  let nextDayCalls = 0;
  const wfNextDay = new WorkflowRunner({
    store,
    browserManager,
    adapter: {
      postDiscussionToGroup: async () => {
        nextDayCalls += 1;
        return { status: 'TRACKED', postUrl: 'https://www.facebook.com/groups/g3/posts/200' };
      },
    },
    queue,
    sleep: async () => {},
    rng: () => 0.5,
    now: () => new Date(2026, 11, 17, 8, 30, 0).getTime(),
  });
  await wfNextDay.runDailyPostSlot('08:30');
  assert.equal(nextDayCalls, 0, 'Auto-disabled moderated group must not be posted to on the next day');
});

test('runNotificationAndReplyScan promotes pending approval, replies to customers and sibling cross-comments, and skips post owner self-comment', async () => {
  const { store, browserManager, queue } = await setupWorkflowEnv();
  const g1 = store.addGroup({ url: 'https://www.facebook.com/groups/g1', accountId: 'a1', name: 'Chợ Tốt' });
  const pendingPost = store.addPost({
    accountId: 'a1',
    groupId: g1.id,
    groupUrl: g1.url,
    groupName: 'Chợ Tốt',
    status: 'PENDING_APPROVAL',
    contentSnippet: 'Bán hàng uy tín',
  });
  const trackedPost = store.addPost({
    accountId: 'a1',
    groupId: g1.id,
    groupUrl: g1.url,
    groupName: 'Chợ Tốt',
    postUrl: 'https://www.facebook.com/groups/g1/posts/555',
    status: 'TRACKED',
  });

  const repliedTargets = [];
  const adapter = {
    scanNotifications: async () => ({
      approvalNotifications: [
        { href: 'https://www.facebook.com/groups/g1/posts/999', text: 'Quản trị viên đã phê duyệt bài viết của bạn trong Chợ Tốt' },
      ],
      commentNotifications: [
        { href: 'https://www.facebook.com/groups/g1/posts/555?comment_id=c1', text: 'Khách đã bình luận' },
      ],
    }),
    extractPostComments: async (_page, postUrl) => {
      if (postUrl.includes('/555')) {
        return [
          { commentId: 'c-self', authorUrl: 'https://www.facebook.com/nick1?ref=1', authorName: 'Nick Một', text: 'Up bài' },
          { commentId: 'c-sibling', authorUrl: 'https://www.facebook.com/nick2?ref=1', authorName: 'Nick Hai', text: 'Còn xe không bạn?' },
          { commentId: 'c-cust', authorUrl: 'https://www.facebook.com/khach99', authorName: 'Khách 99', text: 'Cho xin giá' },
        ];
      }
      return [];
    },
    replyToComment: async (_page, _postUrl, target, replyText) => {
      repliedTargets.push({ commentId: target.commentId, replyText });
      return true;
    },
  };

  const wf = new WorkflowRunner({
    store,
    browserManager,
    adapter,
    queue,
    sleep: async () => {},
    rng: () => 0,
    now: () => Date.parse('2026-12-16T10:00:00Z'),
  });

  const res = await wf.runNotificationAndReplyScan({ includeFallback: false });
  assert.equal(res.promoted, 1);
  assert.equal(res.replied, 2);
  assert.deepEqual(repliedTargets, [
    { commentId: 'c-sibling', replyText: 'Liên hệ 0909123456 ạ' },
    { commentId: 'c-cust', replyText: 'Liên hệ 0909123456 ạ' },
  ]);
  assert.equal(store.listPosts().find((p) => p.id === pendingPost.id).status, 'TRACKED');
  assert.equal(store.listPosts().find((p) => p.id === pendingPost.id).postUrl, 'https://www.facebook.com/groups/g1/posts/999');
  assert.equal(store.listPosts().find((p) => p.id === trackedPost.id).replyCount, 2);
});

test('runAutoBump bumps 1 eligible post per group per day within 24h & 6h idle', async () => {
  const { store, browserManager, queue } = await setupWorkflowEnv();
  const now = new Date(2026, 11, 16, 18, 0, 0).getTime();
  const h = 3600_000;
  const g1 = store.addGroup({ url: 'https://www.facebook.com/groups/g1', accountId: 'a1', name: 'G1' });

  store.addPost({
    id: 'p-old-1',
    accountId: 'a1',
    groupId: g1.id,
    postUrl: 'https://www.facebook.com/groups/g1/posts/1',
    status: 'TRACKED',
    createdAt: now - 14 * h,
    bumpCount: 0,
  });
  store.addPost({
    id: 'p-old-2',
    accountId: 'a1',
    groupId: g1.id,
    postUrl: 'https://www.facebook.com/groups/g1/posts/2',
    status: 'TRACKED',
    createdAt: now - 10 * h,
    bumpCount: 0,
  });

  const bumpedUrls = [];
  const adapter = {
    bumpPost: async (_page, postUrl) => {
      bumpedUrls.push(postUrl);
      return true;
    },
  };

  const wf = new WorkflowRunner({
    store,
    browserManager,
    adapter,
    queue,
    sleep: async () => {},
    rng: () => 0,
    now: () => now,
  });

  const res1 = await wf.runAutoBump();
  const res2 = await wf.runAutoBump();
  assert.equal(res1.bumped, 1);
  assert.equal(res2.bumped, 0);
  assert.deepEqual(bumpedUrls, ['https://www.facebook.com/groups/g1/posts/1']);
  assert.equal(store.getDailyStats('a1', '2026-12-16').replies, 0);
  assert.equal(store.getDailyStats('a1', '2026-12-16').bumps, 1);
});

test('runDailyPostSlot runs accounts in parallel and strictly posts each account ONLY to its own groups', async () => {
  const { store, browserManager, queue } = await setupWorkflowEnv();
  store.updateSettings({ accountStaggerMinSec: 0, accountStaggerMaxSec: 0 });

  store.addGroup({ url: 'https://www.facebook.com/groups/acc1-only-1', accountId: 'a1', name: 'Nhóm Acc 1A' });
  store.addGroup({ url: 'https://www.facebook.com/groups/acc1-only-2', accountId: 'a1', name: 'Nhóm Acc 1B' });
  store.addGroup({ url: 'https://www.facebook.com/groups/acc2-only-1', accountId: 'a2', name: 'Nhóm Acc 2A' });
  store.addGroup({ url: 'https://www.facebook.com/groups/acc2-only-2', accountId: 'a2', name: 'Nhóm Acc 2B' });

  const postedByAccount = { a1: [], a2: [] };
  let activeConcurrent = 0;
  let maxConcurrent = 0;

  const adapter = {
    postDiscussionToGroup: async (page, groupUrl) => {
      activeConcurrent += 1;
      maxConcurrent = Math.max(maxConcurrent, activeConcurrent);
      await new Promise((r) => setTimeout(r, 25));
      postedByAccount[page.accountId].push(groupUrl);
      activeConcurrent -= 1;
      return { status: 'TRACKED', postUrl: `${groupUrl}/posts/999` };
    },
  };

  let fakeNow = new Date(2026, 11, 27, 8, 30, 0).getTime();
  const wf = new WorkflowRunner({
    store,
    browserManager,
    adapter,
    queue,
    sleep: async () => {},
    rng: () => 0.5,
    now: () => fakeNow,
  });

  const res = await wf.runDailyPostSlot('08:30');
  assert.equal(res.posted, 4);
  assert.equal(maxConcurrent, 2, 'Both accounts should post concurrently in parallel');
  assert.deepEqual(postedByAccount.a1.sort(), [
    'https://www.facebook.com/groups/acc1-only-1',
    'https://www.facebook.com/groups/acc1-only-2',
  ]);
  assert.deepEqual(postedByAccount.a2.sort(), [
    'https://www.facebook.com/groups/acc2-only-1',
    'https://www.facebook.com/groups/acc2-only-2',
  ]);

  // Advance to next day; scoped single-account manual post must NOT touch other accounts
  fakeNow = new Date(2026, 11, 28, 14, 0, 0).getTime();
  postedByAccount.a1.length = 0;
  postedByAccount.a2.length = 0;
  await wf.runDailyPostSlot('14:00', { manual: true, accountId: 'a1' });
  assert.equal(postedByAccount.a1.length, 2);
  assert.equal(postedByAccount.a2.length, 0, 'Scoped accountId post must NOT post for a2');
});
