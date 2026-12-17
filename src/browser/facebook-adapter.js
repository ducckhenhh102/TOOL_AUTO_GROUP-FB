import { normalizeGroupUrl, normalizeProfileUrl, normalizeText } from '../core/normalize.js';
import { isOwnPostCommentNotification } from '../core/rules.js';
import { CheckpointError } from './browser-manager.js';
import { FB_SELECTORS } from './selectors.js';

async function firstVisible(root, selectors, timeout = 2500) {
  for (const sel of selectors) {
    const loc = root.locator(sel).first();
    try {
      if (await loc.isVisible({ timeout })) {
        return loc;
      }
    } catch {
      // try next selector
    }
  }
  return null;
}

function isLocalFixture(page) {
  return /^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?\//i.test(page.url());
}

async function humanPause(page, minMs, maxMs) {
  if (isLocalFixture(page)) return;
  const ms = Math.round(minMs + Math.random() * (maxMs - minMs));
  await page.waitForTimeout(ms);
}

async function humanScroll(page) {
  if (isLocalFixture(page)) return;
  const delta = Math.round(120 + Math.random() * 260);
  await page.mouse.wheel(0, delta).catch(() => {});
  await humanPause(page, 600, 1400);
}

async function humanType(page, locator, text) {
  await locator.click();
  if (isLocalFixture(page)) {
    await locator.fill(text);
    return;
  }
  const lines = String(text || '').split('\n');
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    for (const ch of line) {
      const delay = Math.round(35 + Math.random() * 55);
      await page.keyboard.type(ch, { delay });
    }
    if (i < lines.length - 1) {
      await page.keyboard.down('Shift');
      await page.keyboard.press('Enter');
      await page.keyboard.up('Shift');
      await humanPause(page, 160, 380);
    }
  }
}

/**
 * Verifies the Facebook page is not gated by login, checkpoint, or CAPTCHA.
 * @param {import('playwright-core').Page} page
 */
export async function assertAuthenticated(page) {
  const url = page.url();
  if (/\/checkpoint/i.test(url)) {
    throw new CheckpointError('Facebook yêu cầu kiểm tra bảo mật (checkpoint)', 'CHECKPOINT');
  }
  if (/\/login/i.test(url)) {
    throw new CheckpointError('Tài khoản Facebook đã bị đăng xuất', 'LOGGED_OUT');
  }

  for (const sel of FB_SELECTORS.loginForm) {
    const count = await page.locator(sel).count().catch(() => 0);
    if (count > 0) {
      throw new CheckpointError('Tài khoản Facebook chưa đăng nhập hoặc đã hết phiên', 'LOGGED_OUT');
    }
  }

  const bodyText = await page.locator('body').innerText().catch(() => '');
  const isGroupFeedOrPost = /\/groups\//i.test(url);
  if (!isGroupFeedOrPost && FB_SELECTORS.checkpointTextRe.test(bodyText)) {
    throw new CheckpointError('Phát hiện màn hình xác minh / CAPTCHA của Facebook', 'CHECKPOINT');
  }
}

/**
 * Encapsulates Facebook DOM interactions behind a single replaceable adapter.
 */
export class FacebookAdapter {
  /**
   * @param {import('./browser-manager.js').BrowserManager} browserManager
   */
  constructor(browserManager) {
    this.browserManager = browserManager;
  }

  async detectProfileIdentity(page) {
    const identity = await page.evaluate(() => {
      const RESERVED = new Set([
        'friends', 'groups', 'watch', 'marketplace', 'gaming', 'notifications', 'messages',
        'bookmarks', 'menu', 'home', 'memories', 'saved', 'events', 'pages', 'feeds',
        'reel', 'reels', 'stories', 'me', 'settings', 'help', 'login', 'checkpoint',
      ]);
      const links = Array.from(document.querySelectorAll('a[href]'));
      for (const a of links) {
        const rawHref = a.getAttribute('href') || '';
        let resolved;
        try {
          resolved = new URL(rawHref, location.href);
        } catch {
          continue;
        }
        const href = resolved.toString();
        const label = (a.getAttribute('aria-label') || a.innerText || '').trim();
        if (!label) continue;
        if (/profile\.php\?id=\d+/i.test(href)) {
          return { href, label };
        }
        const m = resolved.pathname.match(/^\/([a-z0-9.]+)\/?$/i);
        if (m && !RESERVED.has(m[1].toLowerCase()) && /facebook\.com$/i.test(resolved.hostname)) {
          return { href, label };
        }
      }
      return { href: '', label: '' };
    });
    return {
      fbProfileName: identity.label || '',
      fbProfileUrl: normalizeProfileUrl(identity.href) || '',
    };
  }

  async checkSession(accountId, headless = false) {
    try {
      return await this.browserManager.withAccountPage(accountId, { headless }, async (page) => {
        await page.goto('https://www.facebook.com/', { waitUntil: 'domcontentloaded' });
        await page.waitForTimeout(1200);
        await assertAuthenticated(page);
        const identity = await this.detectProfileIdentity(page);
        return { ok: true, ...identity };
      });
    } catch (err) {
      return {
        ok: false,
        errorCode: err.code || 'ERROR',
        message: err.message,
      };
    }
  }

  async _attachPostImages(page, imagePaths) {
    if (!Array.isArray(imagePaths) || imagePaths.length === 0) return;
    const dialog = page.locator('[role="dialog"]').first();
    let attached = false;

    const directInput = dialog.locator('input[type="file"][accept*="image"], input[type="file"]').first();
    if ((await directInput.count().catch(() => 0)) > 0) {
      await directInput.setInputFiles(imagePaths);
      attached = true;
    } else {
      const photoBtn = await firstVisible(page, FB_SELECTORS.postPhotoButton, 2000);
      if (photoBtn) {
        const [chooser] = await Promise.all([
          page.waitForEvent('filechooser', { timeout: 3500 }).catch(() => null),
          photoBtn.click().catch(() => {}),
        ]);
        if (chooser) {
          await chooser.setFiles(imagePaths);
          attached = true;
        } else {
          await page.waitForTimeout(400);
          const lateInput = dialog.locator('input[type="file"][accept*="image"], input[type="file"]').first();
          if ((await lateInput.count().catch(() => 0)) > 0) {
            await lateInput.setInputFiles(imagePaths);
            attached = true;
          }
        }
      }
    }

    if (attached) {
      await dialog
        .locator('img[src^="blob:"], img[src*="scontent"], [aria-label*="Xóa"], [aria-label*="Gỡ"], [aria-label*="Remove"]')
        .first()
        .waitFor({ state: 'visible', timeout: isLocalFixture(page) ? 1500 : 12_000 })
        .catch(() => {});
      await humanPause(page, 1200, 2600);
    }
  }

  async _attachCommentImage(page, box, imagePath) {
    if (!imagePath) return false;
    const form = box.locator('xpath=ancestor::form[1]');
    const container = (await form.count().catch(() => 0)) > 0 ? form.first() : box.locator('xpath=ancestor::div[3]').first();
    let attached = false;

    const directInput = container.locator('input[type="file"][accept*="image"], input[type="file"]').first();
    if ((await directInput.count().catch(() => 0)) > 0) {
      await directInput.setInputFiles(imagePath);
      attached = true;
    } else {
      const photoBtn = await firstVisible(container, FB_SELECTORS.commentPhotoButton, 1500);
      if (photoBtn) {
        const [chooser] = await Promise.all([
          page.waitForEvent('filechooser', { timeout: 3500 }).catch(() => null),
          photoBtn.click().catch(() => {}),
        ]);
        if (chooser) {
          await chooser.setFiles(imagePath);
          attached = true;
        } else {
          await page.waitForTimeout(400);
          const lateInput = container.locator('input[type="file"]').first();
          if ((await lateInput.count().catch(() => 0)) > 0) {
            await lateInput.setInputFiles(imagePath);
            attached = true;
          }
        }
      }
    }

    if (attached) {
      await container
        .locator('img[src^="blob:"], img[src*="scontent"], [aria-label*="Gỡ"], [aria-label*="Remove"]')
        .first()
        .waitFor({ state: 'visible', timeout: isLocalFixture(page) ? 1500 : 10_000 })
        .catch(() => {});
      await humanPause(page, 1000, 2200);
    }
    return attached;
  }

  async postDiscussionToGroup(page, groupUrl, text, { imagePaths = [] } = {}) {
    let capturedPostUrl = '';
    const onResponse = async (res) => {
      try {
        const u = res.url();
        if (u.includes('/api/graphql') && res.status() === 200) {
          const body = await res.text();
          const match = body.match(/"permalink_url"\s*:\s*"([^"]+)"/);
          if (match && match[1]) {
            capturedPostUrl = match[1].replace(/\\\//g, '/');
          }
        }
      } catch {
        // ignore non-text responses
      }
    };
    try {
      await page.goto(groupUrl, { waitUntil: 'domcontentloaded' });
      await page.waitForTimeout(500);
      await assertAuthenticated(page);
      await humanPause(page, 1500, 3200);
      await humanScroll(page);

      const discussionTab = await firstVisible(page, FB_SELECTORS.startDiscussionTab, 1200);
      if (discussionTab) {
        await discussionTab.click();
        await page.waitForTimeout(400);
      }

      const composerBtn = await firstVisible(page, FB_SELECTORS.composerTrigger, 2000);
      if (!composerBtn) {
        const hasBuySell = await firstVisible(page, FB_SELECTORS.buySellTab, 800);
        if (hasBuySell && !discussionTab) {
          return {
            status: 'SKIPPED_NO_DISCUSSION',
            reason: 'Nhóm không hỗ trợ đăng bài thảo luận chữ',
          };
        }
        throw new Error('Không tìm thấy khung đăng bài trong nhóm');
      }

      await composerBtn.click();
      await page.waitForTimeout(400);

      const textbox = await firstVisible(page, FB_SELECTORS.composerTextbox, 4000);
      if (!textbox) {
        throw new Error('Không mở được ô nhập nội dung bài viết');
      }
      if (String(text || '').trim()) {
        await humanType(page, textbox, text);
        await humanPause(page, 600, 1400);
      }
      if (imagePaths.length > 0) {
        await this._attachPostImages(page, imagePaths);
      }
      await humanPause(page, 500, 1200);

      const submitBtn = await firstVisible(page, FB_SELECTORS.postSubmitButton, 3000);
      if (!submitBtn) {
        throw new Error('Không tìm thấy nút Đăng bài');
      }
      page.on('response', onResponse);
      await submitBtn.click();
      await page.waitForTimeout(1200);
      await humanPause(page, 2500, 4500);

      const bodyText = await page.locator('body').innerText().catch(() => '');
      if (FB_SELECTORS.pendingApprovalRe.test(bodyText)) {
        return {
          status: 'PENDING_APPROVAL',
          reason: 'Bài viết đang chờ quản trị viên phê duyệt',
        };
      }

      if (!capturedPostUrl) {
        const groupSlug = (normalizeGroupUrl(groupUrl) || groupUrl).split('/groups/')[1] || '';
        const foundHref = await page.evaluate((slug) => {
          const links = Array.from(document.querySelectorAll('a[href*="/posts/"], a[href*="permalink"]'));
          for (const a of links) {
            const href = a.getAttribute('href') || '';
            if (!slug || href.includes(slug)) {
              return href;
            }
          }
          return '';
        }, groupSlug);
        if (foundHref) {
          capturedPostUrl = new URL(foundHref, page.url()).toString();
        }
      }

      return {
        status: 'TRACKED',
        postUrl: capturedPostUrl || '',
      };
    } finally {
      page.off('response', onResponse);
    }
  }

  async scanNotifications(page, baseUrl = 'https://www.facebook.com') {
    if (!page.url().includes('/notifications')) {
      await page.goto(`${baseUrl}/notifications`, { waitUntil: 'domcontentloaded' });
      await page.waitForTimeout(isLocalFixture(page) ? 300 : 3500);
    }
    await assertAuthenticated(page);

    const items = await page.evaluate(() => {
      const links = Array.from(document.querySelectorAll('a[href]'));
      return links
        .map((a) => ({
          href: a.getAttribute('href') || '',
          text: (a.innerText || '').trim(),
        }))
        .filter(
          (item) =>
            item.href &&
            item.text &&
            (item.href.includes('/groups/') || item.href.includes('posts/') || item.href.includes('permalink'))
        );
    });

    const commentNotifications = [];
    const approvalNotifications = [];
    const seenHrefs = new Set();
    for (const item of items) {
      const fullHref = new URL(item.href, page.url()).toString();
      if (seenHrefs.has(fullHref)) continue;
      seenHrefs.add(fullHref);

      if (FB_SELECTORS.notifApprovalRe.test(item.text)) {
        approvalNotifications.push({ href: fullHref, text: item.text });
      } else if (isOwnPostCommentNotification(fullHref, item.text)) {
        commentNotifications.push({ href: fullHref, text: item.text });
      }
    }
    return { commentNotifications, approvalNotifications };
  }

  async enableFastReplyMode(page) {
    if (!page || typeof page.route !== 'function') return;
    await page
      .route('**/*', (route) => {
        const req = route.request();
        const type = req.resourceType();
        if (
          (type === 'image' || type === 'media' || type === 'font') &&
          !/^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?\//i.test(req.url())
        ) {
          return route.abort();
        }
        return route.continue();
      })
      .catch(() => {});
  }

  async extractPostComments(page, postUrl, { fast = false } = {}) {
    await page.goto(postUrl, { waitUntil: 'domcontentloaded' });
    if (isLocalFixture(page)) {
      await page.waitForTimeout(250);
    } else {
      await page
        .waitForSelector(
          '[role="article"][aria-label*="Bình luận"], [role="article"][aria-label*="Comment by"], a[href*="comment_id="]',
          { timeout: fast ? 4000 : 5000 }
        )
        .catch(() => {});
    }
    await assertAuthenticated(page);
    if (!fast) {
      await humanScroll(page);
      const filterBtn = await firstVisible(page, FB_SELECTORS.commentFilterButton, 1200);
      if (filterBtn) {
        await filterBtn.click().catch(() => {});
        const allOpt = await firstVisible(page, FB_SELECTORS.allCommentsOption, 1200);
        if (allOpt) await allOpt.click().catch(() => {});
        await page.waitForTimeout(isLocalFixture(page) ? 200 : 1200);
      }
    }

    return page.evaluate(() => {
      const allArticles = Array.from(document.querySelectorAll('[role="article"]'));
      const topLevelByAria = allArticles.filter((el) =>
        /^(bình luận dưới tên|bình luận của|comment by)/i.test(el.getAttribute('aria-label') || '')
      );
      const commentEls =
        topLevelByAria.length > 0
          ? topLevelByAria
          : allArticles
              .filter((el) => !el.querySelector('[data-testid="comment-box-main"]'))
              .filter((el) => !/^(phản hồi của|phản hồi dưới tên|trả lời của|reply by)/i.test(el.getAttribute('aria-label') || ''))
              .filter((el) => !el.querySelector('[role="article"]'));

      const seenIds = new Set();
      const results = [];
      for (const el of commentEls) {
        let cid = el.getAttribute('data-comment-id') || '';
        if (!cid) {
          const cidLink = el.querySelector('a[href*="comment_id="]');
          if (cidLink) {
            try {
              const u = new URL(cidLink.getAttribute('href'), location.href);
              cid = u.searchParams.get('comment_id') || '';
            } catch {
              // ignore
            }
          }
        }
        if (cid && seenIds.has(cid)) continue;
        if (cid) seenIds.add(cid);

        const links = Array.from(el.querySelectorAll('a[href]'));
        const authorLink = links.find((a) => {
          const h = a.getAttribute('href') || '';
          const t = (a.innerText || '').trim();
          return t && !h.includes('comment_id=');
        });
        const authorName = (authorLink?.innerText || '').trim();
        const rawHref = authorLink?.getAttribute('href') || '';
        let authorUrl = rawHref;
        try {
          if (rawHref) authorUrl = new URL(rawHref, location.href).toString();
        } catch {
          // keep rawHref
        }

        let text = '';
        const explicitText = el.querySelector('[data-comment-text]');
        if (explicitText) {
          text = (explicitText.innerText || '').trim();
        } else {
          const dirNodes = Array.from(el.querySelectorAll('[dir="auto"]'))
            .map((n) => (n.innerText || '').trim())
            .filter((t) => t && t !== authorName);
          text = dirNodes.join(' ').trim();
        }

        const nestedCount = el.querySelectorAll('[role="article"]').length;
        if (authorName || text) {
          results.push({
            commentId: cid,
            authorName,
            authorUrl,
            text,
            alreadyRepliedInDom: nestedCount > 0,
          });
        }
      }
      return results;
    });
  }

  async replyToComment(page, postUrl, targetComment, replyText, { fast = false, alreadyOnPage = false, imagePaths = [] } = {}) {
    if (!alreadyOnPage && !page.url().includes(postUrl)) {
      await page.goto(postUrl, { waitUntil: 'domcontentloaded' });
      if (isLocalFixture(page)) {
        await page.waitForTimeout(250);
      } else {
        await page
          .waitForSelector(
            '[role="article"][aria-label*="Bình luận"], [role="article"][aria-label*="Comment by"], a[href*="comment_id="]',
            { timeout: 4000 }
          )
          .catch(() => {});
      }
    }
    await assertAuthenticated(page);

    const articles = page.locator(FB_SELECTORS.commentArticle);
    const count = await articles.count();
    for (let i = 0; i < count; i++) {
      const art = articles.nth(i);
      if (!(await art.isVisible({ timeout: 300 }).catch(() => false))) continue;
      const aria = (await art.getAttribute('aria-label').catch(() => '')) || '';
      if (/^(phản hồi của|phản hồi dưới tên|trả lời của|reply by)/i.test(aria)) continue;
      const hasInnerCommentAria = await art
        .locator('[role="article"][aria-label*="Bình luận"], [role="article"][aria-label*="Comment by"]')
        .count()
        .catch(() => 0);
      if (hasInnerCommentAria > 0) continue;

      const cidAttr = (await art.getAttribute('data-comment-id').catch(() => '')) || '';
      const hasCidLink = targetComment.commentId
        ? (await art.locator(`a[href*="comment_id=${targetComment.commentId}"]`).count().catch(() => 0)) > 0
        : false;
      const fullText = normalizeText(await art.innerText().catch(() => ''));
      const matched =
        (targetComment.commentId && (cidAttr === targetComment.commentId || hasCidLink)) ||
        (fullText.includes(normalizeText(targetComment.authorName)) &&
          fullText.includes(normalizeText(targetComment.text).slice(0, 24)));

      if (!matched) continue;

      const replyBtn = await firstVisible(art, FB_SELECTORS.replyButton, 1000);
      if (!replyBtn) continue;
      await replyBtn.click();
      await page.waitForTimeout(fast ? 150 : 400);

      // Check focused textbox FIRST (Facebook focuses the newly opened reply box immediately)
      let box = page.locator('[role="textbox"][contenteditable="true"]:focus').first();
      if (!(await box.isVisible({ timeout: 250 }).catch(() => false))) {
        box = art.locator('[role="textbox"][contenteditable="true"]').first();
      }
      if (!(await box.isVisible({ timeout: 250 }).catch(() => false))) {
        box = art.locator('..').locator('[role="textbox"][contenteditable="true"]').first();
      }
      if (!(await box.isVisible({ timeout: 300 }).catch(() => false))) {
        box = page
          .locator(
            '[role="textbox"][aria-label*="Trả lời"], [role="textbox"][aria-label*="Phản hồi"], [role="textbox"][aria-label*="Reply"]'
          )
          .last();
      }

      await box.waitFor({ state: 'visible', timeout: 2500 });
      await humanPause(page, 800, 1800);
      if (imagePaths.length > 0) {
        await this._attachCommentImage(page, box, imagePaths[0]);
      }
      if (String(replyText || '').trim()) {
        await humanType(page, box, replyText);
      } else {
        await box.click();
      }
      await humanPause(page, 450, 1000);

      const sendBtn = art.locator('button:has-text("Gửi"), button:has-text("Send"), [aria-label="Gửi"]').first();
      if (await sendBtn.isVisible({ timeout: 200 }).catch(() => false)) {
        await sendBtn.click();
      } else {
        await box.press('Enter');
      }
      await page.waitForTimeout(isLocalFixture(page) ? 200 : 800);
      await humanPause(page, 1200, 2400);
      return true;
    }
    return false;
  }

  async bumpPost(page, postUrl, bumpText, { imagePaths = [] } = {}) {
    await page.goto(postUrl, { waitUntil: 'domcontentloaded' });
    await page.waitForTimeout(isLocalFixture(page) ? 300 : 3000);
    await assertAuthenticated(page);

    await humanScroll(page);
    const box = await firstVisible(page, FB_SELECTORS.mainCommentBox, 4000);
    if (!box) return false;

    await humanPause(page, 800, 1800);
    if (imagePaths.length > 0) {
      await this._attachCommentImage(page, box, imagePaths[0]);
    }
    if (String(bumpText || '').trim()) {
      await humanType(page, box, bumpText);
    } else {
      await box.click();
    }
    await humanPause(page, 600, 1300);

    const sendBtn = page
      .locator(
        '[data-testid="comment-box-main"] button:has-text("Gửi"), [data-testid="comment-box-main"] button:has-text("Send"), [aria-label="Bình luận"][role="button"]'
      )
      .first();
    if (await sendBtn.isVisible({ timeout: 800 }).catch(() => false)) {
      await sendBtn.click();
    } else {
      await box.press('Enter');
    }
    await page.waitForTimeout(isLocalFixture(page) ? 400 : 1200);
    await humanPause(page, 1800, 3500);
    return true;
  }

  async scanJoinedGroups(page, baseUrl = 'https://www.facebook.com') {
    await page.goto(`${baseUrl}/groups/joins/`, { waitUntil: 'domcontentloaded' });
    await page.waitForTimeout(800);
    await assertAuthenticated(page);

    if (!isLocalFixture(page)) {
      await humanPause(page, 1200, 2200);
      let prevCount = 0;
      for (let i = 0; i < 8; i++) {
        await page.evaluate(() => window.scrollBy(0, 900)).catch(() => {});
        await humanPause(page, 900, 1600);
        const curCount = await page.locator('a[href*="/groups/"]').count().catch(() => 0);
        if (i >= 2 && curCount === prevCount) break;
        prevCount = curCount;
      }
    }

    const rawItems = await page.evaluate(() => {
      const root = document.querySelector('[role="main"]') || document.body;
      const links = Array.from(root.querySelectorAll('a[href*="/groups/"]'));
      return links.map((a) => {
        const rawHref = a.getAttribute('href') || '';
        const text = (a.innerText || a.getAttribute('aria-label') || '').trim();
        return { rawHref, text };
      });
    });

    const RESERVED_SLUGS = new Set([
      'feed',
      'discover',
      'joins',
      'notifications',
      'create',
      'search',
      'categories',
      'your_groups',
    ]);
    const GENERIC_LABELS = /^(xem nhóm|view group|truy cập nhóm|visit group|đã tham gia|joined|mở nhóm)$/i;

    const map = new Map();
    for (const item of rawItems) {
      let href = item.rawHref;
      if (href.startsWith('/')) href = `https://www.facebook.com${href}`;
      const canonical = normalizeGroupUrl(href);
      if (!canonical) continue;
      const slug = canonical.split('/groups/')[1]?.toLowerCase() || '';
      if (!slug || RESERVED_SLUGS.has(slug)) continue;

      const rawFirstLine = item.text
        .split(/\r?\n/)
        .map((s) => s.trim())
        .find((s) => s && !GENERIC_LABELS.test(s));
      const firstLine = rawFirstLine
        ? rawFirstLine.replace(/\s*(hoạt động gần nhất|lần hoạt động gần nhất|last active).*$/i, '').trim()
        : '';

      if (!map.has(canonical)) {
        map.set(canonical, { url: canonical, name: firstLine || slug });
      } else if (firstLine) {
        const existing = map.get(canonical);
        if (existing.name === slug || GENERIC_LABELS.test(existing.name)) {
          existing.name = firstLine;
        }
      }
    }

    return Array.from(map.values());
  }
}
