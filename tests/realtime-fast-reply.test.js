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

test('RealtimeWatcher intercepts GraphQL notification push AND reads in-page bell dropdown without cold-loading /notifications', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'fb-rt-fast-'));
  const { server, baseUrl } = await startFastRealtimeFixture();
  const store = new Store(dir);
  await store.init();
  store.updateSettings({ realtimeComments: true, headless: true, activeHoursStart: '00:00', activeHoursEnd: '23:59' });
  store.upsertAccount({ id: 'a1', name: 'Nick 1', status: 'READY' });

  const bm = new BrowserManager({ profilesDir: dir });
  const fastHits = [];
  let coldFullScans = 0;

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
  });

  try {
    await watcher.syncOnce();
    const page = bm.persistentContexts.get('a1').watcherPage;

    // 1. Live GraphQL push -> captured immediately without opening /notifications
    await page.evaluate(() => window.fireGraphqlPush());
    await page.waitForTimeout(200);
    assert.equal(fastHits.some((h) => h.href.includes('comment_id=888000111')), true);
    assert.equal(coldFullScans, 0);

    // 2. Bell count increases 0 -> 1 -> clicks in-page bell dropdown directly (no cold /notifications load!)
    await page.evaluate(() => window.bumpBell(1));
    await watcher.syncOnce();
    assert.equal(fastHits.some((h) => h.href.includes('comment_id=999000222')), true);
    assert.equal(coldFullScans, 0);
  } finally {
    await watcher.stop();
    await bm.closeAll();
    server.close();
  }
});
