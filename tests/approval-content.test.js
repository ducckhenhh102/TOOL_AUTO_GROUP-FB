import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright-core';
import { Store } from '../src/storage/store.js';
import { FacebookAdapter } from '../src/browser/facebook-adapter.js';
import { AccountQueueManager } from '../src/engine/account-queue.js';
import { RealtimeWatcher } from '../src/engine/realtime-watcher.js';
import { WorkflowRunner } from '../src/engine/workflows.js';

const group = 'https://www.facebook.com/groups/123';
const approval = id => ({ href: group + '/posts/' + id + '?notif_t=group_post_approved', text: '' });
const prefix = 'Xe ghép Hà Nội đi Thái Bình, đón trả tận nơi. '.repeat(4);
const first = prefix + 'Khởi hành 07:30';
const second = prefix + 'Khởi hành 18:00';

async function setup(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'fb-approve-content-'));
  const store = new Store(dir);
  await store.init();
  t.after(async () => {
    await store.flush();
    await fs.rm(dir, { recursive: true, force: true });
  });
  store.upsertAccount({ id: 'a', name: 'A', status: 'READY' });
  store.addTemplate({ type: 'reply', text: 'OK' });
  const add = (text, accountId = 'a', groupUrl = group) => store.addPost({
    accountId, groupUrl, groupName: 'Xe', status: 'PENDING_APPROVAL', contentSnippet: text,
  });
  const row = post => store.listPosts().find(p => p.id === post.id);
  const page = {};
  const bm = { isManualLoginActive: () => false, withAccountPage: (id, opts, fn) => fn(page) };
  const queue = new AccountQueueManager({ store, browserManager: bm });
  const adapter = { scanNotifications: async () => ({ approvalNotifications: [], commentNotifications: [] }) };
  const wf = new WorkflowRunner({ store, browserManager: bm, adapter, queue });
  return { store, add, row, adapter, wf, page, bm };
}

test('Polling links approvals by full rendered text even when the first 120 characters match', async t => {
  const { store, add, row, adapter, wf } = await setup(t);
  const older = add(first);
  const newer = add(second);
  const otherNick = add(first, 'b');
  const otherGroup = add(first, 'a', group + '4');
  assert.equal(older.contentSnippet, newer.contentSnippet);
  await store.flush();
  adapter.scanNotifications = async () => ({ approvalNotifications: [approval(777)], commentNotifications: [] });
  adapter.readApprovedPostText = async () => first.replace('Khởi hành', 'KHỞI\n HÀNH').normalize('NFD');
  const scan = await wf.runNotificationAndReplyScan({ accountId: 'a', includeFallback: false });
  assert.equal(scan.promoted, 1);
  assert.equal(row(older).postUrl, group + '/posts/777');
  for (const post of [newer, otherNick, otherGroup]) assert.equal(row(post).status, 'PENDING_APPROVAL');
  adapter.readApprovedPostText = async () => 'Một bài khác';
  await wf.handlePostApprovalNotification('a', approval(888));
  assert.equal(row(newer).status, 'PENDING_APPROVAL');
  adapter.readApprovedPostText = async () => second;
  await wf.handlePostApprovalNotification('a', approval(999));
  assert.equal(row(newer).postUrl, group + '/posts/999');
});

test('Restart retains full pending text and the verification requirement for the remaining post', async t => {
  const { store, add, adapter, wf } = await setup(t);
  const older = add(first);
  add(second);
  adapter.readApprovedPostText = async () => second;
  await wf.handlePostApprovalNotification('a', approval(500));
  await store.flush();
  const restored = new Store(store.dataDir);
  await restored.init();
  const url = approval(501).href;
  assert.equal(restored.listPosts().length, 2);
  assert.equal(restored.listPosts().find(p => p.postUrl === group + '/posts/500')?.status, 'TRACKED');
  assert.equal(restored.findPendingPostMatch('a', '', '', url), null);
  assert.equal(restored.findPendingPostMatch('a', '', second, url), null);
  assert.equal(restored.findPendingPostMatch('a', '', first, url)?.id, older.id);
});

test('A legacy batch with no full text metadata must still check its last pending row', async t => {
  const { store, add } = await setup(t);
  const one = add('Chuyến sáng');
  add('Chuyến tối');
  await store.flush();
  const legacy = JSON.parse(await fs.readFile(store.dbPath, 'utf8'));
  for (const post of legacy.posts) {
    delete post.pendingText;
    delete post.requiresContentMatch;
  }
  await fs.writeFile(store.dbPath, JSON.stringify(legacy));
  const restored = new Store(store.dataDir);
  await restored.init();
  assert.equal(restored.listPosts().length, 2);
  restored.updatePost(one.id, { status: 'TRACKED', postUrl: group + '/posts/501' });
  await restored.flush();
  assert.equal(restored.findPendingPostMatch('a', '', '', approval(502).href), null);
  assert.equal(restored.findPendingPostMatch('a', '', 'Chuyến tối', approval(502).href)?.contentSnippet, 'Chuyến tối');
});

test('Duplicate, absent or different content never resolves multiple pending posts by order', async t => {
  const { store, add, row, adapter, wf } = await setup(t);
  const one = add(first);
  const two = add(first);
  for (const content of [first, '', prefix, second]) {
    adapter.readApprovedPostText = async () => content;
    const result = await wf.handlePostApprovalNotification('a', approval(111));
    assert.equal(result.promoted, false);
    assert.equal(store.findPendingPostMatch('a', '', content, approval(111).href), null);
  }
  assert.equal(row(one).postUrl, '');
  assert.equal(row(two).postUrl, '');
});

test('Realtime retries missing content and never promotes a row removed while loading', async t => {
  const { store, add, row, adapter, wf, bm } = await setup(t);
  const one = add(first);
  const two = add(second);
  let now = Date.now();
  const watcher = new RealtimeWatcher({ store, browserManager: bm, workflows: wf, now: () => now });
  adapter.readApprovedPostText = async () => '';
  await watcher._dispatchApprovalNotif('a', approval(222));
  assert.equal(row(two).status, 'PENDING_APPROVAL');
  now += 65_000;
  adapter.readApprovedPostText = async () => first;
  await watcher._dispatchApprovalNotif('a', approval(222));
  assert.equal(row(one).postUrl, group + '/posts/222');
  const three = add('Xe ghép mới');
  adapter.readApprovedPostText = async () => {
    store.deletePost(two.id);
    return second;
  };
  await watcher._dispatchApprovalNotif('a', approval(333));
  assert.equal(row(two), undefined);
  assert.equal(row(three).postUrl, '');
});

test('Approved content is read only from the target article after expanding it, excluding comments and other posts', async t => {
  const browser = await chromium.launch({ channel: 'chrome', headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage({ offline: true, serviceWorkers: 'block' });
  await page.route('**/*', route => route.fulfill({ contentType: 'text/html; charset=utf-8', body: `
    <main role="main">
      <div role="article"><a href="/groups/123/posts/111">Time</a>
        <div data-ad-preview="message">Another post</div>
      </div>
      <div role="article"><a href="/groups/123/permalink/222/">Time</a>
        <div data-ad-preview="message">Xe...<button onclick="this.parentNode.innerText='Xe lúc 7 giờ'">Xem thêm</button></div>
        <div role="article" aria-label="Comment by Customer"><div data-ad-preview="message">Comment</div></div>
      </div>
    </main>` }));
  const adapter = new FacebookAdapter({});
  assert.equal(await adapter.readApprovedPostText(page, group + '/posts/222'), 'Xe lúc 7 giờ');
  assert.equal(await adapter.readApprovedPostText(page, group + '/posts/333'), '');

  const { store, add, row, wf, bm } = await setup(t);
  const right = add('Xe lúc 7 giờ');
  const wrong = add('Another post');
  bm.withAccountPage = (id, options, run) => run(page);
  wf.adapter = adapter;
  const watcher = new RealtimeWatcher({ store, browserManager: bm, workflows: wf });
  assert.equal(await watcher._dispatchApprovalNotif('a', approval(222)), true);
  assert.equal(row(right).postUrl, group + '/posts/222');
  assert.equal(row(wrong).status, 'PENDING_APPROVAL');
});
