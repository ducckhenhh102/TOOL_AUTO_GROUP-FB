import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright-core';
import { Store } from '../src/storage/store.js';
import { AccountQueueManager } from '../src/engine/account-queue.js';
import { WorkflowRunner } from '../src/engine/workflows.js';
import { FacebookAdapter } from '../src/browser/facebook-adapter.js';
import { RealtimeWatcher } from '../src/engine/realtime-watcher.js';

const group = 'https://www.facebook.com/groups/900001';
const saved = group + '/posts/10000000000000001';
const sibling = group + '/posts/10000000000000002';

async function setup(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'fb-saved-replies-'));
  const store = new Store(dir);
  await store.init();
  t.after(async () => {
    await store.flush();
    await fs.rm(dir, { recursive: true, force: true });
  });
  for (const id of ['a', 'b']) {
    store.upsertAccount({ id, name: id, status: 'READY' });
    store.addGroup({ url: group, accountId: id });
  }
  store.addTemplate({ type: 'reply', text: 'Hello' });
  store.addPost({ accountId: 'a', postUrl: saved, slotKey: 'first' });
  store.addPost({ accountId: 'b', postUrl: sibling, slotKey: 'second' });
  store.addPost({ accountId: 'a', postUrl: group + '/posts/555', status: 'STOPPED' });
  const scans = [];
  const browserManager = { isManualLoginActive: () => false, withAccountPage: (id, opts, fn) => fn({}) };
  const queue = new AccountQueueManager({ store, browserManager });
  const adapter = {
    scanNotifications: async () => ({ commentNotifications: [], approvalNotifications: [] }),
    extractPostComments: async (_, url) => {
      scans.push(url);
      return [{ commentId: 'cid' + scans.length, authorName: 'Customer', text: 'Hello' }];
    },
    replyToComment: async () => true,
  };
  const wf = new WorkflowRunner({ store, browserManager, adapter, queue, sleep: async () => {} });
  return { wf, store, scans, adapter };
}

const notification = (url) => ({
  href: url + (url.includes('?') ? '&' : '?') + 'notif_t=group_comment&comment_id=71',
  text: 'Someone commented on your post',
});

for (const mode of ['realtime', 'poll']) {
  test(mode + ' skips the owner under a group ID, but accepts the sibling and customers', async t => {
    const { wf, store, adapter } = await setup(t);
    store.upsertAccount({ id: 'a', fbProfileName: 'Đức An', fbProfileUrl: '/shop.an' });
    store.upsertAccount({ id: 'b', fbProfileName: 'Shop B', fbProfileUrl: '/profile.php?id=22' });
    const own = { authorName: 'Đức\u200e  An'.normalize('NFD'), authorUrl: group + '/user/11/' };
    adapter.extractPostComments = async () => [
      { ...own, commentId: '71', text: 'up' },
      { authorName: 'Shop B', authorUrl: group + '/user/22/', commentId: '72', text: 'up' },
      { authorName: 'Guest', commentId: '73', text: 'Đức An ơi' },
      { authorName: 'Guest', commentId: '74', text: 'Hi', replyAuthors: [own] },
      { commentId: '75', text: 'up' },
    ];
    const sent = [];
    adapter.replyToComment = async (_, url, target, text, opts) => {
      sent.push(target.commentId);
      assert.equal(opts.canReply({ ...target, ...own }), false);
      return true;
    };
    const event = notification(saved);
    if (mode === 'realtime') await wf.handleRealtimeCommentNotification('a', event);
    else {
      adapter.scanNotifications = async () => ({ commentNotifications: [event], approvalNotifications: [] });
      await wf.runNotificationAndReplyScan({ accountId: 'a', includeFallback: false });
    }
    assert.deepEqual(sent, ['72', '73']);
  });

  test(mode + ' opens only the saved URL for the exact account, group and full post ID', async (t) => {
    const { wf, store, scans, adapter } = await setup(t);
    const invalid = [
      sibling, group + '/posts/1000000000000000', group + '/posts/900001',
      group + '/posts/555', group + '/posts/10000000000000001oops',
      saved.replace('/900001/', '/wrong/'), saved.replace('www.facebook.com', 'example.org'),
      sibling + '?post_id=10000000000000001', saved + '?post_id=77',
      saved + '?multi_permalinks=10000000000000001,77', group + '/?post_id=10000000000000001&post_id=77',
      group, group + '/posts/999',
    ].map(notification);
    const run = async (items) => {
      if (mode === 'realtime') {
        for (const n of items) await wf.handleRealtimeCommentNotification('a', n);
      } else {
        adapter.scanNotifications = async () => ({ commentNotifications: items, approvalNotifications: [] });
        await wf.runNotificationAndReplyScan({ accountId: 'a', includeFallback: false });
      }
    };
    await run(invalid);
    assert.deepEqual(scans, []);
    assert.equal(store.listPosts().length, 3);
    await run([notification(group.replace('www.', 'm.') + '/?post_id=10000000000000001')]);
    assert.deepEqual(scans, [saved]);
    assert.equal(store.listPosts().find(p => p.postUrl === saved).replyCount, 1);
  });
}

test('An event received on the wrong account cannot suppress the owner notification', async (t) => {
  const { wf, store, scans } = await setup(t);
  const pending = [];
  const watcher = new RealtimeWatcher({ store, workflows: {
    handleRealtimeCommentNotification(id, event) {
      const task = wf.handleRealtimeCommentNotification(id, event);
      pending.push(task);
      return task;
    },
  } });
  for (const id of ['b', 'a', 'a']) watcher._dispatchRealtimeNotif(id, notification(saved));
  await Promise.all(pending);
  assert.deepEqual(scans, [saved]);
});

test('Conflicting approval IDs cannot assign an unknown post to a pending row', async (t) => {
  const { wf, store } = await setup(t);
  const row = store.addPost({ accountId: 'a', groupUrl: group, status: 'PENDING_APPROVAL' });
  const watcher = new RealtimeWatcher({ store, workflows: wf });
  await watcher._dispatchApprovalNotif('a', { href: group + '/posts/999?post_id=888&notif_t=group_post_approved' });
  assert.equal(store.listPosts().find(p => p.id === row.id).status, 'PENDING_APPROVAL');
});

test('A covered reply stays pending without aborting other comments or retrying a successful send', async (t) => {
  const { wf, store, adapter } = await setup(t);
  adapter.extractPostComments = async () => ['71', '72'].map(commentId => ({
    commentId, authorName: 'Guest', text: 'Customer question',
  }));
  adapter.replyToComment = async (_, url, c, text, opts) => {
    if (c.commentId === '71') {
      opts.onBlocked();
      return false;
    }
    return true;
  };
  const result = await wf.handleRealtimeCommentNotification('a', notification(saved));
  assert.equal(result.retryable, true);
  assert.equal(result.replied, 1);
  assert.equal(store.hasReplied('71'), false);
  assert.equal(store.hasReplied('72'), true);
  assert.ok(store.listLogs().some(l => l.flow === 'reply' && l.level === 'warn'));
  adapter.replyToComment = async () => true;
  assert.equal((await wf.handleRealtimeCommentNotification('a', notification(saved))).replied, 1);
  assert.equal(store.hasReplied('71'), true);
});

test('A notification is retryable if the comment loads after the initial scan', async t => {
  const { wf, adapter, store } = await setup(t);
  adapter.extractPostComments = async () => [];
  const result = await wf.handleRealtimeCommentNotification('a', notification(saved));
  assert.equal(result.retryable, true);
  assert.equal(store.hasReplied('71'), false);
  assert.ok(store.listLogs().some(l => l.flow === 'reply' && l.message.includes('71')));
  adapter.extractPostComments = async () => [{ commentId: '71', authorName: 'Guest', text: 'Hi' }];
  assert.equal((await wf.handleRealtimeCommentNotification('a', notification(saved))).replied, 1);
});

test('Manual sweep ignores missing post IDs and stops if tracking is removed during extraction', async (t) => {
  const { wf, store, adapter } = await setup(t);
  store.addPost({ accountId: 'a', postUrl: group });
  const visited = [];
  adapter.extractPostComments = async (_, url) => {
    visited.push(url);
    const row = store.listPosts().find(p => p.postUrl === url);
    store.updatePost(row.id, { status: 'STOPPED' });
    return [{ commentId: 'c1', authorName: 'Customer', text: 'Hello' }];
  };
  const res = await wf.runNotificationAndReplyScan({ accountId: 'a', manual: true });
  assert.deepEqual(visited, [saved]);
  assert.equal(res.replied, 0);
});

test('Only the exact comment on the saved post can receive a reply, even with identical text on another post', async (t) => {
  const browser = await chromium.launch({ channel: 'chrome', headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage({ offline: true, serviceWorkers: 'block' });
  const target = 'http://127.0.0.1/groups/g/posts/123';
  function card(pid, cid) {
    return `<div role="article">
      <a href="/groups/g/posts/${pid}">Post</a>
      <div role="article" aria-label="Comment by Guest">
        <a href="/guest">Guest</a><div dir="auto">Hello</div>
        <a href="/groups/g/posts/${pid}/?comment_id=${cid}">now</a>
        <button onclick="this.nextElementSibling.style.display='block'">Reply</button>
        <div role="textbox" contenteditable="true" style="display:none" onkeydown="if(event.key==='Enter') window.sent.push('${cid}')"></div>
      </div>
    </div>`;
  }
  await page.route('**/*', route => route.fulfill({ contentType: 'text/html',
    body: '<script>window.sent=[]</script>' + card('456', '7890') + card('123', '789') +
      '<div role="article" aria-label="Comment by Guest" data-comment-id="unknown"><a href="/guest">Guest</a></div>',
  }));
  const adapter = new FacebookAdapter({});
  const comments = await adapter.extractPostComments(page, target, { fast: true });
  assert.deepEqual(comments.map(c => c.commentId), ['789']);
  const opts = { alreadyOnPage: true, fast: true };
  assert.equal(await adapter.replyToComment(page, target, comments[0], 'OK', opts), true);
  assert.deepEqual(await page.evaluate(() => window.sent), ['789']);
  await page.evaluate(() => history.replaceState(null, '', '/groups/g/posts/456'));
  assert.deepEqual(await adapter.extractPostComments(page, target, opts), []);
  assert.equal(await adapter.replyToComment(page, target, comments[0], 'OK', opts), false);
});
