import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { isOwnPostCommentNotification, isPostAuthoredByAccount } from '../src/core/rules.js';
import { Store } from '../src/storage/store.js';
import { AccountQueueManager } from '../src/engine/account-queue.js';
import { WorkflowRunner } from '../src/engine/workflows.js';
import { BrowserManager } from '../src/browser/browser-manager.js';
import { FacebookAdapter } from '../src/browser/facebook-adapter.js';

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

test('Strict on-page authorship check blocks bumping and replying on other people posts and prevents capturing pinned stranger post URL', async () => {
  assert.equal(
    isPostAuthoredByAccount(
      { authorName: 'Nguyễn Đức', authorUrl: 'https://www.facebook.com/groups/g1/user/1000555666/' },
      { fbProfileName: 'Nguyễn Đức', fbProfileUrl: 'https://www.facebook.com/profile.php?id=1000555666' }
    ),
    'match'
  );
  assert.equal(
    isPostAuthoredByAccount(
      { authorName: 'Người Lạ', authorUrl: 'https://www.facebook.com/nguoi.la' },
      { fbProfileName: 'Nguyễn Đức', fbProfileUrl: 'https://www.facebook.com/profile.php?id=1000555666' }
    ),
    'mismatch'
  );

  let strangerBumped = false;
  let ownBumped = false;
  let strangerReplied = false;
  let ownReplied = false;

  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    res.setHeader('Content-Type', 'text/html; charset=utf-8');

    // Group with a pre-existing pinned post by a stranger; submitting post does NOT render a new link immediately
    if (url.pathname === '/groups/pinned-group') {
      res.end(`
        <html><body>
          <div role="main">
            <div role="button" onclick="document.getElementById('modal').style.display='block'">Bạn viết gì đi...</div>
            <div role="article">
              <h3><a href="https://www.facebook.com/admin.pinned">Admin Nhóm</a></h3>
              <a href="/groups/pinned-group/posts/111000/">Bài ghim của admin</a>
              <div>Nội quy nhóm</div>
            </div>
          </div>
          <div id="modal" style="display:none" role="dialog">
            <div role="textbox" contenteditable="true" aria-label="Tạo bài viết công khai..."></div>
            <button role="button" onclick="document.getElementById('modal').style.display='none'">Đăng</button>
          </div>
        </body></html>
      `);
      return;
    }

    // Stranger's post page
    if (url.pathname === '/groups/pinned-group/posts/111000') {
      res.end(`
        <html><body>
          <div role="main">
            <div role="article">
              <h3><a href="https://www.facebook.com/nguoi.la">Người Lạ</a></h3>
              <div dir="auto">Bài viết của người khác</div>
              <div data-testid="comment-box-main">
                <div role="textbox" contenteditable="true" aria-label="Viết bình luận..." onkeydown="
                  if (event.key === 'Enter') { event.preventDefault(); fetch('/api/stranger-bump', { method: 'POST' }); }
                "></div>
              </div>
              <div role="article" aria-label="Bình luận của Khách Lạ">
                <a href="https://www.facebook.com/khach.la">Khách Lạ</a>
                <div dir="auto">Giá sao ạ?</div>
                <a href="/groups/pinned-group/posts/111000?comment_id=c-stranger">1 phút</a>
                <div role="button" onclick="document.getElementById('r-s').style.display='block'">Phản hồi</div>
                <div id="r-s" style="display:none">
                  <div role="textbox" contenteditable="true" aria-label="Phản hồi Khách Lạ" onkeydown="
                    if (event.key === 'Enter') { event.preventDefault(); fetch('/api/stranger-reply', { method: 'POST' }); }
                  "></div>
                </div>
              </div>
            </div>
          </div>
        </body></html>
      `);
      return;
    }

    // Own post page
    if (url.pathname === '/groups/pinned-group/posts/222000') {
      res.end(`
        <html><body>
          <div role="main">
            <div role="article">
              <h3><a href="https://www.facebook.com/groups/pinned-group/user/1000555666/">Nguyễn Đức</a></h3>
              <div dir="auto">Bài viết chính chủ của mình</div>
              <div data-testid="comment-box-main">
                <div role="textbox" contenteditable="true" aria-label="Viết bình luận..." onkeydown="
                  if (event.key === 'Enter') { event.preventDefault(); fetch('/api/own-bump', { method: 'POST' }); }
                "></div>
              </div>
              <div role="article" aria-label="Bình luận của Khách Thật">
                <a href="https://www.facebook.com/khach.that">Khách Thật</a>
                <div dir="auto">Đặt xe nhé shop</div>
                <a href="/groups/pinned-group/posts/222000?comment_id=c-own">1 phút</a>
                <div role="button" onclick="document.getElementById('r-o').style.display='block'">Phản hồi</div>
                <div id="r-o" style="display:none">
                  <div role="textbox" contenteditable="true" aria-label="Phản hồi Khách Thật" onkeydown="
                    if (event.key === 'Enter') { event.preventDefault(); fetch('/api/own-reply', { method: 'POST' }); }
                  "></div>
                </div>
              </div>
            </div>
          </div>
        </body></html>
      `);
      return;
    }

    if (url.pathname === '/api/stranger-bump') { strangerBumped = true; res.end('ok'); return; }
    if (url.pathname === '/api/own-bump') { ownBumped = true; res.end('ok'); return; }
    if (url.pathname === '/api/stranger-reply') { strangerReplied = true; res.end('ok'); return; }
    if (url.pathname === '/api/own-reply') { ownReplied = true; res.end('ok'); return; }
    res.end('<html><body>OK</body></html>');
  });

  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'fb-strict-owner-'));
  const store = new Store(dir);
  await store.init();
  store.updateSettings({ headless: true });

  const acc = store.upsertAccount({
    id: 'a1',
    name: 'Nick Chính',
    status: 'READY',
    fbProfileName: 'Nguyễn Đức',
    fbProfileUrl: 'https://www.facebook.com/profile.php?id=1000555666',
  });
  const grp = store.addGroup({ accountId: acc.id, url: 'https://www.facebook.com/groups/pinned-group', name: 'Nhóm Ghim' });
  store.addTemplate({ type: 'reply', text: 'Gọi 0909123456 ạ' });
  store.addTemplate({ type: 'bump', text: 'Up bài ạ' });

  const bm = new BrowserManager({ profilesDir: store.profilesDir, store });
  const adapter = new FacebookAdapter(bm);
  const queue = new AccountQueueManager({ store, browserManager: bm });
  const wf = new WorkflowRunner({
    store,
    browserManager: bm,
    adapter,
    queue,
    sleep: async () => {},
    rng: () => 0,
    now: () => new Date(2026, 11, 26, 12, 0, 0).getTime(),
  });

  try {
    // 1. Posting into group with pinned stranger post must NOT capture the stranger's pinned URL
    await bm.withAccountPage(acc.id, { headless: true }, async (page) => {
      const postRes = await adapter.postDiscussionToGroup(page, `${baseUrl}/groups/pinned-group`, 'Bài mới của mình', {
        authorName: acc.fbProfileName,
        authorUrl: acc.fbProfileUrl,
      });
      assert.equal(postRes.postUrl, '', 'Must NOT capture pre-existing pinned stranger post URL');
    });

    // 2. Polluted stranger post in store must be BLOCKED & auto-stopped during runAutoBump
    const pollutedPost = store.addPost({
      accountId: acc.id,
      groupId: grp.id,
      groupUrl: grp.url,
      groupName: grp.name,
      postUrl: `${baseUrl}/groups/pinned-group/posts/111000`,
      status: 'TRACKED',
      createdAt: new Date(2026, 11, 26, 4, 0, 0).getTime(),
    });
    const bumpRes1 = await wf.runAutoBump({ manual: true });
    assert.equal(bumpRes1.bumped, 0);
    assert.equal(strangerBumped, false, 'Must NEVER bump stranger post');
    const pollutedAfter = store.listPosts().find((p) => p.id === pollutedPost.id);
    assert.equal(pollutedAfter.status, 'STOPPED');
    assert.equal(pollutedAfter.bumpEnabled, false);

    // 3. Real-time notification pointing to stranger post (even with notif_t=group_comment) must NOT reply & NOT add post
    const rtStranger = await wf.handleRealtimeCommentNotification(acc.id, {
      href: `${baseUrl}/groups/pinned-group/posts/111000?comment_id=c-stranger&notif_t=group_comment`,
      text: '',
    });
    assert.equal(rtStranger.replied, 0);
    assert.equal(strangerReplied, false, 'Must NEVER reply on stranger post');

    // 4. Genuine own post IS bumped & customer comment IS replied to
    store.addPost({
      accountId: acc.id,
      groupId: grp.id,
      groupUrl: grp.url,
      groupName: grp.name,
      postUrl: `${baseUrl}/groups/pinned-group/posts/222000`,
      status: 'TRACKED',
      createdAt: new Date(2026, 11, 26, 4, 0, 0).getTime(),
    });
    const bumpRes2 = await wf.runAutoBump({ manual: true });
    assert.equal(bumpRes2.bumped, 1);
    assert.equal(ownBumped, true, 'Own post should be bumped');

    const rtOwn = await wf.handleRealtimeCommentNotification(acc.id, {
      href: `${baseUrl}/groups/pinned-group/posts/222000?comment_id=c-own&notif_t=group_comment`,
      text: 'Khách Thật đã bình luận về bài viết của bạn trong Nhóm Ghim',
    });
    assert.equal(rtOwn.replied, 1);
    assert.equal(ownReplied, true, 'Customer comment on own post should be replied to');
  } finally {
    await bm.closeAll();
    server.close();
  }
});
