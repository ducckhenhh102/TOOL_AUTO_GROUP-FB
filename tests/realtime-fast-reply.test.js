import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../src/storage/store.js';
import { BrowserManager } from '../src/browser/browser-manager.js';
import { RealtimeWatcher } from '../src/engine/realtime-watcher.js';

function startFastRealtimeFixture() {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (url.pathname === '/api/graphql') {
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.end(
        JSON.stringify({
          data: {
            notif: {
              url: 'https://www.facebook.com/groups/2117016389002565/?post_id=2117033389000865&comment_id=888000111&notif_t=group_comment&ref=notif',
              body: 'Khách A đã bình luận về bài viết của bạn trong xe ghép tb-hp',
            },
          },
        })
      );
      return;
    }

    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.end(`
      <html><body>
        <div role="navigation">
          <div id="bell" role="button" aria-label="Thông báo, 0 chưa đọc" onclick="
            document.getElementById('bell-menu').style.display = 'block';
          ">Thông báo</div>
        </div>
        <div id="bell-menu" role="dialog" style="display:none">
          <a href="/groups/2117016389002565/?post_id=2117033389000865&comment_id=999000222&notif_t=group_comment&ref=notif">
            Chưa đọc Khách B đã bình luận về bài viết của bạn trong xe ghép tb-hp. Vừa xong
          </a>
        </div>
        <script>
          window.fireGraphqlPush = () => fetch('/api/graphql', { method: 'POST', body: '{}' });
          window.bumpBell = (n) => {
            document.getElementById('bell').setAttribute('aria-label', 'Thông báo, ' + n + ' chưa đọc');
          };
        </script>
      </body></html>
    `);
  });

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve({ server, baseUrl: `http://127.0.0.1:${server.address().port}` });
    });
  });
}

test('RealtimeWatcher intercepts GraphQL push, checks bell on startup, and runs periodic in-page bell check without cold reloads', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'fb-rt-fast-'));
  const { server, baseUrl } = await startFastRealtimeFixture();
  const store = new Store(dir);
  await store.init();
  store.updateSettings({
    realtimeComments: true,
    notificationScanIntervalMinutes: 1,
    headless: true,
    activeHoursStart: '00:00',
    activeHoursEnd: '23:59',
  });
  store.upsertAccount({ id: 'a1', name: 'Nick 1', status: 'READY' });

  const bm = new BrowserManager({ profilesDir: dir });
  const fastHits = [];
  let coldFullScans = 0;
  let fakeNow = new Date(2026, 11, 16, 10, 0, 0).getTime();

  const workflows = {
    handleRealtimeCommentNotification: async (accountId, notif) => {
      fastHits.push({ accountId, href: notif.href });
    },
    runNotificationAndReplyScan: async () => {
      coldFullScans += 1;
    },
  };

  const watcher = new RealtimeWatcher({
    store,
    browserManager: bm,
    workflows,
    homeUrl: `${baseUrl}/`,
    pollIntervalMs: 100,
    now: () => fakeNow,
  });

  try {
    // Startup check immediately catches unread comment already sitting in bell dropdown (999000222)
    await watcher.syncOnce();
    assert.equal(fastHits.some((h) => h.href.includes('comment_id=999000222')), true);
    assert.equal(coldFullScans, 0);

    const page = bm.persistentContexts.get('a1').watcherPage;

    // 1. Live GraphQL push -> captured immediately without opening /notifications
    await page.evaluate(() => window.fireGraphqlPush());
    await page.waitForTimeout(200);
    assert.equal(fastHits.some((h) => h.href.includes('comment_id=888000111')), true);
    assert.equal(coldFullScans, 0);

    // 2. Document title `(1) Facebook` change triggers bell read
    await page.evaluate(() => {
      document.title = '(1) Facebook';
      document.getElementById('bell-menu').innerHTML =
        '<a href="/groups/2117016389002565/?post_id=2117033389000865&comment_id=777000333&notif_t=group_comment&ref=notif">Khách C đã bình luận</a>';
    });
    await watcher.syncOnce();
    assert.equal(fastHits.some((h) => h.href.includes('comment_id=777000333')), true);
    assert.equal(coldFullScans, 0);

    // 3. Periodic 1-minute warm bell check catches notification even with NO bell-count or title change
    await page.evaluate(() => {
      document.getElementById('bell-menu').innerHTML =
        '<a href="/groups/2117016389002565/?post_id=2117033389000865&comment_id=666000444&notif_t=group_comment&ref=notif">Khách D đã bình luận</a>';
    });
    fakeNow += 61_000;
    await watcher.syncOnce();
    assert.equal(fastHits.some((h) => h.href.includes('comment_id=666000444')), true);
    assert.equal(coldFullScans, 0);
  } finally {
    await watcher.stop();
    await bm.closeAll();
    server.close();
  }
});

test('replyToComment with alreadyOnPage=true does NOT reload the page even if Facebook redirected the URL', async () => {
  const { FacebookAdapter } = await import('../src/browser/facebook-adapter.js');
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'fb-noreload-'));
  let gotoCount = 0;
  let replied = '';

  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (url.pathname === '/groups/123/') {
      res.writeHead(302, { Location: '/groups/123/posts/456/?comment_id=789' });
      res.end();
      return;
    }
    if (url.pathname === '/groups/123/posts/456/') {
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res.end(`
        <html><body>
          <div role="article" aria-label="Bình luận dưới tên Khách Nhanh vào 1 phút trước">
            <a href="https://www.facebook.com/khach1">Khách Nhanh</a>
            <div dir="auto">Còn xe không?</div>
            <a href="/groups/123/posts/456/?comment_id=789">1 phút</a>
            <div role="button" onclick="
              const b = document.getElementById('rbox');
              b.style.display='block';
              b.focus();
            ">Trả lời</div>
          </div>
          <div id="rbox" role="textbox" contenteditable="true" style="display:none" onkeydown="
            if (event.key === 'Enter') {
              event.preventDefault();
              fetch('/api/replied', { method: 'POST', body: this.innerText });
            }
          "></div>
        </body></html>
      `);
      return;
    }
    if (url.pathname === '/api/replied') {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        replied = body;
        res.end('ok');
      });
      return;
    }
    res.end('ok');
  });

  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const bm = new BrowserManager({ profilesDir: dir });
  const adapter = new FacebookAdapter(bm);

  try {
    await bm.withAccountPage('a1', { headless: true }, async (page) => {
      const origGoto = page.goto.bind(page);
      page.goto = (...args) => {
        gotoCount += 1;
        return origGoto(...args);
      };

      const notifUrl = `${base}/groups/123/?post_id=456&comment_id=789&ref=notif`;
      const comments = await adapter.extractPostComments(page, notifUrl, { fast: true });
      assert.equal(comments.length, 1);
      assert.equal(gotoCount, 1);

      const ok = await adapter.replyToComment(page, notifUrl, comments[0], 'Liên hệ ngay nhé!', {
        fast: true,
        alreadyOnPage: true,
      });
      assert.equal(ok, true);
      assert.equal(replied, 'Liên hệ ngay nhé!');
      assert.equal(gotoCount, 1, 'replyToComment must NOT reload page after extractPostComments');
    });
  } finally {
    await bm.closeAll();
    server.close();
  }
});
