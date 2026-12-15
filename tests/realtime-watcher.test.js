import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../src/storage/store.js';
import { BrowserManager } from '../src/browser/browser-manager.js';
import { RealtimeWatcher } from '../src/engine/realtime-watcher.js';
import { Scheduler } from '../src/engine/scheduler.js';

function startRealtimeFixtureServer() {
  const server = http.createServer((req, res) => {
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.end(`
      <html><body>
        <div role="navigation">
          <div id="bell" role="button" aria-label="Thông báo, 0 chưa đọc">Thông báo</div>
        </div>
        <div id="toasts"></div>
        <script>
          window.pushToast = () => {
            document.getElementById('toasts').innerHTML =
              '<a href="/groups/2117016389002565/?post_id=2117033389000865&comment_id=555666777&notif_t=group_comment&ref=notif">Quang Đức đã bình luận về bài viết của bạn trong xe ghép tb-hp</a>';
          };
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

test('BrowserManager reuses persistent context with worker tabs and closes it before openManualLogin', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'fb-bm-persist-'));
  let launchCount = 0;
  let newPageCalls = 0;
  let workerClosed = 0;
  let contextClosed = 0;

  const bm = new BrowserManager({
    profilesDir: dir,
    launchPersistentContext: async () => {
      launchCount += 1;
      const pages = [{ setDefaultTimeout: () => {}, goto: async () => {}, isClosed: () => false }];
      const ctx = {
        _closed: false,
        pages: () => pages,
        newPage: async () => {
          newPageCalls += 1;
          return {
            setDefaultTimeout: () => {},
            goto: async () => {},
            close: async () => {
              workerClosed += 1;
            },
          };
        },
        on: () => {},
        close: async () => {
          ctx._closed = true;
          contextClosed += 1;
        },
      };
      return ctx;
    },
  });

  await bm.ensurePersistentContext('a1', { headless: true });
  assert.equal(launchCount, 1);

  await bm.withAccountPage('a1', { headless: true }, async () => 'ok');
  assert.equal(launchCount, 1, 'must reuse persistent Chrome without launching a 2nd process');
  assert.equal(newPageCalls, 1);
  assert.equal(workerClosed, 1);
  assert.equal(contextClosed, 0);

  await bm.openManualLogin('a1');
  assert.equal(contextClosed, 1, 'must close persistent context before launching manual login');
  assert.equal(launchCount, 2);
  await bm.closeAll();
});

test('RealtimeWatcher detects live toast notification and bell badge increment without page reloads', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'fb-rt-watch-'));
  const { server, baseUrl } = await startRealtimeFixtureServer();
  const store = new Store(dir);
  await store.init();
  store.updateSettings({ realtimeComments: true, headless: true, activeHoursStart: '00:00', activeHoursEnd: '23:59' });
  store.upsertAccount({ id: 'a1', name: 'Nick 1', status: 'READY' });

  const bm = new BrowserManager({ profilesDir: dir });
  const toastHits = [];
  let bellScans = 0;
  const workflows = {
    handleRealtimeCommentNotification: async (accountId, notif) => {
      toastHits.push({ accountId, href: notif.href });
    },
    runNotificationAndReplyScan: async () => {
      bellScans += 1;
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
    const entry = bm.persistentContexts.get('a1');
    assert.ok(entry?.watcherPage, 'persistent watcher page should be open');

    // Push a live toast into the open page
    await entry.watcherPage.evaluate(() => window.pushToast());
    await watcher.syncOnce();
    await watcher.syncOnce(); // duplicate check -> must only fire once per comment_id
    assert.equal(toastHits.length, 1);
    assert.ok(toastHits[0].href.includes('comment_id=555666777'));

    // Increment bell unread count 0 -> 1
    await entry.watcherPage.evaluate(() => window.bumpBell(1));
    await watcher.syncOnce();
    await watcher.syncOnce(); // unchanged count 1 -> must not re-trigger
    assert.equal(bellScans, 1);
  } finally {
    await watcher.stop();
    await bm.closeAll();
    server.close();
  }
});

test('Scheduler skips frequent notification polling when realtimeComments is enabled', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'fb-sched-rt-'));
  const store = new Store(dir);
  await store.init();
  store.updateSettings({ realtimeComments: true, notificationScanIntervalMinutes: 1 });

  let scans = 0;
  const workflows = {
    runDailyPostSlot: async () => {},
    runNotificationAndReplyScan: async () => {
      scans += 1;
    },
    runAutoBump: async () => {},
  };

  const sched = new Scheduler({
    store,
    workflows,
    now: () => new Date(2026, 11, 16, 10, 0, 0).getTime(),
    rng: () => 0.5,
  });
  await sched.tick();
  assert.equal(scans, 0);
});
