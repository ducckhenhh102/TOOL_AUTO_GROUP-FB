import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../src/storage/store.js';
import { BrowserManager } from '../src/browser/browser-manager.js';
import { FacebookAdapter } from '../src/browser/facebook-adapter.js';
import { AccountQueueManager } from '../src/engine/account-queue.js';
import { WorkflowRunner } from '../src/engine/workflows.js';
import { createHttpServer } from '../src/server/http-server.js';

// 1x1 transparent PNG base64
const TINY_PNG_DATA_URL =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=';

function startMediaFixtureServer() {
  const state = {
    postText: '',
    postFiles: [],
    replyText: '',
    replyFiles: [],
    bumpText: '',
    bumpFiles: [],
  };

  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    res.setHeader('Content-Type', 'text/html; charset=utf-8');

    if (url.pathname === '/groups/img-group') {
      res.end(`
        <html><body>
          <div role="button" onclick="document.getElementById('modal').style.display='block'">Bạn viết gì đi...</div>
          <div id="modal" style="display:none" role="dialog">
            <div role="textbox" contenteditable="true" aria-label="Tạo bài viết công khai..."></div>
            <input id="post-file" type="file" accept="image/*" multiple onchange="
              window.__postFiles = Array.from(this.files).map(f => f.name);
              document.getElementById('post-preview').innerHTML = '<img src=\\'blob:fake-preview\\' aria-label=\\'Remove\\' />';
            " />
            <div id="post-preview"></div>
            <button role="button" onclick="
              const txt = document.querySelector('[role=textbox]').innerText;
              fetch('/api/post', {
                method: 'POST',
                body: JSON.stringify({ text: txt, files: window.__postFiles || [] })
              }).then(() => {
                document.getElementById('feed').innerHTML = '<a href=\\'/groups/img-group/posts/555111\\'>Vừa xong</a>';
              });
            ">Đăng</button>
          </div>
          <div id="feed"></div>
        </body></html>
      `);
      return;
    }

    if (url.pathname === '/groups/img-group/posts/555111') {
      res.end(`
        <html><body>
          <div role="main">
            <form data-testid="comment-box-main">
              <div role="textbox" contenteditable="true" aria-label="Bình luận dưới tên Pipi" onkeydown="
                if (event.key === 'Enter') {
                  event.preventDefault();
                  fetch('/api/bump', {
                    method: 'POST',
                    body: JSON.stringify({ text: this.innerText, files: window.__bumpFiles || [] })
                  });
                }
              "></div>
              <input type="file" accept="image/*" onchange="
                window.__bumpFiles = Array.from(this.files).map(f => f.name);
                document.getElementById('bump-preview').innerHTML = '<img src=\\'blob:bump\\' />';
              " />
              <div id="bump-preview"></div>
            </form>

            <div class="comment-wrap">
              <div role="article" aria-label="Bình luận dưới tên Khách Ảnh vào 1 phút trước">
                <a href="https://www.facebook.com/khachanh">Khách Ảnh</a>
                <div dir="auto">Cho xem ảnh xe với shop</div>
                <a href="/groups/img-group/posts/555111/?comment_id=c777">1 phút</a>
                <div role="button" onclick="
                  const f = document.getElementById('reply-form');
                  f.style.display = 'block';
                  f.querySelector('[role=textbox]').focus();
                ">Trả lời</div>
              </div>
              <form id="reply-form" style="display:none">
                <div role="textbox" contenteditable="true" aria-label="Trả lời Khách Ảnh" onkeydown="
                  if (event.key === 'Enter') {
                    event.preventDefault();
                    fetch('/api/reply', {
                      method: 'POST',
                      body: JSON.stringify({ text: this.innerText, files: window.__replyFiles || [] })
                    });
                  }
                "></div>
                <input type="file" accept="image/*" onchange="
                  window.__replyFiles = Array.from(this.files).map(f => f.name);
                  document.getElementById('reply-preview').innerHTML = '<img src=\\'blob:reply\\' />';
                " />
                <div id="reply-preview"></div>
              </form>
            </div>
          </div>
        </body></html>
      `);
      return;
    }

    if (['/api/post', '/api/reply', '/api/bump'].includes(url.pathname) && req.method === 'POST') {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        const parsed = JSON.parse(body || '{}');
        if (url.pathname === '/api/post') {
          state.postText = parsed.text;
          state.postFiles = parsed.files;
        } else if (url.pathname === '/api/reply') {
          state.replyText = parsed.text;
          state.replyFiles = parsed.files;
        } else {
          state.bumpText = parsed.text;
          state.bumpFiles = parsed.files;
        }
        res.end('ok');
      });
      return;
    }

    res.end('ok');
  });

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve({ server, baseUrl: `http://127.0.0.1:${server.address().port}`, state });
    });
  });
}

test('HTTP media upload saves image to data/media, serves it back, blocks traversal, and attaches to template', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'fb-media-api-'));
  const store = new Store(dir);
  await store.init();
  const bm = { isManualLoginActive: () => false };
  const queue = new AccountQueueManager({ store, browserManager: bm });
  const server = createHttpServer({ store, browserManager: bm, adapter: {}, queue, workflows: {}, publicDir: dir });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;

  try {
    const upRes = await fetch(`${base}/api/media/upload`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ filename: 'xe.png', dataUrl: TINY_PNG_DATA_URL }),
    });
    assert.equal(upRes.status, 201);
    const up = await upRes.json();
    assert.ok(up.filename.endsWith('.png'));

    const getRes = await fetch(`${base}${up.url}`);
    assert.equal(getRes.status, 200);
    assert.equal(getRes.headers.get('content-type'), 'image/png');

    const badRes = await fetch(`${base}/api/media/..%2Fdb.json`);
    assert.equal(badRes.status, 400);

    // Image-only template is valid!
    const tplRes = await fetch(`${base}/api/templates`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: 'reply', text: '', images: [up.filename] }),
    });
    assert.equal(tplRes.status, 201);
    const tpl = await tplRes.json();
    assert.deepEqual(tpl.images, [up.filename]);
  } finally {
    server.close();
  }
});

test('FacebookAdapter attaches images when posting, replying to comments, and bumping posts', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'fb-media-adapter-'));
  const img1 = path.join(dir, 'xe1.png');
  const img2 = path.join(dir, 'xe2.png');
  const pngBuf = Buffer.from(TINY_PNG_DATA_URL.split(',')[1], 'base64');
  await fs.writeFile(img1, pngBuf);
  await fs.writeFile(img2, pngBuf);

  const { server, baseUrl, state } = await startMediaFixtureServer();
  const bm = new BrowserManager({ profilesDir: dir });
  const adapter = new FacebookAdapter(bm);

  try {
    await bm.withAccountPage('acc1', { headless: true }, async (page) => {
      const postRes = await adapter.postDiscussionToGroup(page, `${baseUrl}/groups/img-group`, 'Xe ghép có ảnh', {
        imagePaths: [img1, img2],
      });
      assert.equal(postRes.status, 'TRACKED');
      assert.equal(state.postText, 'Xe ghép có ảnh');
      assert.deepEqual(state.postFiles, ['xe1.png', 'xe2.png']);

      const postUrl = `${baseUrl}/groups/img-group/posts/555111`;
      const comments = await adapter.extractPostComments(page, postUrl, { fast: true });
      assert.equal(comments.length, 1);

      const replied = await adapter.replyToComment(page, postUrl, comments[0], 'Gửi bạn ảnh xe nhé', {
        alreadyOnPage: true,
        imagePaths: [img1],
      });
      assert.equal(replied, true);
      assert.equal(state.replyText, 'Gửi bạn ảnh xe nhé');
      assert.deepEqual(state.replyFiles, ['xe1.png']);

      const bumped = await adapter.bumpPost(page, postUrl, 'Up bài có ảnh', { imagePaths: [img2] });
      assert.equal(bumped, true);
      assert.equal(state.bumpText, 'Up bài có ảnh');
      assert.deepEqual(state.bumpFiles, ['xe2.png']);
    });
  } finally {
    await bm.closeAll();
    server.close();
  }
});

test('WorkflowRunner resolves template images from store.mediaDir for posts (all images) and replies/bumps (1 image)', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'fb-media-wf-'));
  const store = new Store(dir);
  await store.init();
  const pngBuf = Buffer.from(TINY_PNG_DATA_URL.split(',')[1], 'base64');
  await fs.writeFile(path.join(store.mediaDir, 'p1.png'), pngBuf);
  await fs.writeFile(path.join(store.mediaDir, 'p2.png'), pngBuf);

  store.upsertAccount({ id: 'a1', name: 'Nick 1', status: 'READY' });
  const grp = store.addGroup({ url: 'https://www.facebook.com/groups/g1', accountId: 'a1', name: 'G1' });
  store.addTemplate({ type: 'post', text: 'Bài có 2 ảnh', images: ['p1.png', 'p2.png'] });
  store.addTemplate({ type: 'reply', text: 'Trả lời có ảnh', images: ['p1.png', 'p2.png'] });
  store.addTemplate({ type: 'bump', text: 'Đẩy bài có ảnh', images: ['p1.png'] });

  const calls = { post: null, reply: null, bump: null };
  const bm = { isManualLoginActive: () => false, withAccountPage: async (_id, _o, fn) => fn({}) };
  const queue = new AccountQueueManager({ store, browserManager: bm });
  const adapter = {
    postDiscussionToGroup: async (_p, _u, _t, opts) => {
      calls.post = opts?.imagePaths || [];
      return { status: 'TRACKED', postUrl: 'https://www.facebook.com/groups/g1/posts/999/' };
    },
    extractPostComments: async () => [{ commentId: 'c1', authorName: 'Khách', authorUrl: 'https://www.facebook.com/k1', text: 'Xin ảnh' }],
    replyToComment: async (_p, _u, _c, _t, opts) => {
      calls.reply = opts?.imagePaths || [];
      return true;
    },
    bumpPost: async (_p, _u, _t, opts) => {
      calls.bump = opts?.imagePaths || [];
      return true;
    },
  };

  const now = Date.now();
  const wf = new WorkflowRunner({ store, browserManager: bm, adapter, queue, sleep: async () => {}, rng: () => 0, now: () => now });
  await wf.runDailyPostSlot('08:30');
  assert.equal(calls.post.length, 2);

  await wf.handleRealtimeCommentNotification('a1', {
    href: 'https://www.facebook.com/groups/g1/?post_id=999&comment_id=c1&notif_t=group_comment',
    text: 'Khách đã bình luận về bài viết của bạn',
  });
  assert.equal(calls.reply.length, 1);

  await wf.runAutoBump({ manual: true });
  assert.equal(calls.bump.length, 1);
});
