import test from 'node:test';
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';
import { FacebookAdapter } from '../src/browser/facebook-adapter.js';
import { shouldReplyToComment } from '../src/core/rules.js';

const url = 'http://127.0.0.1/groups/g/posts/456';
const owner = { fbProfileName: 'Owner', fbProfileUrl: 'https://www.facebook.com/profile.php?id=1234' };
const adapter = new FacebookAdapter({});
const box = id => `<div contenteditable="true" role="textbox" aria-label="Trả lời Guest" id="${id}" hidden
    onkeydown="if(event.key==='Enter') {event.preventDefault(); sent.push(this.id)}"></div>`;
const comment = (inside = '', other = '') => `<div role="article" aria-label="Bình luận của Guest">
    <a href="https://www.facebook.com/groups/g/user/4567/">Guest</a>
    <a href="/groups/g/posts/456/?comment_id=200">2m</a><div dir="auto">Giá?</div>
    <div role="button" onclick="setTimeout(()=>{const el=document.getElementById('reply');el.hidden=false;el.focus()},650)">Trả lời</div>
    ${inside}${other}</div>`;
const opts = { fast: true, alreadyOnPage: true };

test('Reply composer and nested responses on an exact saved post', async t => {
  const browser = await chromium.launch({ channel: 'chrome', headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage({ offline: true, serviceWorkers: 'block' });
  await page.route('**/*', route => route.fulfill({ contentType: 'text/html', body: '<main></main>' }));
  await page.goto(url);
  async function load(html) {
    await page.setContent('<script>window.sent=[]</script><main role="main">' + html + '</main>');
    const rows = await adapter.extractPostComments(page, url, opts);
    assert.equal(rows.length, 1);
    return rows[0];
  }

  await t.test('Reads the actual author past online status, ignoring a mention and nested reply', async () => {
    const target = await load(`<div role="article" aria-label="Bình luận dưới tên Shop An vào 3 phút trước">
      <a href="https://www.facebook.com/groups/g/user/1234/">Chỉ báo trạng thái online<br>Đang hoạt động</a>
      <a href="https://www.facebook.com/groups/g/user/1234/">Shop An</a>
      <div dir="auto"><strong><a href="https://www.facebook.com/guest">Guest</a></strong> ơi</div>
      <a href="/groups/g/posts/456/?comment_id=201">3m</a>
      <div role="article" aria-label="Phản hồi bình luận của Shop An dưới tên Guest vào 1 phút trước">
        <a href="https://www.facebook.com/guest">Chỉ báo trạng thái online</a>
        <a href="/groups/g/posts/456/?comment_id=201&reply_comment_id=301">1m</a>
      </div></div>`);
    assert.equal(target.authorName, 'Shop An');
    assert.match(target.authorUrl, /user\/1234/);
    assert.equal(target.replyAuthors[0].authorName, 'Guest');
    assert.equal(shouldReplyToComment(target, 'p', [{ fbProfileName: 'Shop An', fbProfileUrl: '/shop.an' }], new Set()).reason, 'own_account');
  });

  await t.test('Does not promote a reply to a top level comment when no parent is visible', async () => {
    await page.setContent(`<div role="article" aria-label="Phản hồi bình luận của Guest dưới tên Owner vào 5 phút trước">
      <a href="/owner">Owner</a><div dir="auto">Hi</div>
      <a href="/groups/g/posts/456/?comment_id=200&reply_comment_id=303">5m</a></div>`);
    assert.deepEqual(await adapter.extractPostComments(page, url, opts), []);
  });

  await t.test('Cancels the send if Facebook reveals the owner after the editor opens', async () => {
    const target = await load(comment(box('reply')));
    await page.evaluate(() => {
      document.querySelector('#reply').addEventListener('input', () => {
        const article = document.querySelector('[role="article"]');
        article.setAttribute('aria-label', 'Bình luận dưới tên Owner vào 1 phút trước');
        const author = article.querySelector('a');
        author.href = 'https://www.facebook.com/groups/g/user/1234/';
        author.innerText = 'Owner';
      });
    });
    const canReply = current => !current || shouldReplyToComment(current, 'p', [owner], new Set()).reply;
    assert.equal(await adapter.replyToComment(page, url, target, 'Thanks', { ...opts, canReply }), false);
    assert.deepEqual(await page.evaluate(() => sent), []);
  });

  await t.test('Uses the saved post header to recognize the owner even under a different display name', async () => {
    const target = await load(`<div role="article">
      <h3><a href="https://www.facebook.com/groups/g/user/1234/">Shop An</a></h3>
      <a href="/groups/g/posts/456/">2h</a>
      <div role="article" aria-label="Bình luận dưới tên An vào 3 phút trước">
        <a href="https://www.facebook.com/groups/g/user/1234/">An</a>
        <div dir="auto">up</div><a href="/groups/g/posts/456/?comment_id=202">3m</a>
      </div></div>`);
    const account = { fbProfileName: 'Shop An', fbProfileUrl: '/shop.an' };
    assert.equal(shouldReplyToComment(target, 'p', [account], new Set()).reason, 'own_account');
    assert.equal(shouldReplyToComment({ ...target, authorUrl: '/groups/g/user/9999/', authorName: 'Shop An' },
      'p', [account], new Set()).reply, true);
  });

  await t.test('Waits for a delayed editor inside a customer comment', async () => {
    const target = await load(comment(box('reply')));
    assert.equal(await adapter.replyToComment(page, url, target, 'Thanks', opts), true);
    assert.deepEqual(await page.evaluate(() => sent), ['reply']);
  });

  await t.test('Waits for the focused reply form beside a wrapped sibling comment', async () => {
    const target = await load(`<section><div><div>${comment()}</div></div>
      <div><form>${box('reply')}</form></div></section>
      <div contenteditable="true" role="textbox" aria-label="Bình luận"></div>`);
    assert.equal(await adapter.replyToComment(page, url, target, 'Thanks', opts), true);
    assert.deepEqual(await page.evaluate(() => sent), ['reply']);
  });

  await t.test('Rejects focus inside a different post, and reports why it could not send', async () => {
    const target = await load(comment() + `<div role="article"><a href="/groups/g/posts/789/">Other</a>${box('reply')}</div>`);
    let reason = '';
    assert.equal(await adapter.replyToComment(page, url, target, 'Thanks', { ...opts, onBlocked: why => reason = why }), false);
    assert.deepEqual(await page.evaluate(() => sent), []);
    assert.ok(reason);
  });

  await t.test('A reply from another visitor does not count as an owner reply', async () => {
    for (const [id, expected] of [['9999', true], ['1234', false]]) {
      const nested = `<div role="article" aria-label="Phản hồi của Visitor">
        <a href="https://www.facebook.com/groups/g/user/${id}/">Visitor</a><div dir="auto">Other text</div></div>`;
      const target = await load(comment('', nested));
      assert.equal(shouldReplyToComment(target, 'p1', [owner], new Set()).reply, expected);
      assert.equal(target.text, 'Giá?');
    }
  });

  await t.test('Locates a missing notified comment using only the saved post and comment ID', async () => {
    await page.route(url + '*', route => {
      const cid = new URL(route.request().url()).searchParams.get('comment_id');
      return route.fulfill({ contentType: 'text/html; charset=utf-8', body: cid === '200' ? comment() : '<main></main>' });
    });
    const result = await adapter.extractPostComments(page, url, { fast: true, notificationId: '200' });
    assert.deepEqual(result.map(c => c.commentId), ['200']);
    assert.equal(page.url(), url + '?comment_id=200');
  });
});
