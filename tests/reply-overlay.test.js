import test from 'node:test';
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';
import { FacebookAdapter } from '../src/browser/facebook-adapter.js';
import { RealtimeWatcher } from '../src/engine/realtime-watcher.js';

const postUrl = 'http://127.0.0.1/groups/g/posts/123';
const adapter = new FacebookAdapter({});
const opts = { fast: true, alreadyOnPage: true };
function comment(copy, pid = '123', cid = '45') {
  return `<div role="article" aria-label="Bình luận của Khách">
    <a href="/guest">Khách</a><div dir="auto">Còn xe?</div>
    <a href="/groups/g/posts/${pid}/?comment_id=${cid}">now</a>
    <div role="button" tabindex="0" onclick="opened.push('${copy}'); this.nextElementSibling.hidden=false">Trả lời</div>
    <div role="textbox" contenteditable="true" hidden
      onkeydown="if(event.key==='Enter') sent.push('${copy}')"></div>
  </div>`;
}
const overlay = body => `<div role="dialog" style="position:fixed;inset:0;background:white;z-index:2">${body}</div>`;

test('Reply button behind another layer', async t => {
  const browser = await chromium.launch({ channel: 'chrome', headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage({ offline: true, serviceWorkers: 'block' });
  page.setDefaultTimeout(1700);
  await page.route('**/*', route => route.fulfill({ contentType: 'text/html; charset=utf-8', body: '<main></main>' }));
  await page.goto(postUrl);
  async function load(body) {
    await page.setContent('<script>window.opened=[];window.sent=[]</script>' + body);
    return (await adapter.extractPostComments(page, postUrl, opts))[0];
  }

  await t.test('Clicks the matching dialog copy and sends exactly once', async () => {
    const target = await load(comment('background') + overlay(comment('wrong', '999') + comment('dialog')));
    assert.equal(await adapter.replyToComment(page, postUrl, target, 'OK', opts), true);
    assert.deepEqual(await page.evaluate(() => [opened, sent]), [['dialog'], ['dialog']]);
  });

  await t.test('An unrelated modal blocks the reply without a forced click or a timeout error', async () => {
    const target = await load(comment('background') + overlay(comment('wrong', '999')));
    let blocked = 0;
    assert.equal(await adapter.replyToComment(page, postUrl, target, 'OK', {
      ...opts, onBlocked: () => blocked++,
    }), false);
    assert.equal(blocked, 1);
    assert.deepEqual(await page.evaluate(() => [opened, sent]), [[], []]);
  });

  await t.test('A comment replaced during scrolling is not clicked and can be retried', async () => {
    const target = await load(comment('original'));
    await page.evaluate(() => {
      const button = document.querySelector('[role=button]');
      button.scrollIntoView = () => {
        document.querySelector('[href*="comment_id"]').href = '/groups/g/posts/456/?comment_id=99';
      };
    });
    let blocked = 0;
    assert.equal(await adapter.replyToComment(page, postUrl, target, 'OK', {
      ...opts, onBlocked: () => blocked++,
    }), false);
    assert.equal(blocked, 1);
    assert.deepEqual(await page.evaluate(() => [opened, sent]), [[], []]);
  });

  await t.test('Recenters an obscured button before clicking under a sticky header', async () => {
    const target = await load('<div style="height:700px"></div>' + comment('centered') +
      '<div style="height:1200px"></div><div style="position:fixed;inset:0 0 auto 0;height:200px;background:white"></div>');
    await page.evaluate(() => window.scrollTo(0, 700));
    assert.equal(await adapter.replyToComment(page, postUrl, target, 'OK', opts), true);
    assert.deepEqual(await page.evaluate(() => sent), ['centered']);
  });

  await t.test('A temporary overlay that disappears during the click only opens one editor', async () => {
    const target = await load(comment('temporary') + overlay('loading'));
    await page.evaluate(() => { setTimeout(() => document.querySelector('[role=dialog]').remove(), 320); });
    assert.equal(await adapter.replyToComment(page, postUrl, target, 'OK', opts), true);
    assert.deepEqual(await page.evaluate(() => [opened, sent]), [['temporary'], ['temporary']]);
  });
});

test('Only a blocked notification becomes eligible again after a cooldown', async () => {
  let now = 1000;
  let attempts = 0;
  const watcher = new RealtimeWatcher({
    now: () => now,
    store: { hasReplied: () => false },
    workflows: {
      async handleRealtimeCommentNotification() {
        attempts++;
        return attempts === 1 ? { replied: 0, retryable: true } : { replied: 1 };
      },
    },
  });
  const notice = { href: postUrl + '?comment_id=45&notif_t=group_comment' };
  assert.equal(watcher._dispatchRealtimeNotif('nick', notice), true);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(watcher._dispatchRealtimeNotif('nick', notice), false);
  now += 61_000;
  assert.equal(watcher._dispatchRealtimeNotif('nick', notice), true);
  await new Promise(resolve => setImmediate(resolve));
  now += 61_000;
  assert.equal(watcher._dispatchRealtimeNotif('nick', notice), false);
  assert.equal(attempts, 2);
});
