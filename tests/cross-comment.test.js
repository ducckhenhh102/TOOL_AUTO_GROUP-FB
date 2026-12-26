import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../src/storage/store.js';
import { AccountQueueManager } from '../src/engine/account-queue.js';
import { WorkflowRunner } from '../src/engine/workflows.js';
import { Scheduler } from '../src/engine/scheduler.js';
import { createHttpServer } from '../src/server/http-server.js';
import { BrowserManager } from '../src/browser/browser-manager.js';
import { FacebookAdapter } from '../src/browser/facebook-adapter.js';

async function setupCrossEnv() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'fb-cross-'));
  const store = new Store(dir);
  await store.init();
  store.updateSettings({
    accountStaggerMinSec: 0,
    accountStaggerMaxSec: 0,
    commentDelayMinSec: 0,
    commentDelayMaxSec: 0,
    crossCommentEnabled: true,
    crossCommentWindowHours: 120,
    crossCommentDelayMinutes: 10,
    crossCommentMaxPerPost: 2,
    crossCommentMaxPerDay: 25,
  });

  store.upsertAccount({ id: 'a1', name: 'Quang Đức', status: 'READY', fbProfileName: 'Quang Đức' });
  store.upsertAccount({ id: 'a2', name: 'Duk Duk', status: 'READY', fbProfileName: 'Duk Duk' });
  store.upsertAccount({ id: 'a3', name: 'Nick Ba', status: 'READY', fbProfileName: 'Nick Ba' });

  const browserManager = {
    isManualLoginActive: () => false,
    withAccountPage: async (accountId, _opts, fn) => fn({ accountId, goto: async () => {} }),
  };
  const queue = new AccountQueueManager({ store, browserManager });
  return { dir, store, browserManager, queue };
}

test('runCrossComment lets sibling accounts cross-comment each other posts, falls back to bump template, and enforces 1/post/day + delay/window', async () => {
  const { store, browserManager, queue } = await setupCrossEnv();
  store.addTemplate({ type: 'bump', text: 'Up phụ bài ạ' });

  const nowMs = new Date(2026, 11, 27, 14, 0, 0).getTime();
  // Eligible post by a1 (2 hours old)
  const p1 = store.addPost({
    accountId: 'a1',
    groupName: 'Nhóm Chung A',
    groupUrl: 'https://www.facebook.com/groups/nhomchung',
    postUrl: 'https://www.facebook.com/groups/nhomchung/posts/1001',
    status: 'TRACKED',
    createdAt: nowMs - 2 * 3600_000,
  });
  // Eligible post by a2 (1 hour old)
  const p2 = store.addPost({
    accountId: 'a2',
    groupName: 'Nhóm Chung B',
    groupUrl: 'https://www.facebook.com/groups/nhomb',
    postUrl: 'https://www.facebook.com/groups/nhomb/posts/2002',
    status: 'TRACKED',
    createdAt: nowMs - 1 * 3600_000,
  });
  // Too fresh post (2 minutes old < 10m delay) -> skipped in scheduled run
  const pFresh = store.addPost({
    accountId: 'a1',
    groupName: 'Nhóm Mới Đăng',
    groupUrl: 'https://www.facebook.com/groups/nhommoi',
    postUrl: 'https://www.facebook.com/groups/nhommoi/posts/3003',
    status: 'TRACKED',
    createdAt: nowMs - 2 * 60_000,
  });
  // Too old post (6 days > 120h window) -> skipped
  const pOld = store.addPost({
    accountId: 'a1',
    groupName: 'Nhóm Quá Cũ',
    groupUrl: 'https://www.facebook.com/groups/nhomcu',
    postUrl: 'https://www.facebook.com/groups/nhomcu/posts/4004',
    status: 'TRACKED',
    createdAt: nowMs - 144 * 3600_000,
  });

  const actions = [];
  const adapter = {
    bumpPost: async (page, postUrl, text, opts) => {
      actions.push({ commenterId: page.accountId, postUrl, text, ownerAccount: opts.ownerAccount });
      return true;
    },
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

  const res = await wf.runCrossComment({ manual: false });
  assert.equal(res.commented, 2, 'Exactly 2 eligible posts should each get 1 cross-comment today (never 2 siblings on same post same day)');

  for (const act of actions) {
    const ownerPost = store.listPosts().find((p) => p.postUrl === act.postUrl);
    assert.notEqual(act.commenterId, ownerPost.accountId, 'Account must NEVER cross-comment its own post');
    assert.equal(act.ownerAccount, null, 'Uses saved postUrl directly from Bài đã đăng without brittle DOM author scrape');
    assert.equal(act.text, 'Up phụ bài ạ', 'Must fall back to bump template when no cross template exists');
  }
  const commentedUrls = new Set(actions.map((a) => a.postUrl));
  assert.ok(commentedUrls.has(p1.postUrl));
  assert.ok(commentedUrls.has(p2.postUrl));
  assert.ok(!commentedUrls.has(pFresh.postUrl), 'Must respect crossCommentDelayMinutes in scheduled mode');
  assert.ok(!commentedUrls.has(pOld.postUrl), 'Must skip posts older than crossCommentWindowHours (120h)');

  // Now add a dedicated `cross` template and run MANUAL -> pFresh is now eligible (delay=0 in manual), uses `cross` template!
  store.addTemplate({ type: 'cross', text: 'Cho mình xin giá nhé!' });
  actions.length = 0;
  const resManual = await wf.runCrossComment({ manual: true });
  assert.equal(resManual.commented, 1);
  assert.equal(actions[0].postUrl, pFresh.postUrl);
  assert.equal(actions[0].text, 'Cho mình xin giá nhé!');

  const freshUpdated = store.listPosts().find((p) => p.id === pFresh.id);
  assert.equal(freshUpdated.crossCommentCount, 1);
});

test('runCrossComment supports targetDate day-by-day filtering and gracefully skips when comment box is unavailable', async () => {
  const { store, browserManager, queue } = await setupCrossEnv();
  store.addTemplate({ type: 'cross', text: 'Up phụ!' });

  const nowMs = new Date(2026, 11, 27, 15, 0, 0).getTime();
  const yesterdayMs = new Date(2026, 11, 26, 10, 0, 0).getTime();

  const pYesterday = store.addPost({
    accountId: 'a1',
    groupName: 'Nhóm Hôm Qua',
    postUrl: 'https://www.facebook.com/groups/hq/posts/6001',
    status: 'TRACKED',
    createdAt: yesterdayMs,
  });
  const pToday = store.addPost({
    accountId: 'a1',
    groupName: 'Nhóm Hôm Nay',
    postUrl: 'https://www.facebook.com/groups/hn/posts/6002',
    status: 'TRACKED',
    createdAt: nowMs - 3600_000,
  });
  const pNoBox = store.addPost({
    accountId: 'a2',
    groupName: 'Nhóm Kín Không Thấy Ô Cmt',
    postUrl: 'https://www.facebook.com/groups/kin/posts/6003',
    status: 'TRACKED',
    createdAt: yesterdayMs,
  });

  const commentedUrls = [];
  const adapter = {
    bumpPost: async (_page, postUrl) => {
      if (postUrl === pNoBox.postUrl) return false;
      commentedUrls.push(postUrl);
      return true;
    },
  };
  const wf = new WorkflowRunner({
    store,
    browserManager,
    adapter,
    queue,
    sleep: async () => {},
    now: () => nowMs,
  });

  // Target ONLY yesterday (2026-12-26) -> should comment pYesterday, skip pToday, gracefully skip pNoBox without stopping it
  const res = await wf.runCrossComment({ manual: true, targetDate: '2026-12-26' });
  assert.equal(res.commented, 1);
  assert.deepEqual(commentedUrls, [pYesterday.postUrl]);

  const afterNoBox = store.listPosts().find((p) => p.id === pNoBox.id);
  assert.equal(afterNoBox.status, 'TRACKED', 'Missing comment box must NOT stop owner post');
  const afterToday = store.listPosts().find((p) => p.id === pToday.id);
  assert.equal(afterToday.crossCommentCount, 0, 'Posts from other dates must NOT be touched when targetDate is specified');

  // Verify private unjoined group was cached for the account that already failed (so it does NOT reopen Chrome),
  // while once a1 joins that private group, a1 becomes eligible again!
  store.upsertAccount({ id: 'a3', enabled: false });
  const a1Attempts = [];
  const adapter2 = {
    bumpPost: async (page, postUrl) => {
      if (postUrl === pNoBox.postUrl && page.accountId === 'a1') a1Attempts.push(postUrl);
      return false;
    },
  };
  const wf2 = new WorkflowRunner({ store, browserManager, adapter: adapter2, queue, sleep: async () => {}, now: () => nowMs });
  await wf2.runCrossComment({ manual: true, targetDate: '2026-12-26' });
  assert.equal(a1Attempts.length, 0, 'Cached private unjoined group must be skipped automatically without reopening Chrome');

  // Now a1 joins that private group -> cache bypassed and a1 can comment!
  store.addGroup({ accountId: 'a1', url: 'https://www.facebook.com/groups/kin', name: 'Nhóm Kín' });
  await wf2.runCrossComment({ manual: true, targetDate: '2026-12-26' });
  assert.equal(a1Attempts.length, 1, 'After joining the private group, account becomes eligible to cross-comment again');
});

test('Scheduler triggers runCrossComment on its own dailyCrossCommentSlots and HTTP API exposes POST /api/actions/cross-comment-now', async () => {
  const { dir, store, browserManager, queue } = await setupCrossEnv();
  store.updateSettings({
    activeHoursStart: '07:00',
    activeHoursEnd: '22:00',
    dailyPostSlots: [],
    dailyBumpSlots: ['11:30'],
    dailyCrossCommentSlots: ['11:30'],
    slotJitterMinutes: 0,
    crossCommentEnabled: true,
    realtimeComments: true,
  });

  const calls = [];
  const workflows = {
    runDailyPostSlot: async () => {},
    runNotificationAndReplyScan: async () => {},
    runAutoBump: async (opts) => calls.push({ fn: 'bump', opts }),
    runCrossComment: async (opts) => calls.push({ fn: 'cross', opts }),
  };

  const sched = new Scheduler({
    store,
    workflows,
    now: () => new Date(2026, 11, 27, 11, 31, 0).getTime(),
    rng: () => 0.5,
  });
  await sched.tick();
  assert.equal(calls.some((c) => c.fn === 'bump' && c.opts?.slot === '11:30'), true);
  assert.equal(calls.some((c) => c.fn === 'cross' && c.opts?.slot === '11:30'), true);

  const server = createHttpServer({ store, browserManager, adapter: {}, queue, workflows, publicDir: dir });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const res = await fetch(`${base}/api/actions/cross-comment-now`, { method: 'POST' });
    assert.equal(res.status, 202);
    assert.equal(calls.some((c) => c.fn === 'cross' && c.opts?.manual === true), true);
  } finally {
    server.close();
  }
});

test('FacebookAdapter.verifyPostAuthoredBy selects target post inside dialog/multi-article DOM and supports non-anchor profile_name & snippet match', async () => {
  const server = http.createServer((req, res) => {
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    if (req.url.includes('/posts/1181482644773426')) {
      res.end(`
        <html><body>
          <div role="main">
            <div role="article">
              <h3><a href="/nguyenquangson">Nguyen Quang Son</a></h3>
              <p>Bài ghim của người khác ở phía sau</p>
            </div>
            <div role="article">
              <div data-ad-rendering-role="profile_name"><span role="link">Dukk Dukk</span></div>
              <a href="/groups/1181447844776906/posts/1181482644773426/">Vừa xong</a>
              <p>ced ghepp</p>
              <div role="textbox" contenteditable="true" aria-label="Viết bình luận..."></div>
            </div>
          </div>
        </body></html>
      `);
      return;
    }
    res.end(`
      <html><body>
        <div role="main">
          <div role="article">
            <p>xe ghep day ae oi</p>
            <div role="textbox" contenteditable="true" aria-label="Viết bình luận..."></div>
          </div>
        </div>
      </body></html>
    `);
  });

  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'fb-author-detect-'));
  const bm = new BrowserManager({ profilesDir: dir });
  const adapter = new FacebookAdapter(bm);

  try {
    await bm.withAccountPage('acc1', { headless: true }, async (page) => {
      const targetUrl = `${baseUrl}/groups/1181447844776906/posts/1181482644773426`;
      await page.goto(targetUrl, { waitUntil: 'domcontentloaded' });
      const check1 = await adapter.verifyPostAuthoredBy(
        page,
        { fbProfileName: 'Dukk Dukk', fbProfileUrl: 'https://www.facebook.com/profile.php?id=100079665381204' },
        { targetUrl, expectedSnippet: 'ced ghepp' }
      );
      assert.equal(check1.allowed, true);
      assert.equal(check1.status, 'match');
      assert.equal(check1.postAuthor.authorName, 'Dukk Dukk');

      // Obfuscated author DOM where snippet + comment box are visible -> snippet_match allows
      const url2 = `${baseUrl}/groups/1181447844776906/posts/1181451514776539`;
      await page.goto(url2, { waitUntil: 'domcontentloaded' });
      const check2 = await adapter.verifyPostAuthoredBy(
        page,
        { fbProfileName: 'Quang Đức', fbProfileUrl: 'https://www.facebook.com/nqd.1002' },
        { targetUrl: url2, expectedSnippet: 'xe ghep day ae oi' }
      );
      assert.equal(check2.allowed, true);
      assert.equal(check2.status, 'snippet_match');
    });
  } finally {
    await bm.closeAll();
    server.close();
  }
});
