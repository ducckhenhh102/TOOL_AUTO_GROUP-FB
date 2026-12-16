import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { isOwnPostCommentNotification } from '../src/core/rules.js';
import { Store } from '../src/storage/store.js';
import { AccountQueueManager } from '../src/engine/account-queue.js';
import { WorkflowRunner } from '../src/engine/workflows.js';

test('isOwnPostCommentNotification accepts ONLY exact notif_t=group_comment on user own post', () => {
  assert.equal(
    isOwnPostCommentNotification(
      'https://www.facebook.com/groups/111/?post_id=222&comment_id=333&notif_t=group_comment&ref=notif',
      'Quang Đức đã bình luận về bài viết của bạn trong xe ghép'
    ),
    true
  );

  // Rejects group_comment_follow, group_comment_reply, comment_mention, close_friend_comment
  assert.equal(
    isOwnPostCommentNotification(
      'https://www.facebook.com/groups/111/?post_id=222&comment_id=333&notif_t=group_comment_follow&ref=notif',
      'Quang Đức cũng đã bình luận về bài viết của Trần B'
    ),
    false
  );
  assert.equal(
    isOwnPostCommentNotification(
      'https://www.facebook.com/groups/111/?post_id=222&comment_id=333&notif_t=group_comment_reply&ref=notif',
      'Quang Đức đã trả lời bình luận của bạn'
    ),
    false
  );
  assert.equal(
    isOwnPostCommentNotification(
      'https://www.facebook.com/groups/111/posts/222/?comment_id=333',
      'Quang Phúc bình luận về bài viết của Nguyễn Duy Hưng'
    ),
    false
  );
  assert.equal(
    isOwnPostCommentNotification(
      'https://www.facebook.com/groups/111/posts/222/?comment_id=333',
      'Hồng đã nêu bật một bình luận để bạn xem thử'
    ),
    false
  );
});

test('WorkflowRunner strictly replies ONLY to posts already tracked in db.posts and NEVER auto-tracks or replies on other posts', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'fb-own-only-'));
  const store = new Store(dir);
  await store.init();
  store.upsertAccount({ id: 'a1', name: 'Nick 1', status: 'READY' });
  const grp = store.addGroup({ url: 'https://www.facebook.com/groups/2076393319729275', accountId: 'a1', name: 'xe ghép tb-hnoi' });
  store.addTemplate({ type: 'reply', text: 'Liên hệ SĐT 08.854.523 nhé!' });

  // Only THIS post was published by our tool
  store.addPost({
    id: 'my-own-post',
    accountId: 'a1',
    groupId: grp.id,
    groupUrl: grp.url,
    groupName: grp.name,
    postUrl: 'https://www.facebook.com/groups/2076393319729275/posts/999000111/',
    status: 'TRACKED',
    slotKey: '2026-12-16:08:30',
  });

  const repliedPostUrls = [];
  const browserManager = { isManualLoginActive: () => false, withAccountPage: async (_id, _o, fn) => fn({}) };
  const queue = new AccountQueueManager({ store, browserManager });
  const adapter = {
    scanNotifications: async () => ({
      approvalNotifications: [],
      commentNotifications: [
        // Another person's post in the SAME group!
        {
          href: 'https://www.facebook.com/groups/2076393319729275/?post_id=888777666&comment_id=c-other&notif_t=group_comment&ref=notif',
          text: 'Khách A đã bình luận về bài viết của bạn trong xe ghép tb-hnoi',
        },
        // Follow notification on another person's post
        {
          href: 'https://www.facebook.com/groups/2076393319729275/?post_id=777666555&comment_id=c-follow&notif_t=group_comment_follow&ref=notif',
          text: 'Khách B cũng đã bình luận',
        },
        // Notification on OUR published post!
        {
          href: 'https://www.facebook.com/groups/2076393319729275/?post_id=999000111&comment_id=c-mine&notif_t=group_comment&ref=notif',
          text: 'Khách C đã bình luận về bài viết của bạn trong xe ghép tb-hnoi',
        },
      ],
    }),
    extractPostComments: async (_page, url) => {
      if (url.includes('999000111')) {
        return [{ commentId: 'c-mine', authorName: 'Khách C', authorUrl: 'https://www.facebook.com/khachc', text: 'Đặt xe ạ' }];
      }
      return [{ commentId: 'c-other', authorName: 'Khách A', authorUrl: 'https://www.facebook.com/khacha', text: 'Hỏi xe' }];
    },
    replyToComment: async (_page, url) => {
      repliedPostUrls.push(url);
      return true;
    },
  };

  const wf = new WorkflowRunner({ store, browserManager, adapter, queue, sleep: async () => {}, rng: () => 0 });

  // 1. Real-time notification for OTHER post (888777666) in same group -> MUST BE IGNORED
  const rtOther = await wf.handleRealtimeCommentNotification('a1', {
    href: 'https://www.facebook.com/groups/2076393319729275/?post_id=888777666&comment_id=c-other&notif_t=group_comment&ref=notif',
    text: 'Thông báo đẩy trực tiếp (WebSocket)',
  });
  assert.equal(rtOther.replied, 0);
  assert.equal(store.listPosts().length, 1, 'must NOT auto-add untracked posts to db.posts');

  // 2. Notification scan -> MUST reply ONLY to our post (999000111)
  const scanRes = await wf.runNotificationAndReplyScan({ includeFallback: false });
  assert.equal(scanRes.replied, 1);
  assert.equal(repliedPostUrls.length, 1);
  assert.ok(repliedPostUrls[0].includes('999000111'));
  assert.equal(store.listPosts().length, 1);
});
