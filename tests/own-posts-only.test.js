import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { isOwnPostCommentNotification } from '../src/core/rules.js';
import { Store } from '../src/storage/store.js';
import { AccountQueueManager } from '../src/engine/account-queue.js';
import { WorkflowRunner } from '../src/engine/workflows.js';

test('isOwnPostCommentNotification accepts ONLY exact notif_t=group_comment or explicit own-post wording', () => {
  assert.equal(
    isOwnPostCommentNotification(
      'https://www.facebook.com/groups/111/?post_id=222&comment_id=333&notif_t=group_comment&ref=notif',
      'Quang Đức đã bình luận về bài viết của bạn trong xe ghép'
    ),
    true
  );
  assert.equal(
    isOwnPostCommentNotification(
      'https://www.facebook.com/groups/111/posts/222/?comment_id=333',
      'Khách đã bình luận về bài viết của bạn trong xe ghép'
    ),
    true
  );

  // Rejects follow, reply on other posts, mentions, other authors, or bare comment_id without own-post signal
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

test('Replies on ALL own posts (tool or manual) inside selected enabled groups, ignores unselected/disabled groups and other people posts', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'fb-own-grp-'));
  const store = new Store(dir);
  await store.init();
  store.upsertAccount({ id: 'a1', name: 'Nick 1', status: 'READY' });
  const selectedGrp = store.addGroup({
    url: 'https://www.facebook.com/groups/2076393319729275',
    accountId: 'a1',
    name: 'xe ghép tb-hnoi',
    enabled: true,
  });
  store.addGroup({
    url: 'https://www.facebook.com/groups/9999999999999999',
    accountId: 'a1',
    name: 'nhóm đã tắt',
    enabled: false,
  });
  store.addTemplate({ type: 'reply', text: 'Liên hệ SĐT 08.854.523 nhé!' });

  // 1 post published by tool
  store.addPost({
    id: 'tool-post',
    accountId: 'a1',
    groupId: selectedGrp.id,
    groupUrl: selectedGrp.url,
    groupName: selectedGrp.name,
    postUrl: 'https://www.facebook.com/groups/2076393319729275/posts/100001/',
    status: 'TRACKED',
  });

  const repliedPostUrls = [];
  const browserManager = { isManualLoginActive: () => false, withAccountPage: async (_id, _o, fn) => fn({}) };
  const queue = new AccountQueueManager({ store, browserManager });
  const adapter = {
    scanNotifications: async () => ({
      approvalNotifications: [],
      commentNotifications: [
        // Case 1: Own post published by tool in selected group -> REPLY
        {
          href: 'https://www.facebook.com/groups/2076393319729275/?post_id=100001&comment_id=c-tool&notif_t=group_comment&ref=notif',
          text: 'Khách 1 đã bình luận về bài viết của bạn trong xe ghép tb-hnoi',
        },
        // Case 2: Own post published MANUALLY by account in selected group -> AUTO-TRACK & REPLY
        {
          href: 'https://www.facebook.com/groups/2076393319729275/?post_id=200002&comment_id=c-manual&notif_t=group_comment&ref=notif',
          text: 'Khách 2 đã bình luận về bài viết của bạn trong xe ghép tb-hnoi',
        },
        // Case 3: Own post in a DISABLED group -> IGNORE
        {
          href: 'https://www.facebook.com/groups/9999999999999999/?post_id=300003&comment_id=c-disabled&notif_t=group_comment&ref=notif',
          text: 'Khách 3 đã bình luận về bài viết của bạn trong nhóm đã tắt',
        },
        // Case 4: Own post in an UNSELECTED group -> IGNORE
        {
          href: 'https://www.facebook.com/groups/8888888888888888/?post_id=400004&comment_id=c-unselected&notif_t=group_comment&ref=notif',
          text: 'Khách 4 đã bình luận về bài viết của bạn trong nhóm lạ',
        },
        // Case 5: SOMEONE ELSE'S post in selected group (group_comment_follow) -> IGNORE
        {
          href: 'https://www.facebook.com/groups/2076393319729275/?post_id=500005&comment_id=c-other&notif_t=group_comment_follow&ref=notif',
          text: 'Khách 5 cũng đã bình luận về bài viết của Tài Xế Khác',
        },
      ],
    }),
    extractPostComments: async (_page, url) => {
      const cid = new URL(url).searchParams.get('comment_id') || 'c-x';
      return [{ commentId: cid, authorName: 'Khách', authorUrl: `https://www.facebook.com/${cid}`, text: 'Đặt xe ạ' }];
    },
    replyToComment: async (_page, url) => {
      repliedPostUrls.push(url);
      return true;
    },
  };

  const wf = new WorkflowRunner({ store, browserManager, adapter, queue, sleep: async () => {}, rng: () => 0 });
  const res = await wf.runNotificationAndReplyScan({ includeFallback: false });

  assert.equal(res.replied, 2);
  assert.equal(repliedPostUrls.some((u) => u.includes('100001')), true);
  assert.equal(repliedPostUrls.some((u) => u.includes('200002')), true);
  assert.equal(repliedPostUrls.some((u) => u.includes('300003')), false);
  assert.equal(repliedPostUrls.some((u) => u.includes('400004')), false);
  assert.equal(repliedPostUrls.some((u) => u.includes('500005')), false);

  // Also test Real-time path on a manual own post in selected group vs someone else's post
  const rtManual = await wf.handleRealtimeCommentNotification('a1', {
    href: 'https://www.facebook.com/groups/2076393319729275/?post_id=600006&comment_id=c-rt-manual&notif_t=group_comment&ref=notif',
    text: 'Khách 6 đã bình luận về bài viết của bạn trong xe ghép tb-hnoi',
  });
  assert.equal(rtManual.replied, 1);

  const rtOther = await wf.handleRealtimeCommentNotification('a1', {
    href: 'https://www.facebook.com/groups/2076393319729275/?post_id=700007&comment_id=c-rt-other&notif_t=group_comment_follow&ref=notif',
    text: 'Khách 7 cũng đã bình luận về bài viết của Người Khác',
  });
  assert.equal(rtOther.replied, 0);
});
