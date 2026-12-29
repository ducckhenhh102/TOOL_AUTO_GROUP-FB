import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs/promises';
import { BrowserManager, CheckpointError, ProfileLockedError } from '../src/browser/browser-manager.js';
import { FacebookAdapter, assertAuthenticated } from '../src/browser/facebook-adapter.js';

function startFixtureServer() {
  const state = {
    lastPostedText: '',
    lastReplyText: '',
    lastBumpText: '',
  };

  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    res.setHeader('Content-Type', 'text/html; charset=utf-8');

    if (url.pathname === '/checkpoint/123') {
      res.end('<html><body><h1>Kiểm tra bảo mật</h1></body></html>');
      return;
    }

    if (url.pathname === '/login') {
      res.end('<html><body><form><input name="email" /><input name="pass" type="password" /></form></body></html>');
      return;
    }

    if (url.pathname === '/groups/buy-sell-group') {
      res.end(`
        <html><body>
          <h1>Chợ Tốt Hà Nội</h1>
          <button id="tab-sell" role="tab">Bán gì đó</button>
          <button id="tab-disc" role="tab" onclick="document.getElementById('disc-composer').style.display='block'">Bắt đầu thảo luận</button>
          <div id="disc-composer" style="display:none">
            <button role="button" onclick="document.getElementById('modal').style.display='block'">Bạn viết gì đi...</button>
          </div>
          <div id="modal" style="display:none" role="dialog">
            <div role="textbox" contenteditable="true" aria-label="Tạo bài viết công khai..."></div>
            <button role="button" onclick="
              const txt = document.querySelector('[role=textbox]').innerText;
              fetch('/api/submit-post', { method: 'POST', body: txt }).then(() => {
                document.getElementById('feed').innerHTML = '<article><a href=\\'/groups/buy-sell-group/posts/777888\\'>Vừa xong</a><p>' + txt + '</p></article>';
              });
            ">Đăng</button>
          </div>
          <div id="feed"></div>
        </body></html>
      `);
      return;
    }

    if (url.pathname === '/groups/disabled-tab-group') {
      res.end(`
        <html><body>
          <h1>Nhóm Đã Ở Tab Thảo Luận</h1>
          <a id="posts" role="tab" tabindex="-1" aria-hidden="true" aria-selected="true" aria-disabled="true">Thảo luận</a>
          <div role="button" onclick="document.getElementById('modal').style.display='block'">Bạn viết gì đi...</div>
          <div id="modal" style="display:none" role="dialog">
            <div role="textbox" contenteditable="true" aria-label="Tạo bài viết công khai..."></div>
            <button role="button" onclick="
              const txt = document.querySelector('[role=textbox]').innerText;
              fetch('/api/submit-post', { method: 'POST', body: txt }).then(() => {
                document.getElementById('feed').innerHTML = '<article><a href=\\'/groups/disabled-tab-group/posts/555666\\'>Vừa xong</a><p>' + txt + '</p></article>';
              });
            ">Đăng</button>
          </div>
          <div id="feed"></div>
        </body></html>
      `);
      return;
    }

    if (url.pathname === '/groups/hidden-dialog-group') {
      res.end(`
        <html><body>
          <!-- Background hidden Messenger/popup dialog with contenteditable textbox BEFORE the real composer -->
          <div role="dialog" style="display:none">
            <div role="textbox" contenteditable="true" aria-label="Tin nhắn ẩn"></div>
            <button role="button">Đăng</button>
          </div>
          <div role="main">
            <h1>Nhóm Có Dialog Ẩn Phía Trước</h1>
            <div role="button" onclick="setTimeout(() => { document.getElementById('real-modal').style.display='block'; }, 120)">Bạn viết gì đi...</div>
          </div>
          <div id="real-modal" style="display:none" role="dialog">
            <div role="textbox" contenteditable="true" aria-placeholder="Bạn viết gì đi..." data-lexical-editor="true"></div>
            <button role="button" onclick="
              const txt = document.querySelector('#real-modal [role=textbox]').innerText;
              fetch('/api/submit-post', { method: 'POST', body: txt }).then(() => {
                document.getElementById('feed').innerHTML = '<article><a href=\\'/groups/hidden-dialog-group/posts/888999\\'>Vừa xong</a><p>' + txt + '</p></article>';
              });
            ">Đăng</button>
          </div>
          <div id="feed"></div>
        </body></html>
      `);
      return;
    }

    if (url.pathname === '/groups/pending-group') {
      res.end(`
        <html><body>
          <h1>Nhóm Cần Duyệt</h1>
          <div role="button" onclick="document.getElementById('modal').style.display='block'">Bạn viết gì đi...</div>
          <div id="modal" style="display:none" role="dialog">
            <div role="textbox" contenteditable="true" aria-label="Tạo bài viết công khai..."></div>
            <button role="button" onclick="
              document.body.insertAdjacentHTML('beforeend', '<div>Bài viết của bạn đang chờ quản trị viên phê duyệt</div>');
            ">Đăng</button>
          </div>
        </body></html>
      `);
      return;
    }

    if (url.pathname === '/api/submit-post' && req.method === 'POST') {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        state.lastPostedText = body;
        res.end('ok');
      });
      return;
    }

    if (url.pathname === '/notifications') {
      res.end(`
        <html><body>
          <div role="main">
            <a href="/groups/buy-sell-group/posts/777888?comment_id=c101">Nguyễn Khách đã bình luận về bài viết của bạn trong Chợ Tốt Hà Nội</a>
            <a href="/groups/pending-group/posts/999000">Quản trị viên đã phê duyệt bài viết của bạn trong Nhóm Cần Duyệt</a>
          </div>
        </body></html>
      `);
      return;
    }

    if (url.pathname === '/groups/buy-sell-group/posts/777888') {
      res.end(`
        <html><body>
          <div role="main">
            <div data-testid="comment-box-main">
              <div role="textbox" contenteditable="true" aria-label="Viết bình luận..."></div>
              <button onclick="fetch('/api/bump', { method: 'POST', body: this.previousElementSibling.innerText })">Gửi</button>
            </div>
            <div role="article" data-comment-id="c101">
              <a href="https://www.facebook.com/khach.hang.1?__tn__=R">Nguyễn Khách</a>
              <a href="/groups/buy-sell-group/posts/777888?comment_id=c101">1 phút</a>
              <span data-comment-text>Giá bao nhiêu vậy shop?</span>
              <button onclick="document.getElementById('reply-c101').style.display='block'">Phản hồi</button>
              <div id="reply-c101" style="display:none">
                <div role="textbox" contenteditable="true" aria-label="Phản hồi Nguyễn Khách"></div>
                <button onclick="fetch('/api/reply', { method: 'POST', body: this.previousElementSibling.innerText })">Gửi</button>
              </div>
            </div>
          </div>
        </body></html>
      `);
      return;
    }

    if (url.pathname === '/api/reply' && req.method === 'POST') {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        state.lastReplyText = body;
        res.end('ok');
      });
      return;
    }

    if (url.pathname === '/api/bump' && req.method === 'POST') {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        state.lastBumpText = body;
        res.end('ok');
      });
      return;
    }

    res.end('<html><body>OK</body></html>');
  });

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({ server, baseUrl: `http://127.0.0.1:${addr.port}`, state });
    });
  });
}

test('BrowserManager enforces manual login lock and prevents profile collision', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'fb-bm-'));
  const bm = new BrowserManager({
    profilesDir: dir,
    launchPersistentContext: async () => ({
      pages: () => [],
      newPage: async () => ({}),
      on: () => {},
      close: async () => {},
    }),
  });

  await bm.openManualLogin('acc1');
  assert.equal(bm.isManualLoginActive('acc1'), true);
  await assert.rejects(
    () => bm.withAccountPage('acc1', { headless: true }, async () => {}),
    (err) => err instanceof ProfileLockedError
  );
  await bm.closeManualLogin('acc1');
  assert.equal(bm.isManualLoginActive('acc1'), false);
});

test('FacebookAdapter handles checkpoint, Buy & Sell switch, pending approval, notifications, reply, and bump', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'fb-adapter-'));
  const { server, baseUrl, state } = await startFixtureServer();
  const bm = new BrowserManager({ profilesDir: dir });
  const adapter = new FacebookAdapter(bm);

  try {
    await bm.withAccountPage('acc1', { headless: true }, async (page) => {
      const isWebdriver = await page.evaluate(() => navigator.webdriver);
      assert.equal(isWebdriver, false);

      await page.goto(`${baseUrl}/checkpoint/123`);
      await assert.rejects(() => assertAuthenticated(page), (err) => err instanceof CheckpointError);

      await page.goto(`${baseUrl}/login`);
      await assert.rejects(() => assertAuthenticated(page), (err) => err instanceof CheckpointError);

      const postRes = await adapter.postDiscussionToGroup(page, `${baseUrl}/groups/buy-sell-group`, 'Bán hàng giá tốt 0909123456');
      assert.equal(postRes.status, 'TRACKED');
      assert.ok(postRes.postUrl.includes('/groups/buy-sell-group/posts/777888'));
      assert.equal(state.lastPostedText, 'Bán hàng giá tốt 0909123456');

      const disabledTabRes = await adapter.postDiscussionToGroup(page, `${baseUrl}/groups/disabled-tab-group`, 'Đăng bài không bị kẹt tab Thảo luận');
      assert.equal(disabledTabRes.status, 'TRACKED');
      assert.ok(disabledTabRes.postUrl.includes('/groups/disabled-tab-group/posts/555666'));
      assert.equal(state.lastPostedText, 'Đăng bài không bị kẹt tab Thảo luận');

      const hiddenDlgRes = await adapter.postDiscussionToGroup(page, `${baseUrl}/groups/hidden-dialog-group`, 'Đăng bài khi có dialog ẩn trước đó');
      assert.equal(hiddenDlgRes.status, 'TRACKED');
      assert.ok(hiddenDlgRes.postUrl.includes('/groups/hidden-dialog-group/posts/888999'));
      assert.equal(state.lastPostedText, 'Đăng bài khi có dialog ẩn trước đó');

      const pendingRes = await adapter.postDiscussionToGroup(page, `${baseUrl}/groups/pending-group`, 'Bài chờ duyệt');
      assert.equal(pendingRes.status, 'PENDING_APPROVAL');

      await page.goto(`${baseUrl}/notifications`);
      const notifs = await adapter.scanNotifications(page, baseUrl);
      assert.equal(notifs.commentNotifications.length, 1);
      assert.equal(notifs.approvalNotifications.length, 1);
      assert.ok(notifs.approvalNotifications[0].href.includes('/groups/pending-group/posts/999000'));

      const comments = await adapter.extractPostComments(page, `${baseUrl}/groups/buy-sell-group/posts/777888`);
      assert.equal(comments.length, 1);
      assert.equal(comments[0].authorName, 'Nguyễn Khách');
      assert.equal(comments[0].commentId, 'c101');

      const replied = await adapter.replyToComment(
        page,
        `${baseUrl}/groups/buy-sell-group/posts/777888`,
        comments[0],
        'Anh liên hệ 0909123456 nhé'
      );
      assert.equal(replied, true);
      assert.equal(state.lastReplyText, 'Anh liên hệ 0909123456 nhé');

      const bumped = await adapter.bumpPost(page, `${baseUrl}/groups/buy-sell-group/posts/777888`, 'Up bài ạ');
      assert.equal(bumped, true);
      assert.equal(state.lastBumpText, 'Up bài ạ');
    });
  } finally {
    await bm.closeAll();
    server.close();
  }
});

test('FacebookAdapter.postDiscussionToGroup captures clean post URLs from GraphQL numeric-ID mismatch, story_create post_id, and DOM multi_permalinks', async () => {
  const server = http.createServer((req, res) => {
    if (req.url === '/api/graphql?case=numeric-id') {
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.end(
        `for (;;);\n${JSON.stringify({
          data: {
            story_create: {
              story: {
                permalink_url: 'https://www.facebook.com/groups/9988776655/permalink/444555666/?__cft__[0]=abc&__tn__=xyz',
              },
            },
          },
        })}`
      );
      return;
    }

    if (req.url === '/api/graphql?case=post-id-only') {
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.end(
        `for (;;);\n${JSON.stringify({
          data: {
            story_create: {
              story: {
                post_id: '333222111',
              },
            },
          },
        })}`
      );
      return;
    }

    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    if (req.url.startsWith('/groups/chototthaibinh')) {
      res.end(`
        <html><head>
          <meta property="al:ios:url" content="fb://group/9988776655" />
        </head><body>
          <div role="button" id="open">Bạn viết gì đi...</div>
          <div id="dlg" role="dialog" style="display:none;">
            <div role="textbox" contenteditable="true" id="tb"></div>
            <button id="pub">Đăng</button>
          </div>
          <script>
            document.getElementById('open').onclick = () => document.getElementById('dlg').style.display = 'block';
            document.getElementById('pub').onclick = async () => {
              await fetch('/api/graphql?case=numeric-id', { method: 'POST', body: '{}' });
              document.getElementById('dlg').style.display = 'none';
            };
          </script>
        </body></html>
      `);
      return;
    }

    if (req.url.startsWith('/groups/xeghephanoi')) {
      res.end(`
        <html><body>
          <div role="button" id="open">Bạn viết gì đi...</div>
          <div id="dlg" role="dialog" style="display:none;">
            <div role="textbox" contenteditable="true" id="tb"></div>
            <button id="pub">Đăng</button>
          </div>
          <script>
            document.getElementById('open').onclick = () => document.getElementById('dlg').style.display = 'block';
            document.getElementById('pub').onclick = async () => {
              await fetch('/api/graphql?case=post-id-only', { method: 'POST', body: '{}' });
              document.getElementById('dlg').style.display = 'none';
            };
          </script>
        </body></html>
      `);
      return;
    }

    if (req.url.startsWith('/groups/dommulti')) {
      res.end(`
        <html><body>
          <div role="article">
            <a href="/groups/dommulti/posts/111000/">Bài ghim cũ của người khác</a>
          </div>
          <div role="button" id="open">Bạn viết gì đi...</div>
          <div id="dlg" role="dialog" style="display:none;">
            <div role="textbox" contenteditable="true" id="tb"></div>
            <button id="pub">Đăng</button>
          </div>
          <div id="feed"></div>
          <script>
            document.getElementById('open').onclick = () => document.getElementById('dlg').style.display = 'block';
            document.getElementById('pub').onclick = () => {
              const txt = document.getElementById('tb').innerText;
              document.getElementById('dlg').style.display = 'none';
              const art = document.createElement('div');
              art.setAttribute('role', 'article');
              art.innerHTML = '<a href="/groups/dommulti/?multi_permalinks=777666555&__cft__[0]=zzz">Vừa xong</a><p>' + txt + '</p>';
              document.getElementById('feed').appendChild(art);
            };
          </script>
        </body></html>
      `);
      return;
    }

    res.end('<html><body>OK</body></html>');
  });

  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'fb-post-url-'));
  const bm = new BrowserManager({ profilesDir: dir });
  const adapter = new FacebookAdapter(bm);

  try {
    await bm.withAccountPage('acc1', { headless: true }, async (page) => {
      // 1. Vanity slug page whose GraphQL returns numeric group ID permalink with tracking params
      const r1 = await adapter.postDiscussionToGroup(page, `${baseUrl}/groups/chototthaibinh`, 'Bài viết Thái Bình');
      assert.equal(r1.status, 'TRACKED');
      assert.equal(r1.postUrl, 'https://www.facebook.com/groups/9988776655/posts/444555666');

      // 2. GraphQL story_create returns only post_id (no permalink_url)
      const r2 = await adapter.postDiscussionToGroup(page, `${baseUrl}/groups/xeghephanoi`, 'Bài viết Xe Ghép');
      assert.equal(r2.status, 'TRACKED');
      assert.equal(r2.postUrl, `${baseUrl}/groups/xeghephanoi/posts/333222111`);

      // 3. DOM fallback with multi_permalinks query parameter (skipping pre-existing pinned post 111000)
      const r3 = await adapter.postDiscussionToGroup(page, `${baseUrl}/groups/dommulti`, 'Bài đăng mới DOM multi_permalinks');
      assert.equal(r3.status, 'TRACKED');
      assert.equal(r3.postUrl, `${baseUrl}/groups/dommulti/posts/777666555`);
    });
  } finally {
    await bm.closeAll();
    server.close();
  }
});
