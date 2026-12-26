import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../src/storage/store.js';
import { AccountQueueManager } from '../src/engine/account-queue.js';
import { WorkflowRunner } from '../src/engine/workflows.js';
import { createHttpServer } from '../src/server/http-server.js';

test('Store persists commentLogs and supports list and delete', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'fb-cmt-store-'));
  const store = new Store(dir);
  await store.init();

  const rec1 = store.addCommentRecord({
    type: 'reply',
    accountId: 'a1',
    postOwnerAccountId: 'a1',
    postId: 'p1',
    postUrl: 'https://www.facebook.com/groups/g1/posts/101',
    groupId: 'g1',
    groupUrl: 'https://www.facebook.com/groups/g1',
    groupName: 'Xe Ghép TB-HN',
    targetAuthor: 'Khách A',
    commentText: 'Liên hệ 0912345678 nhé ạ',
    hasImage: true,
    createdAt: 1700000001000,
  });
  const rec2 = store.addCommentRecord({
    type: 'cross',
    accountId: 'a2',
    postOwnerAccountId: 'a1',
    postId: 'p1',
    postUrl: 'https://www.facebook.com/groups/g1/posts/101',
    groupId: 'g1',
    groupUrl: 'https://www.facebook.com/groups/g1',
    groupName: 'Xe Ghép TB-HN',
    targetAuthor: 'Quang Đức',
    commentText: 'Up phụ bài ạ',
    hasImage: false,
    createdAt: 1700000002000,
  });

  assert.equal(store.listCommentRecords().length, 2);
  assert.equal(store.listCommentRecords()[0].id, rec2.id);
  assert.equal(store.getSnapshot().commentLogs.length, 2);

  await store.flush();

  const reloaded = new Store(dir);
  await reloaded.init();
  assert.equal(reloaded.listCommentRecords().length, 2);
  assert.equal(reloaded.listCommentRecords()[1].id, rec1.id);
  assert.equal(reloaded.listCommentRecords()[1].hasImage, true);

  assert.equal(reloaded.deleteCommentRecord(rec1.id), true);
  assert.equal(reloaded.deleteCommentRecord('cmt_missing'), false);
  assert.equal(reloaded.listCommentRecords().length, 1);
  assert.equal(reloaded.listCommentRecords()[0].id, rec2.id);
});

test('WorkflowRunner records comment history for reply, realtime reply, bump, and cross-comment', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'fb-cmt-wf-'));
  const store = new Store(dir);
  await store.init();
  store.updateSettings({
    accountStaggerMinSec: 0,
    accountStaggerMaxSec: 0,
    commentDelayMinSec: 0,
    commentDelayMaxSec: 0,
    bumpWindowHours: 24,
    bumpIdleHours: 0,
    bumpMaxPerPost: 3,
    bumpMaxPerDay: 20,
    crossCommentEnabled: true,
    crossCommentWindowHours: 120,
    crossCommentDelayMinutes: 0,
    crossCommentMaxPerPost: 3,
    crossCommentMaxPerDay: 20,
  });

  store.upsertAccount({ id: 'a1', name: 'quang đức', status: 'READY', fbProfileName: 'Quang Đức' });
  store.upsertAccount({ id: 'a2', name: 'duk duk', status: 'READY', fbProfileName: 'Dukk Dukk' });

  const grp = store.addGroup({
    accountId: 'a1',
    url: 'https://www.facebook.com/groups/xeghep1',
    name: 'xe ghep tb-hn',
  });

  store.addTemplate({ type: 'reply', text: 'Gọi 0988111222 nhé ạ' });
  store.addTemplate({ type: 'bump', text: 'Chấm bài lên ạ' });
  store.addTemplate({ type: 'cross', text: 'Cho mình xin lịch xe' });

  const nowMs = new Date(2026, 11, 27, 16, 0, 0).getTime();
  const post = store.addPost({
    accountId: 'a1',
    groupId: grp.id,
    groupUrl: grp.url,
    groupName: grp.name,
    postUrl: 'https://www.facebook.com/groups/xeghep1/posts/999',
    contentSnippet: 'Xe ghép chạy hàng ngày',
    slotKey: '2026-12-27|12:00',
    status: 'TRACKED',
    createdAt: nowMs - 3 * 3600_000,
  });

  const browserManager = {
    isManualLoginActive: () => false,
    withAccountPage: async (accountId, _opts, fn) => fn({ accountId, goto: async () => {} }),
  };
  const queue = new AccountQueueManager({ store, browserManager });

  let scanRound = 0;
  const adapter = {
    scanNotifications: async () => ({ commentNotifications: [], approvalNotifications: [] }),
    extractPostComments: async () => {
      scanRound += 1;
      if (scanRound === 1) {
        return [{ commentId: 'c_sched_1', authorUrl: 'https://www.facebook.com/k1', authorName: 'Khách 1', text: 'Còn xe không' }];
      }
      return [{ commentId: 'c_rt_1', authorUrl: 'https://www.facebook.com/k2', authorName: 'Khách 2', text: 'Giá bao nhiêu' }];
    },
    replyToComment: async () => true,
    bumpPost: async () => true,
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

  // 1. Scheduled reply
  const replyRes = await wf.runNotificationAndReplyScan({ manual: true });
  assert.equal(replyRes.replied, 1);

  // 2. Realtime reply
  const rtRes = await wf.handleRealtimeCommentNotification('a1', {
    href: `${post.postUrl}?comment_id=c_rt_1`,
    text: 'Khách 2 đã bình luận về bài viết của bạn',
  });
  assert.equal(rtRes.replied, 1);

  // 3. Auto bump
  const bumpRes = await wf.runAutoBump({ manual: true });
  assert.equal(bumpRes.bumped, 1);

  // 4. Cross comment
  const crossRes = await wf.runCrossComment({ manual: true });
  assert.equal(crossRes.commented, 1);

  const records = store.listCommentRecords();
  assert.equal(records.length, 4);

  const byType = {
    cross: records.find((r) => r.type === 'cross'),
    bump: records.find((r) => r.type === 'bump'),
    replies: records.filter((r) => r.type === 'reply'),
  };

  assert.equal(byType.replies.length, 2);
  assert.ok(byType.replies.some((r) => r.accountId === 'a1' && r.targetAuthor === 'Khách 1' && r.postUrl === post.postUrl));
  assert.ok(byType.replies.some((r) => r.accountId === 'a1' && r.targetAuthor === 'Khách 2' && r.postUrl === post.postUrl));

  assert.ok(byType.bump);
  assert.equal(byType.bump.accountId, 'a1');
  assert.equal(byType.bump.groupName, 'xe ghep tb-hn');
  assert.equal(byType.bump.postUrl, post.postUrl);
  assert.equal(byType.bump.commentText, 'Chấm bài lên ạ');

  assert.ok(byType.cross);
  assert.equal(byType.cross.accountId, 'a2');
  assert.equal(byType.cross.postOwnerAccountId, 'a1');
  assert.equal(byType.cross.targetAuthor, 'quang đức');
  assert.equal(byType.cross.postUrl, post.postUrl);
  assert.equal(byType.cross.commentText, 'Cho mình xin lịch xe');
});

test('HTTP server exposes GET /api/comments, /api/state commentLogs, and DELETE /api/comments/:id', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'fb-cmt-http-'));
  const publicDir = await fs.mkdtemp(path.join(os.tmpdir(), 'fb-cmt-pub-'));
  await fs.writeFile(path.join(publicDir, 'index.html'), '<h1>Dashboard</h1>', 'utf8');

  const store = new Store(dir);
  await store.init();
  const c1 = store.addCommentRecord({
    type: 'cross',
    accountId: 'a2',
    postOwnerAccountId: 'a1',
    groupName: 'Nhóm Test',
    postUrl: 'https://www.facebook.com/groups/test/posts/123',
    commentText: 'Up hộ',
  });

  const browserManager = { isManualLoginActive: () => false };
  const queue = new AccountQueueManager({ store, browserManager });
  const server = createHttpServer({ store, browserManager, adapter: {}, queue, workflows: {}, publicDir });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;

  try {
    const listRes = await fetch(`${base}/api/comments`);
    assert.equal(listRes.status, 200);
    const listBody = await listRes.json();
    assert.equal(listBody.comments.length, 1);
    assert.equal(listBody.comments[0].id, c1.id);

    const stateRes = await fetch(`${base}/api/state`);
    const stateBody = await stateRes.json();
    assert.equal(stateBody.commentLogs.length, 1);

    const delRes = await fetch(`${base}/api/comments/${c1.id}`, { method: 'DELETE' });
    assert.equal(delRes.status, 200);
    assert.equal((await delRes.json()).ok, true);

    const afterRes = await fetch(`${base}/api/comments`);
    assert.equal((await afterRes.json()).comments.length, 0);
  } finally {
    server.close();
  }
});
