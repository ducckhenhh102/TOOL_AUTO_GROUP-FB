import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { BrowserManager } from '../src/browser/browser-manager.js';
import { FacebookAdapter } from '../src/browser/facebook-adapter.js';
import { Store } from '../src/storage/store.js';
import { AccountQueueManager } from '../src/engine/account-queue.js';
import { WorkflowRunner } from '../src/engine/workflows.js';

function startRealStyleFbServer() {
  const state = { repliedText: '', bumpedText: '' };
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    res.setHeader('Content-Type', 'text/html; charset=utf-8');

    if (url.pathname === '/home') {
      res.end(`
        <html><body>
          <nav>
            <a href="https://www.facebook.com/friends">Bạn bè</a>
            <a href="https://www.facebook.com/groups/feed/">Nhóm</a>
            <a href="https://www.facebook.com/watch/">Video</a>
            <a href="https://www.facebook.com/profile.php?id=1000555666">Nguyễn Đức</a>
          </nav>
        </body></html>
      `);
      return;
    }

    if (url.pathname === '/groups/2076393319729275/posts/2076412849727322/') {
      res.end(`
        <html><body>
          <div role="main">
            <!-- Outer post article wrapping comments, just like real Facebook -->
            <div role="article">
              <div><a href="https://www.facebook.com/profile.php?id=1000555666">Nguyễn Đức</a></div>
              <div dir="auto">chuyên xe ghép hnoi-tbinh</div>
              <div role="textbox" contenteditable="true" aria-label="Bình luận dưới tên Pipi" onkeydown="
                if (event.key === 'Enter') {
                  event.preventDefault();
                  fetch('/api/bump-ok', { method: 'POST', body: this.innerText });
                }
              "></div>
              <div class="comments-wrap">
                <div class="comment-row">
                  <div role="article" aria-label="Bình luận của Trần Khách cách đây 2 phút">
                    <a href="https://www.facebook.com/groups/2076393319729275/user/1000777888/">Trần Khách</a>
                    <div dir="auto">Mai 7h sáng còn xe không shop?</div>
                    <a href="/groups/2076393319729275/posts/2076412849727322/?comment_id=99887766">2 phút</a>
                    <div role="button" onclick="
                      const box = document.getElementById('sibling-reply-box');
                      box.style.display = 'block';
                      box.querySelector('[role=textbox]').focus();
                    ">Phản hồi</div>
                  </div>
                  <!-- Reply box rendered as a SIBLING of the comment article, just like real Facebook -->
                  <div id="sibling-reply-box" style="display:none">
                    <div role="textbox" contenteditable="true" aria-label="Phản hồi Trần Khách" onkeydown="
                      if (event.key === 'Enter') {
                        event.preventDefault();
                        fetch('/api/reply-ok', { method: 'POST', body: this.innerText });
                      }
                    "></div>
                  </div>
                </div>
                <div role="article" aria-label="Phản hồi của Nguyễn Đức cách đây 1 phút">
                  <a href="https://www.facebook.com/profile.php?id=1000555666">Nguyễn Đức</a>
                  <div dir="auto">Cảm ơn bạn</div>
                </div>
              </div>
            </div>
          </div>
        </body></html>
      `);
      return;
    }

    if (url.pathname === '/api/reply-ok' && req.method === 'POST') {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        state.repliedText = body;
        res.end('ok');
      });
      return;
    }

    if (url.pathname === '/api/bump-ok' && req.method === 'POST') {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        state.bumpedText = body;
        res.end('ok');
      });
      return;
    }

    res.end('<html><body>OK</body></html>');
  });

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve({ server, baseUrl: `http://127.0.0.1:${server.address().port}`, state });
    });
  });
}

test('extractPostComments, replyToComment, and detectProfileIdentity work on nested real-Facebook DOM', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'fb-real-dom-'));
  const { server, baseUrl, state } = await startRealStyleFbServer();
  const bm = new BrowserManager({ profilesDir: dir });
  const adapter = new FacebookAdapter(bm);

  try {
    await bm.withAccountPage('acc1', { headless: true }, async (page) => {
      await page.goto(`${baseUrl}/home`);
      const id = await adapter.detectProfileIdentity(page);
      assert.equal(id.fbProfileName, 'Nguyễn Đức');
      assert.equal(id.fbProfileUrl, 'https://www.facebook.com/profile.php?id=1000555666');

      const postUrl = `${baseUrl}/groups/2076393319729275/posts/2076412849727322/`;
      const comments = await adapter.extractPostComments(page, postUrl);
      assert.equal(comments.length, 1);
      assert.equal(comments[0].commentId, '99887766');
      assert.equal(comments[0].authorName, 'Trần Khách');
      assert.equal(comments[0].text, 'Mai 7h sáng còn xe không shop?');

      const ok = await adapter.replyToComment(page, postUrl, comments[0], 'Liên hệ 08.854.523 nhé!');
      assert.equal(ok, true);
      assert.equal(state.repliedText, 'Liên hệ 08.854.523 nhé!');

      const bumped = await adapter.bumpPost(page, postUrl, 'Up bài xe ghép ạ');
      assert.equal(bumped, true);
      assert.equal(state.bumpedText, 'Up bài xe ghép ạ');
    });
  } finally {
    await bm.closeAll();
    server.close();
  }
});

test('Notification with ?post_id=...&comment_id=...&notif_t=group_comment matches tracked own post and replies to customer', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'fb-notif-pid-'));
  const store = new Store(dir);
  await store.init();
  store.upsertAccount({ id: 'a1', name: 'Nick 1', status: 'READY' });
  const grp = store.addGroup({ url: 'https://www.facebook.com/groups/2117016389002565', accountId: 'a1', name: 'xe ghép tb-hp' });
  store.addPost({
    accountId: 'a1',
    groupId: grp.id,
    groupUrl: grp.url,
    groupName: grp.name,
    postUrl: 'https://www.facebook.com/groups/2117016389002565/posts/2117033389000865/',
    status: 'TRACKED',
  });
  store.addTemplate({ type: 'reply', text: 'Liên hệ SĐT 08.854.523 nhé!' });

  const replied = [];
  const browserManager = { isManualLoginActive: () => false, withAccountPage: async (_id, _o, fn) => fn({}) };
  const queue = new AccountQueueManager({ store, browserManager });
  const adapter = {
    scanNotifications: async () => ({
      approvalNotifications: [],
      commentNotifications: [
        {
          href: 'https://www.facebook.com/groups/2117016389002565/?post_id=2117033389000865&comment_id=2117044342333103&notif_t=group_comment&ref=notif',
          text: 'Chưa đọc Quang Đức đã bình luận về bài viết của bạn trong xe ghép tb-hp. 6 phút',
        },
      ],
    }),
    extractPostComments: async () => [
      { commentId: '2117044342333103', authorName: 'Quang Đức', authorUrl: 'https://www.facebook.com/quangduc', text: 'Chào bạn mình muốn đặt xe' },
    ],
    replyToComment: async (_p, _u, target, text) => {
      replied.push({ commentId: target.commentId, text });
      return true;
    },
  };

  const wf = new WorkflowRunner({ store, browserManager, adapter, queue, sleep: async () => {}, rng: () => 0 });
  const res = await wf.runNotificationAndReplyScan({ includeFallback: false });
  assert.equal(res.replied, 1);
  assert.deepEqual(replied, [{ commentId: '2117044342333103', text: 'Liên hệ SĐT 08.854.523 nhé!' }]);
  assert.equal(store.listPosts().length, 1);
});

test('Manual comment scan re-scans recently scanned tracked posts immediately', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'fb-manual-scan-'));
  const store = new Store(dir);
  await store.init();
  store.upsertAccount({ id: 'a1', name: 'Nick 1', status: 'READY' });
  store.addTemplate({ type: 'reply', text: 'Liên hệ SĐT' });
  const now = Date.now();
  store.addPost({
    accountId: 'a1',
    groupId: 'g1',
    postUrl: 'https://www.facebook.com/groups/g1/posts/123',
    status: 'TRACKED',
    createdAt: now - 60_000,
    lastScannedAt: now - 10_000, // scanned 10s ago
  });

  let scannedCount = 0;
  const browserManager = { isManualLoginActive: () => false, withAccountPage: async (_id, _o, fn) => fn({}) };
  const queue = new AccountQueueManager({ store, browserManager });
  const adapter = {
    scanNotifications: async () => ({ commentNotifications: [], approvalNotifications: [] }),
    extractPostComments: async () => {
      scannedCount += 1;
      return [];
    },
  };

  const wf = new WorkflowRunner({ store, browserManager, adapter, queue, sleep: async () => {}, now: () => now });
  await wf.runNotificationAndReplyScan({ manual: true, includeFallback: true });
  assert.equal(scannedCount, 1);
});
