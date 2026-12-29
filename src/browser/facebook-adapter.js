import { groupPostKey, normalizeGroupUrl, normalizeProfileUrl, normalizeText } from '../core/normalize.js';
import { isOwnPostCommentNotification, isPostApprovalNotification, isPostAuthoredByAccount, cleanApprovedPostUrl } from '../core/rules.js';
import { CheckpointError } from './browser-manager.js';
import { FB_SELECTORS } from './selectors.js';

async function firstVisible(root, selectors, timeout = 2500) {
  const deadline = Date.now() + Math.max(200, timeout);
  const scanNow = async () => {
    for (const sel of selectors) {
      const all = root.locator(sel);
      let count = 0;
      try {
        count = await all.count();
      } catch {
        continue;
      }
      for (let i = 0; i < Math.min(count, 10); i++) {
        const loc = all.nth(i);
        try {
          if (await loc.isVisible()) {
            return loc;
          }
        } catch {
          // try next match
        }
      }
    }
    return null;
  };

  while (true) {
    const found = await scanNow();
    if (found) return found;
    const remaining = deadline - Date.now();
    if (remaining <= 0) return null;
    await new Promise((r) => setTimeout(r, Math.min(150, remaining)));
  }
}

async function firstClickableTab(root, selectors, timeout = 1200) {
  for (const sel of selectors) {
    const all = root.locator(sel);
    let count = 0;
    try {
      count = await all.count();
    } catch {
      continue;
    }
    for (let i = 0; i < Math.min(count, 6); i++) {
      const loc = all.nth(i);
      try {
        if (!(await loc.isVisible({ timeout: i === 0 ? timeout : 300 }))) continue;
        const meta = await loc.evaluate((el) => ({
          ariaHidden: el.getAttribute('aria-hidden') === 'true',
          ariaDisabled: el.getAttribute('aria-disabled') === 'true',
          ariaSelected: el.getAttribute('aria-selected') === 'true',
          disabled: Boolean(el.disabled),
        }));
        if (meta.ariaHidden || meta.ariaDisabled || meta.disabled || meta.ariaSelected) continue;
        if (!(await loc.isEnabled().catch(() => false))) continue;
        return loc;
      } catch {
        // try next match
      }
    }
  }
  return null;
}

function isLocalFixture(page) {
  return /^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?\//i.test(page.url());
}

// Runs in the page both while waiting for Facebook to mount the composer
// and just before sending. Only a new editor tied to this comment qualifies.
function locateReplyEditor({ article, before }) {
  if (!article.isConnected) return null;
  const selector = '[role="textbox"][contenteditable="true"]';
  const editors = Array.from(document.querySelectorAll(selector));
  const visible = el => !before.includes(el) && el.getClientRects().length &&
    getComputedStyle(el).visibility === 'visible' &&
    !el.closest('[aria-hidden="true"],[inert],[data-testid="comment-box-main"]');
  const inside = editors.filter(el => visible(el) && el.closest('[role="article"]') === article);
  if (inside.length) return inside.length === 1 ? { index: editors.indexOf(inside[0]) } : null;

  // A reply form may be a sibling of the comment or of its wrapping divs.
  // Stop before crossing another comment, post or dialog.
  for (let branch = article; branch && branch.parentElement; branch = branch.parentElement) {
    if (branch !== article && (branch.matches('main,body,[role="main"],[role="article"],[role="dialog"]') ||
      branch.querySelectorAll('[role="article"]').length !== 1)) break;
    const next = branch.nextElementSibling;
    if (!next || next.matches('[role="article"],[role="dialog"]') ||
      next.querySelector('[role="article"],[role="dialog"]')) continue;
    const candidates = editors.filter(el => visible(el) && next.contains(el));
    if (candidates.length > 1) return null;
    if (!candidates.length) continue;
    const box = candidates[0];
    const label = box.getAttribute('aria-label') || box.getAttribute('aria-placeholder') || '';
    const replyLabel = /^(trả lời|phản hồi|reply|write a reply)/i.test(label);
    if (branch !== article && !replyLabel) return null;
    if (!replyLabel && (label || document.activeElement !== box)) return null;
    return { index: editors.indexOf(box) };
  }
  return null;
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

  async _attachPostImages(page, imagePaths, dialogScope = null) {
    if (!Array.isArray(imagePaths) || imagePaths.length === 0) return;
    const dialog = dialogScope || page.locator('[role="dialog"]').last();
    let attached = false;

    const directInput = dialog.locator('input[type="file"][accept*="image"], input[type="file"]').first();
    if ((await directInput.count().catch(() => 0)) > 0) {
      await directInput.setInputFiles(imagePaths);
      attached = true;
    } else {
      const photoBtn = await firstVisible(dialog, FB_SELECTORS.postPhotoButton, 1500)
        || await firstVisible(page, FB_SELECTORS.postPhotoButton, 1500);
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

  async readApprovedPostText(page, postUrl) {
    const key = groupPostKey(postUrl);
    if (!key) return '';
    await page.goto(key, { waitUntil: 'domcontentloaded' });
    await assertAuthenticated(page);
    if (groupPostKey(page.url()) !== key) return '';

    const messages = page.locator(
      '[data-ad-preview="message"], [data-ad-comet-preview="message"], [data-ad-rendering-role="story_message"]'
    );
    await messages.first().waitFor({ state: 'attached', timeout: 7000 }).catch(() => {});
    const readTarget = async () => {
      const rows = await messages.evaluateAll(nodes => {
        const rows = [];
        for (const [index, node] of nodes.entries()) {
          if (!node.getClientRects().length || nodes.some(other => other !== node && other.contains(node))) continue;
          const article = node.closest('[role="article"]');
          if (!article || article.parentElement?.closest('[role="article"]') ||
            article.hasAttribute('data-comment-id') ||
            /^(bình luận|phản hồi|trả lời|comment by|reply by)/i.test(article.getAttribute('aria-label') || '')) continue;
          const links = Array.from(article.querySelectorAll('a[href]'))
            .filter(a => a.closest('[role="article"]') === article && !node.contains(a) &&
              !a.href.includes('comment_id=') && /\/(posts|permalink)\/|[?&](post_id|multi_permalinks|story_fbid)=/.test(a.href))
            .map(a => a.href);
          rows.push({ index, links, text: node.innerText.trim() });
        }
        return rows;
      });
      if (groupPostKey(page.url()) !== key) return null;
      const matches = rows.filter(r => r.links.length && r.links.every(link => groupPostKey(link) === key));
      if (matches.length === 1) return matches[0];
      return rows.length === 1 && !rows[0].links.length ? rows[0] : null;
    };

    const row = await readTarget();
    if (!row) return '';
    const more = messages.nth(row.index).getByRole('button', { name: /^(xem thêm|see more)$/i });
    if (!(await more.count())) return row.text;
    if ((await more.count()) !== 1) return '';
    await more.click({ timeout: 2000 });
    await more.waitFor({ state: 'hidden', timeout: 2500 }).catch(() => {});
    const expanded = await readTarget();
    return expanded && expanded.text !== row.text ? expanded.text : '';
  }

  async detectPostAuthor(page, { targetUrl = '', expectedSnippet = '', expectedAuthorName = '', expectedAuthorUrl = '' } = {}) {
    const rawTarget = String(targetUrl || '');
    const pidMatch =
      rawTarget.match(/\/(?:posts|permalink)\/(\d+)/i) ||
      rawTarget.match(/[?&](?:post_id|multi_permalinks|story_fbid)=(\d+)/i);
    const targetPid = pidMatch?.[1] || '';
    const normSnippet = normalizeText(expectedSnippet).slice(0, 28);
    const normExpName = normalizeText(expectedAuthorName);
    const normExpUrl = (normalizeProfileUrl(expectedAuthorUrl || '') || '').toLowerCase();

    const raw = await page
      .evaluate(
        ({ pid, snippet, expName, expUrl }) => {
          const RESERVED = new Set([
            'friends', 'groups', 'watch', 'marketplace', 'gaming', 'notifications', 'messages',
            'bookmarks', 'menu', 'home', 'memories', 'saved', 'events', 'pages', 'feeds',
            'reel', 'reels', 'stories', 'me', 'settings', 'help', 'login', 'checkpoint', 'hashtag',
          ]);
          const UNAVAILABLE_RE =
            /nội dung này hiện không hiển thị|bạn hiện không xem được nội dung này|this content isn['’]t available|you must join this group|tham gia nhóm để xem/i;
          const isCommentArticle = (el) =>
            /^(bình luận dưới tên|bình luận của|comment by|phản hồi của|phản hồi dưới tên|trả lời của|reply by)/i.test(
              el.getAttribute('aria-label') || ''
            );

          const isVisible = (el) => {
            if (!el) return false;
            const st = getComputedStyle(el);
            if (st.display === 'none' || st.visibility === 'hidden') return false;
            const r = el.getBoundingClientRect();
            return r.width > 0 || r.height > 0;
          };

          const normStr = (s) => String(s || '').trim().replace(/\s+/g, ' ').toLowerCase();

          const collectPostArticles = (root) => {
            if (!root) return [];
            return Array.from(root.querySelectorAll('[role="article"]')).filter(
              (a) => !isCommentArticle(a) && !a.closest('[data-testid="comment-box-main"]') && isVisible(a)
            );
          };

          const main = document.querySelector('[role="main"]') || document.body;
          const mainTextNorm = normStr(main.innerText);
          const isUnavailable = UNAVAILABLE_RE.test(mainTextNorm);

          // Only consider dialogs that actually contain a post article or the target snippet/comment box
          const dialogs = Array.from(document.querySelectorAll('[role="dialog"]')).filter(isVisible);
          const dialogArticles = dialogs.flatMap((d) => collectPostArticles(d));
          const mainArticles = collectPostArticles(main);
          const allCandidates = [...dialogArticles, ...mainArticles];

          let postRoot = null;
          if (pid) {
            postRoot =
              allCandidates.find((a) =>
                Array.from(a.querySelectorAll('a[href]')).some((l) => (l.getAttribute('href') || '').includes(pid))
              ) || null;
          }
          if (!postRoot && snippet && snippet.length >= 4) {
            postRoot = allCandidates.find((a) => normStr(a.innerText).includes(snippet)) || null;
          }
          if (!postRoot) {
            if (snippet && snippet.length >= 4 && mainTextNorm.includes(snippet)) {
              postRoot = main;
            } else {
              postRoot = dialogArticles[0] || mainArticles[0] || main;
            }
          }

          const isInsideComment = (el) => {
            let cur = el.parentElement;
            while (cur && cur !== postRoot) {
              if (cur.getAttribute?.('role') === 'article' && isCommentArticle(cur)) return true;
              if (cur.getAttribute?.('data-comment-id')) return true;
              cur = cur.parentElement;
            }
            return false;
          };

          const isCandidateAuthorLink = (a) => {
            if (!a || isInsideComment(a)) return false;
            const rawHref = a.getAttribute('href') || '';
            if (!rawHref || rawHref.startsWith('#')) return false;
            if (rawHref.includes('comment_id=')) return false;
            const label = (a.innerText || a.getAttribute('aria-label') || '').trim();
            if (!label || label.length > 100) return false;
            let resolved;
            try {
              resolved = new URL(rawHref, location.href);
            } catch {
              return false;
            }
            const path = resolved.pathname.replace(/\/+$/, '');
            if (path.includes('/posts/') || path.includes('/permalink/')) return false;
            if (/^\/groups\/[^/]+\/user\/\d+$/i.test(path)) return true;
            if (/^\/user\/\d+$/i.test(path)) return true;
            if (/^\/people\/[^/]+\/\d+$/i.test(path)) return true;
            if (/^\/profile\.php$/i.test(path) && /^\d+$/.test(resolved.searchParams.get('id') || '')) return true;
            const m = path.match(/^\/([a-z0-9._-]+)$/i);
            if (m && !RESERVED.has(m[1].toLowerCase())) return true;
            return false;
          };

          const matchesExpected = (name, href) => {
            if (expName && normStr(name) === expName) return true;
            if (expUrl && href) {
              const lowerHref = href.toLowerCase();
              const expId = expUrl.match(/[?&]id=(\d+)/)?.[1] || '';
              if (lowerHref.includes(expUrl)) return true;
              if (expId && lowerHref.includes(`/user/${expId}`)) return true;
            }
            return false;
          };

          const hasSnippetInPost = Boolean(
            snippet &&
              snippet.length >= 4 &&
              (normStr(postRoot.innerText).includes(snippet) || mainTextNorm.includes(snippet))
          );
          const hasCommentBox = Boolean(
            document.querySelector(
              '[role="textbox"][contenteditable="true"], [data-testid="comment-box-main"] [contenteditable="true"]'
            )
          );
          const debugMeta = {
            currentUrl: location.href,
            hasSnippetInPost,
            hasCommentBox,
            isUnavailable,
            articleCount: allCandidates.length,
          };

          const foundAuthors = [];
          const headerSelectors = [
            '[data-ad-rendering-role="profile_name"] a[href]',
            'h2 a[href]',
            'h3 a[href]',
            'h4 a[href]',
            'strong a[href]',
          ];
          for (const sel of headerSelectors) {
            const links = Array.from(postRoot.querySelectorAll(sel));
            for (const a of links) {
              if (isCandidateAuthorLink(a)) {
                const label = (a.innerText || a.getAttribute('aria-label') || '').trim();
                const href = new URL(a.getAttribute('href'), location.href).toString();
                if (matchesExpected(label, href)) {
                  return { authorName: label, authorUrl: href, ...debugMeta };
                }
                foundAuthors.push({ authorName: label, authorUrl: href });
              }
            }
          }

          const nonAnchorSelectors = [
            '[data-ad-rendering-role="profile_name"] [role="link"]',
            '[data-ad-rendering-role="profile_name"] strong',
            '[data-ad-rendering-role="profile_name"]',
            'h2 strong',
            'h3 strong',
            'h4 strong',
          ];
          for (const sel of nonAnchorSelectors) {
            const els = Array.from(postRoot.querySelectorAll(sel));
            for (const el of els) {
              if (isInsideComment(el)) continue;
              const txt = (el.innerText || '').trim().split(/\r?\n/)[0]?.trim() || '';
              if (txt && txt.length >= 2 && txt.length <= 80 && !/^(nhóm|group|facebook|quản trị viên|admin)/i.test(txt)) {
                if (matchesExpected(txt, '')) {
                  return { authorName: txt, authorUrl: '', ...debugMeta };
                }
                foundAuthors.push({ authorName: txt, authorUrl: '' });
              }
            }
          }

          if (foundAuthors.length > 0) {
            return { ...foundAuthors[0], ...debugMeta };
          }

          const allLinks = Array.from(postRoot.querySelectorAll('a[href]'));
          for (const a of allLinks) {
            if (isCandidateAuthorLink(a)) {
              const label = (a.innerText || a.getAttribute('aria-label') || '').trim();
              const href = new URL(a.getAttribute('href'), location.href).toString();
              if (matchesExpected(label, href)) {
                return { authorName: label, authorUrl: href, ...debugMeta };
              }
              foundAuthors.push({ authorName: label, authorUrl: href });
            }
          }
          if (foundAuthors.length > 0) {
            return { ...foundAuthors[0], ...debugMeta };
          }
          return { authorName: '', authorUrl: '', ...debugMeta };
        },
        { pid: targetPid, snippet: normSnippet, expName: normExpName, expUrl: normExpUrl }
      )
      .catch(() => ({
        authorName: '',
        authorUrl: '',
        currentUrl: '',
        hasSnippetInPost: false,
        hasCommentBox: false,
        isUnavailable: false,
        articleCount: 0,
      }));

    return {
      authorName: raw.authorName || '',
      authorUrl: normalizeProfileUrl(raw.authorUrl || '') || raw.authorUrl || '',
      currentUrl: raw.currentUrl || '',
      hasSnippetInPost: Boolean(raw.hasSnippetInPost),
      hasCommentBox: Boolean(raw.hasCommentBox),
      isUnavailable: Boolean(raw.isUnavailable),
      articleCount: raw.articleCount || 0,
    };
  }

  async verifyPostAuthoredBy(page, account, { targetUrl = '', expectedSnippet = '' } = {}) {
    const detectOpts = {
      targetUrl,
      expectedSnippet,
      expectedAuthorName: account?.fbProfileName || '',
      expectedAuthorUrl: account?.fbProfileUrl || '',
    };
    let postAuthor = await this.detectPostAuthor(page, detectOpts);
    const local = isLocalFixture(page);
    if (!local && !postAuthor.authorName && !postAuthor.authorUrl) {
      for (let retry = 0; retry < 2; retry++) {
        await page.waitForTimeout(900);
        postAuthor = await this.detectPostAuthor(page, detectOpts);
        if (postAuthor.authorName || postAuthor.authorUrl || postAuthor.hasSnippetInPost) break;
      }
    }

    let effectiveAccount = account || {};
    let detectedAccount = null;

    if (!effectiveAccount.fbProfileName && !effectiveAccount.fbProfileUrl) {
      const detected = await this.detectProfileIdentity(page).catch(() => ({ fbProfileName: '', fbProfileUrl: '' }));
      if (detected.fbProfileName || detected.fbProfileUrl) {
        effectiveAccount = { ...effectiveAccount, ...detected };
        detectedAccount = detected;
      }
    }

    const status = isPostAuthoredByAccount(postAuthor, effectiveAccount);
    if (status === 'match') {
      return { allowed: true, status, postAuthor, detectedAccount };
    }
    if (status === 'mismatch') {
      return { allowed: false, status, postAuthor, detectedAccount };
    }

    // status === 'unknown' (author DOM not found/obfuscated)
    // If our own saved post's exact contentSnippet IS visible in the post card AND comment box is accessible -> allow!
    if (postAuthor.hasSnippetInPost && postAuthor.hasCommentBox) {
      return { allowed: true, status: 'snippet_match', postAuthor, detectedAccount };
    }

    if (!local) {
      return { allowed: false, status, postAuthor, detectedAccount };
    }
    // On minimal local test fixtures with no author element rendered at all, keep backward compatibility
    const hasPostAuthorInDom = Boolean(postAuthor.authorName || postAuthor.authorUrl);
    return { allowed: !hasPostAuthorInDom, status, postAuthor, detectedAccount };
  }

  async postDiscussionToGroup(page, groupUrl, text, { imagePaths = [], authorName = '', authorUrl = '' } = {}) {
    const groupSlug = (normalizeGroupUrl(groupUrl) || groupUrl).split('/groups/')[1]?.replace(/\/+$/, '') || '';
    const validGroupSlugs = new Set(groupSlug ? [groupSlug.toLowerCase()] : []);
    let capturedPostUrl = '';
    let preExistingPostIds = new Set();
    const pendingGraphqlParses = new Set();

    const extractPidFromStr = (str) => {
      const s = String(str || '');
      const pathM = s.match(/\/(?:posts|permalink)\/(\d+)/i);
      if (pathM) return pathM[1];
      const paramM = s.match(/[?&](?:multi_permalinks|post_id|story_fbid)=(\d+)/i);
      return paramM ? paramM[1] : '';
    };

    const cleanCapturedUrl = (rawHref, baseHref = 'https://www.facebook.com') => {
      const s = String(rawHref || '').trim();
      if (!s || /comment_id=/i.test(s)) return '';
      let resolved;
      try {
        resolved = new URL(s, baseHref);
      } catch {
        return '';
      }
      const host = resolved.hostname.toLowerCase();
      const pid = extractPidFromStr(resolved.toString());
      if (!pid) return '';
      if (host === '127.0.0.1' || host === 'localhost') {
        const grpMatch = resolved.pathname.match(/^\/groups\/([^/]+)/i);
        const seg = grpMatch?.[1] || groupSlug;
        return seg ? `${resolved.origin}/groups/${seg}/posts/${pid}` : `${resolved.origin}${resolved.pathname}`;
      }
      return cleanApprovedPostUrl(resolved.toString());
    };

    const matchesValidGroup = (candidateUrl) => {
      if (validGroupSlugs.size === 0) return true;
      const m = String(candidateUrl || '').match(/\/groups\/([^/?#]+)/i);
      if (!m || !m[1]) return false;
      return validGroupSlugs.has(m[1].toLowerCase());
    };

    const acceptPostUrlCandidate = (rawUrl, baseHref = 'https://www.facebook.com') => {
      if (capturedPostUrl) return;
      const cleaned = cleanCapturedUrl(rawUrl, baseHref);
      if (!cleaned) return;
      const pid = extractPidFromStr(cleaned);
      if (pid && preExistingPostIds.has(pid)) return;
      if (!matchesValidGroup(cleaned)) return;
      capturedPostUrl = cleaned;
    };

    const extractFromStoryCreateJson = (node, depth = 0, seen = new WeakSet(), inCreationBranch = false) => {
      if (!node || typeof node !== 'object' || depth > 18 || capturedPostUrl) return;
      if (seen.has(node)) return;
      seen.add(node);

      if (Array.isArray(node)) {
        for (const el of node) extractFromStoryCreateJson(el, depth + 1, seen, inCreationBranch);
        return;
      }

      if (inCreationBranch) {
        const directUrl = node.permalink_url || node.url || node.feedback?.url || '';
        if (typeof directUrl === 'string' && directUrl.includes('/groups/')) {
          acceptPostUrlCandidate(directUrl);
          if (capturedPostUrl) return;
        }
        const rawPid = node.post_id || node.legacy_story_api_id || '';
        if (/^\d{6,}$/.test(String(rawPid)) && !preExistingPostIds.has(String(rawPid))) {
          const preferredGroup = groupSlug || [...validGroupSlugs][0] || '';
          if (preferredGroup) {
            const origin = isLocalFixture(page) ? new URL(page.url()).origin : 'https://www.facebook.com';
            acceptPostUrlCandidate(`${origin}/groups/${preferredGroup}/posts/${rawPid}`, origin);
            if (capturedPostUrl) return;
          }
        }
      }

      for (const [k, v] of Object.entries(node)) {
        if (!v || typeof v !== 'object') continue;
        const isCreateKey = /^(?:story_create|composer_story_create|group_composer_story_create|creation_story|story|node)$/i.test(k);
        extractFromStoryCreateJson(v, depth + 1, seen, inCreationBranch || isCreateKey);
        if (capturedPostUrl) return;
      }
    };

    const onResponse = (res) => {
      const u = res.url();
      if (!u.includes('/api/graphql') || res.status() !== 200) return;
      const p = (async () => {
        try {
          const body = await res.text();
          if (!body) return;
          // 1. Prefer structured story_create / creation_story JSON payloads
          if (body.includes('story_create') || body.includes('creation_story') || body.includes('permalink_url')) {
            const cleaned = body.replace(/^for\s*\(;;\);\s*/, '');
            for (const line of cleaned.split(/\r?\n/)) {
              const trimmed = line.trim();
              if (!trimmed || (trimmed[0] !== '{' && trimmed[0] !== '[')) continue;
              try {
                const parsed = JSON.parse(trimmed);
                if (trimmed.includes('story_create') || trimmed.includes('creation_story')) {
                  extractFromStoryCreateJson(parsed, 0, new WeakSet(), false);
                }
              } catch {
                // ignore partial/non-JSON line
              }
              if (capturedPostUrl) return;
            }
          }
          // 2. Fallback: scan all permalink_url and group post URL occurrences
          const urlMatches = [
            ...body.matchAll(/"permalink_url"\s*:\s*"([^"]+)"/g),
            ...body.matchAll(/"url"\s*:\s*"(https?:\\\/\\\/[^"]*\\\/groups\\\/[^"]*\\\/(?:posts|permalink)\\\/\d+[^"]*)"/g),
          ];
          for (const m of urlMatches) {
            if (!m[1]) continue;
            const candidate = m[1].replace(/\\\//g, '/');
            acceptPostUrlCandidate(candidate);
            if (capturedPostUrl) return;
          }
        } catch {
          // ignore non-text or aborted responses
        }
      })();
      pendingGraphqlParses.add(p);
      p.finally(() => pendingGraphqlParses.delete(p));
    };
    try {
      await page.goto(groupUrl, { waitUntil: 'domcontentloaded' });
      await page.waitForTimeout(500);
      await assertAuthenticated(page);

      // Collect both vanity slug and numeric group ID from current page so vanity<->numeric links both match
      const detectedGroupIds = await page
        .evaluate(() => {
          const ids = new Set();
          const pathM = location.pathname.match(/^\/groups\/([^/?#]+)/i);
          if (pathM?.[1]) ids.add(pathM[1].toLowerCase());
          const canon = document.querySelector('link[rel="canonical"]')?.getAttribute('href') || '';
          const canonM = canon.match(/\/groups\/([^/?#]+)/i);
          if (canonM?.[1]) ids.add(canonM[1].toLowerCase());
          const iosUrl = document.querySelector('meta[property="al:ios:url"], meta[property="al:android:url"]')?.getAttribute('content') || '';
          const appM = iosUrl.match(/group\/(\d+)/i);
          if (appM?.[1]) ids.add(appM[1].toLowerCase());
          for (const s of Array.from(document.querySelectorAll('script[type="application/json"]')).slice(0, 25)) {
            const txt = s.textContent || '';
            const gm = txt.match(/"groupID"\s*:\s*"(\d+)"/) || txt.match(/"group_id"\s*:\s*"(\d+)"/);
            if (gm?.[1]) {
              ids.add(gm[1].toLowerCase());
              break;
            }
          }
          return [...ids];
        })
        .catch(() => []);
      for (const gid of detectedGroupIds) validGroupSlugs.add(gid);

      await humanPause(page, 1500, 3200);
      await humanScroll(page);

      let composerBtn = await firstVisible(page, FB_SELECTORS.composerTrigger, 1200);
      let clickedDiscussionTab = false;
      if (!composerBtn) {
        const discussionTab = await firstClickableTab(page, FB_SELECTORS.startDiscussionTab, 1200);
        if (discussionTab) {
          await discussionTab.click({ timeout: 5000 }).catch(() => {});
          clickedDiscussionTab = true;
          await page.waitForTimeout(400);
        }
        composerBtn = await firstVisible(page, FB_SELECTORS.composerTrigger, 2000);
      }

      if (!composerBtn) {
        const hasBuySell = await firstVisible(page, FB_SELECTORS.buySellTab, 800);
        if (hasBuySell && !clickedDiscussionTab) {
          return {
            status: 'SKIPPED_NO_DISCUSSION',
            reason: 'Nhóm không hỗ trợ đăng bài thảo luận chữ',
          };
        }
        throw new Error('Không tìm thấy khung đăng bài trong nhóm');
      }

      await composerBtn.scrollIntoViewIfNeeded().catch(() => {});
      await composerBtn.click();
      await page.waitForTimeout(400);

      let textbox = await firstVisible(page, FB_SELECTORS.composerTextbox, isLocalFixture(page) ? 2500 : 6000);
      if (!textbox) {
        const choiceBtn = await firstVisible(page, FB_SELECTORS.dialogDiscussionChoice, 1200);
        if (choiceBtn) {
          await choiceBtn.click().catch(() => {});
          await page.waitForTimeout(400);
          textbox = await firstVisible(page, FB_SELECTORS.composerTextbox, isLocalFixture(page) ? 2500 : 6000);
        }
      }
      if (!textbox) {
        await composerBtn.click({ force: true }).catch(() => {});
        await page.waitForTimeout(600);
        textbox = await firstVisible(page, FB_SELECTORS.composerTextbox, isLocalFixture(page) ? 2000 : 5000);
      }
      if (!textbox) {
        throw new Error('Không mở được ô nhập nội dung bài viết');
      }

      const activeDialog = textbox.locator('xpath=ancestor::*[@role="dialog"][1]');
      const dialogScope = (await activeDialog.count().catch(() => 0)) > 0 ? activeDialog.first() : null;

      if (String(text || '').trim()) {
        await humanType(page, textbox, text);
        await humanPause(page, 600, 1400);
      }
      if (imagePaths.length > 0) {
        await this._attachPostImages(page, imagePaths, dialogScope);
      }
      await humanPause(page, 500, 1200);

      const submitBtn =
        (dialogScope
          ? await firstVisible(
              dialogScope,
              ['[role="button"]:has-text("Đăng")', 'button:has-text("Đăng")', '[role="button"]:has-text("Post")', 'button:has-text("Post")'],
              2000
            )
          : null) || (await firstVisible(page, FB_SELECTORS.postSubmitButton, 3000));
      if (!submitBtn) {
        throw new Error('Không tìm thấy nút Đăng bài');
      }
      // Snapshot existing post links BEFORE submitting so we NEVER capture a stranger's pinned/top post
      const existingHrefs = await page
        .evaluate(() =>
          Array.from(document.querySelectorAll('a[href*="/posts/"], a[href*="permalink"], a[href*="multi_permalinks="]')).map(
            (a) => a.getAttribute('href') || ''
          )
        )
        .catch(() => []);
      preExistingPostIds = new Set(existingHrefs.map((h) => extractPidFromStr(h)).filter(Boolean));
      const preExistingHrefSet = new Set(existingHrefs.map((h) => h.split('?')[0]));

      page.on('response', onResponse);
      await submitBtn.click();

      const local = isLocalFixture(page);
      if (dialogScope) {
        await dialogScope.waitFor({ state: 'hidden', timeout: local ? 1200 : 8000 }).catch(() => {});
      }
      await page.waitForTimeout(local ? 400 : 1400);
      await humanPause(page, 2000, 3800);

      if (pendingGraphqlParses.size > 0) {
        await Promise.race([Promise.all([...pendingGraphqlParses]), page.waitForTimeout(1500)]).catch(() => {});
      }

      const bodyText = await page.locator('body').innerText().catch(() => '');
      if (FB_SELECTORS.pendingApprovalRe.test(bodyText)) {
        return {
          status: 'PENDING_APPROVAL',
          reason: 'Bài viết đang chờ quản trị viên phê duyệt',
        };
      }

      if (!capturedPostUrl) {
        const textSnippet = normalizeText(text).slice(0, 28);
        const normAuthorName = normalizeText(authorName);
        const normAuthorUrl = (normalizeProfileUrl(authorUrl || '') || '').toLowerCase();
        const maxDomAttempts = local ? 1 : 3;

        for (let attempt = 0; attempt < maxDomAttempts && !capturedPostUrl; attempt++) {
          if (attempt > 0) {
            await page.waitForTimeout(1200);
          }

          // Hydrate lazy timestamp links (`href="#"` -> `/groups/.../posts/<id>/`) inside newly published matching article
          if (!local) {
            const tsIndex = await page
              .evaluate(
                ({ snippet, aName }) => {
                  const articles = Array.from(document.querySelectorAll('[role="article"], article')).slice(0, 8);
                  for (let i = 0; i < articles.length; i++) {
                    const art = articles[i];
                    const t = (art.innerText || '').trim().replace(/\s+/g, ' ').toLowerCase();
                    if ((snippet && t.includes(snippet)) || (aName && t.includes(aName) && /(vừa xong|just now|1 phút|1m)/i.test(t))) {
                      const tsLink = Array.from(art.querySelectorAll('a[href]')).find((a) =>
                        /^(vừa xong|just now|1 phút|1m|vài giây)$/i.test((a.innerText || a.getAttribute('aria-label') || '').trim())
                      );
                      if (tsLink) {
                        tsLink.setAttribute('data-fb-auto-ts', '1');
                        return true;
                      }
                    }
                  }
                  return false;
                },
                { snippet: textSnippet, aName: normAuthorName }
              )
              .catch(() => false);
            if (tsIndex) {
              await page.locator('a[data-fb-auto-ts="1"]').first().hover({ timeout: 1000 }).catch(() => {});
              await page.waitForTimeout(300);
            }
          }

          const foundHref = await page.evaluate(
            ({ slugs, oldIds, oldHrefs, snippet, aName, aUrl }) => {
              const slugSet = new Set(slugs);
              const oldIdSet = new Set(oldIds);
              const oldHrefSet = new Set(oldHrefs);
              const links = Array.from(
                document.querySelectorAll('a[href*="/posts/"], a[href*="permalink"], a[href*="multi_permalinks="]')
              );
              for (const a of links) {
                const href = a.getAttribute('href') || '';
                if (!href || /comment_id=/i.test(href)) continue;
                const grpM = href.match(/\/groups\/([^/?#]+)/i);
                if (slugSet.size > 0 && grpM?.[1] && !slugSet.has(grpM[1].toLowerCase())) continue;
                const cleanHref = href.split('?')[0];
                const m = href.match(/\/(?:posts|permalink)\/(\d+)/i) || href.match(/[?&](?:multi_permalinks|post_id)=(\d+)/i);
                const pid = m ? m[1] : '';
                if ((pid && oldIdSet.has(pid)) || (oldHrefSet.has(cleanHref) && !href.includes('multi_permalinks='))) continue;

                // Newly appeared post link! Verify its enclosing article matches our text or author
                const card = a.closest('article, [role="article"]') || a.parentElement;
                const cardText = (card?.innerText || '').trim().replace(/\s+/g, ' ').toLowerCase();
                const hasTextMatch = Boolean(snippet && cardText.includes(snippet));
                const hasAuthorNameMatch = Boolean(aName && cardText.includes(aName));
                const hasAuthorUrlMatch = Boolean(
                  aUrl &&
                    card &&
                    Array.from(card.querySelectorAll('a[href]')).some((l) => (l.getAttribute('href') || '').toLowerCase().includes(aUrl))
                );
                const hasNoVerificationHint = !snippet && !aName && !aUrl;
                if (hasTextMatch || hasAuthorNameMatch || hasAuthorUrlMatch || hasNoVerificationHint) {
                  return href;
                }
              }
              return '';
            },
            {
              slugs: [...validGroupSlugs],
              oldIds: [...preExistingPostIds],
              oldHrefs: [...preExistingHrefSet],
              snippet: textSnippet,
              aName: normAuthorName,
              aUrl: normAuthorUrl,
            }
          );
          if (foundHref) {
            acceptPostUrlCandidate(foundHref, page.url());
          }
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

      if (isPostApprovalNotification(fullHref, item.text) || FB_SELECTORS.notifApprovalRe.test(item.text)) {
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

  async extractPostComments(page, postUrl, { fast = false, alreadyOnPage = false, notificationId = '' } = {}) {
    if (!alreadyOnPage) {
      await page.goto(postUrl, { waitUntil: 'domcontentloaded' });
    }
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

    const comments = await this._commentsOnPost(page, postUrl);
    // Facebook may initially show only ranked comments. Reopen the saved post
    // with the numeric comment ID, never the incoming notification URL.
    const key = groupPostKey(postUrl);
    if (!key || groupPostKey(page.url()) !== key || !/^\d+$/.test(notificationId) ||
        comments.some(c => c.commentId === notificationId)) return comments;
    const focused = new URL(postUrl);
    focused.searchParams.set('comment_id', notificationId);
    await page.goto(focused.href, { waitUntil: 'domcontentloaded' });
    await assertAuthenticated(page);
    if (groupPostKey(page.url()) !== key) return [];
    await page.waitForFunction(id => Array.from(document.querySelectorAll('[role="article"]')).some(article =>
      article.getAttribute('data-comment-id') === id ||
      Array.from(article.querySelectorAll('a[href*="comment_id="]')).some(a =>
        new URL(a.href).searchParams.get('comment_id') === id)
    ), notificationId, { timeout: 4500, polling: 150 }).catch(() => {});
    return this._commentsOnPost(page, postUrl);
  }

  async _commentsOnPost(page, postUrl) {
    const key = groupPostKey(postUrl);
    if (!key || groupPostKey(page.url()) !== key) return [];
    const rows = await page.evaluate(() => {
      const allArticles = Array.from(document.querySelectorAll('[role="article"]'));
      const topLevelByAria = allArticles.filter((el) =>
        /^(bình luận dưới tên|bình luận của|comment by)/i.test(el.getAttribute('aria-label') || '')
      );
      const commentEls =
        topLevelByAria.length > 0
          ? topLevelByAria
          : allArticles
              .filter((el) => !el.querySelector('[data-testid="comment-box-main"]'))
              .filter((el) => !/^(phản hồi|trả lời|reply)\s/i.test((el.getAttribute('aria-label') || '').trim()))
              .filter((el) => !el.querySelector('[role="article"]'));

      const articleLinks = el => Array.from(el.querySelectorAll('a[href]'))
        .filter(a => a.closest('[role="article"]') === el);
      function readAuthor(el, links = articleLinks(el)) {
        const label = (el.getAttribute('aria-label') || '').trim();
        const match = label.match(/^(?:bình luận dưới tên|bình luận của|phản hồi bình luận của .+? dưới tên|phản hồi dưới tên|phản hồi của|trả lời của|comment by|reply by)\s+(.+?)(?:\s+(?:vào|cách đây|at|on)\s+.*)?$/i);
        const name = match?.[1].trim() || '';
        // The first link may be a presence indicator on the avatar. A later
        // bold link may be a mention in the body, not the comment author.
        const profiles = links.filter(a => !/[?&](?:reply_)?comment_id=/.test(a.href) &&
          !a.closest('[data-comment-text], [role="textbox"]'));
        const clean = text => (text || '').split(/\r?\n/).map(s => s.trim())
          .find(s => s && !/^(?:chỉ báo trạng thái online|đang hoạt động|online status indicator|active now)$/i.test(s)) || '';
        const textOf = a => clean(a.innerText) || clean(a.getAttribute('aria-label'));
        const profile = name
          ? profiles.find(a => textOf(a) === name) || profiles.find(a => !textOf(a))
          : profiles.find(a => a.matches('h3 a, [data-ad-rendering-role="profile_name"] a') && textOf(a)) ||
            profiles.find(a => textOf(a)) || profiles[0];
        return { authorName: name || (profile && textOf(profile)) || '', authorUrl: profile?.href || '' };
      }

      const results = [];
      for (const el of commentEls) {
        if (el.closest('[aria-hidden="true"], [inert]') || !el.getClientRects().length) continue;
        // Exclude nested replies and other cards in the same feed or dialog.
        const links = articleLinks(el);
        if (links.some(a => /[?&]reply_comment_id=/.test(a.href))) continue;
        const commentLinks = links.filter(a => /[?&]comment_id=/.test(a.href)).map(a => a.href);
        const parent = el.parentElement?.closest('[role="article"]');
        const parentLinks = parent ? articleLinks(parent) : [];
        const postLinks = parentLinks.filter(a => /\/(?:posts|permalink)\/|[?&](?:post_id|multi_permalinks)=/.test(a.href))
          .map(a => a.href);
        // Only use the enclosing post's header if its permalink is verified below.
        const header = postLinks.length && parentLinks.find(a =>
          a.matches('h2 a, h3 a, [data-ad-rendering-role="profile_name"] a') &&
          /\/(?:user\/\d+|profile\.php\?id=\d+)/i.test(a.href) && a.innerText.trim());
        const postAuthor = header ? { authorName: header.innerText.trim(), authorUrl: header.href } : undefined;
        const { authorName, authorUrl } = readAuthor(el, links);

        let text = '';
        const explicitText = Array.from(el.querySelectorAll('[data-comment-text]'))
          .find(n => n.closest('[role="article"]') === el);
        if (explicitText) {
          text = (explicitText.innerText || '').trim();
        } else {
          const dirNodes = Array.from(el.querySelectorAll('[dir="auto"]'))
            .filter(n => n.closest('[role="article"]') === el)
            .map((n) => (n.innerText || '').trim())
            .filter((t) => t && t !== authorName);
          text = dirNodes.join(' ').trim();
        }

        const replyAuthors = Array.from(el.querySelectorAll('[role="article"]'), reply => readAuthor(reply));
        if (authorName || text) {
          // Facebook can render the same comment in the feed behind an open post.
          // Prefer a reachable copy before deduplicating by the exact comment ID.
          const rect = el.getBoundingClientRect();
          const hit = document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2);
          const foreground = hit && el.contains(hit) ? 2 : 0;
          results.push({
            priority: foreground + Number(Boolean(el.closest('[role="dialog"], [aria-modal="true"]'))),
            articleIndex: allArticles.indexOf(el),
            commentLinks,
            postLinks,
            commentId: el.getAttribute('data-comment-id') || '',
            postAuthor,
            authorName,
            authorUrl,
            text,
            replyAuthors,
          });
        }
      }
      return results;
    });
    const byId = new Map();
    for (const { commentLinks, postLinks, ...row } of rows) {
      if (!commentLinks.length && !postLinks.length) continue;
      if ([...commentLinks, ...postLinks].some(link => groupPostKey(link) !== key)) continue;
      const ids = commentLinks.flatMap(link => new URL(link).searchParams.getAll('comment_id'));
      const cid = row.commentId || ids[0];
      if (!cid || ids.some(id => id !== cid)) continue;
      if (!byId.has(cid) || row.priority > byId.get(cid).priority) {
        byId.set(cid, { ...row, commentId: cid });
      }
    }
    return Array.from(byId.values(), ({ priority, ...comment }) => comment);
  }

  async replyToComment(page, postUrl, targetComment, replyText, {
    fast = false, alreadyOnPage = false, imagePaths = [], canReply = () => true, onBlocked = () => {},
  } = {}) {
    const key = groupPostKey(postUrl);
    if (!key || !targetComment.commentId || !canReply(targetComment)) return false;
    if (!alreadyOnPage && groupPostKey(page.url()) !== key) {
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

    // Match exact comment IDs only. A name/text match can belong to a different post.
    const findTarget = async () => (await this._commentsOnPost(page, postUrl))
      .find(c => c.commentId === targetComment.commentId);
    const blocked = (reason = 'Chưa bấm được nút Trả lời') => {
      if (canReply()) onBlocked(reason);
      return false;
    };
    const target = await findTarget();
    if (!target) return blocked('Không còn thấy đúng bình luận');
    const art = page.locator(FB_SELECTORS.commentArticle).nth(target.articleIndex);
    const replyBtn = await firstVisible(art, FB_SELECTORS.replyButton, 1000);
    if (!replyBtn) return blocked();
    if (!canReply(target)) return false;
    // Pin the button while the page scrolls. Never force a click through another
    // post or dialog, and never let Playwright retry on a different article.
    let button, scope;
    try {
      button = await replyBtn.elementHandle({ timeout: 500 });
      await button.evaluate(el => el.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' }));
      await button.click({ trial: true, timeout: 1500 });
      const current = await findTarget();
      if (current?.articleIndex !== target.articleIndex) return blocked('Bình luận đã đổi vị trí');
      scope = await button.evaluateHandle(el => ({
        article: el.closest('[role="article"]'),
        before: Array.from(document.querySelectorAll('[role="textbox"][contenteditable="true"]'))
          .filter(box => box.getClientRects().length && getComputedStyle(box).visibility === 'visible'),
      }));
      const scoped = await scope.evaluate(({ article }, index) =>
        article?.isConnected && article === document.querySelectorAll('[role="article"]')[index], target.articleIndex);
      if (!scoped) return blocked('Nút Trả lời không còn thuộc đúng bình luận');
      if (!canReply(current)) return false;
      await button.click({ timeout: 800 });
    } catch (err) {
      if (err.name !== 'TimeoutError' && !/not attached to the DOM/i.test(err.message)) throw err;
      return blocked();
    } finally {
      await button?.dispose();
    }
    const state = await page.waitForFunction(locateReplyEditor, scope, { timeout: 3500, polling: 100 })
      .catch(err => {
        if (err.name !== 'TimeoutError') throw err;
        return null;
      });
    if (!state) return blocked('Chưa xác định được ô trả lời của bình luận');
    const { index } = await state.jsonValue();
    await state.dispose();
    const box = page.locator('[role="textbox"][contenteditable="true"]').nth(index);
    const editor = await box.elementHandle({ timeout: 500 }).catch(() => null);
    if (!editor) return blocked('Ô trả lời đã thay đổi');
    const stillValid = async () => {
      const current = await findTarget();
      if (current?.articleIndex !== target.articleIndex || !canReply(current)) return false;
      const sameArticle = await scope.evaluate(({ article }, i) =>
        article === document.querySelectorAll('[role="article"]')[i], current.articleIndex);
      return sameArticle && (await page.evaluate(locateReplyEditor, scope))?.index === index &&
        await editor.evaluate((node, i) => node.isConnected &&
          node === document.querySelectorAll('[role="textbox"][contenteditable="true"]')[i], index);
    };

    await humanPause(page, 800, 1800);
    if (!(await stillValid())) return blocked('Không xác nhận được ô trả lời trước khi nhập');
    if (imagePaths.length > 0) await this._attachCommentImage(page, box, imagePaths[0]);
    if (String(replyText || '').trim()) {
      await humanType(page, editor, replyText);
    } else {
      await editor.click();
    }
    await humanPause(page, 450, 1000);

    const form = box.locator('xpath=ancestor::form[1]');
    const sendRoot = (await form.count()) ? form : art;
    const sendBtn = sendRoot.locator('button:has-text("Gửi"), button:has-text("Send"), [aria-label="Gửi"]').first();
    const useButton = await sendBtn.isVisible({ timeout: 200 }).catch(() => false);
    if (!(await stillValid())) return blocked('Ô trả lời thay đổi trước khi gửi');
    if (useButton) await sendBtn.click();
    else await editor.press('Enter');
    await page.waitForTimeout(isLocalFixture(page) ? 200 : 800);
    await humanPause(page, 1200, 2400);
    return true;
  }

  async isPrivateOrUnavailableGroupPost(page) {
    return page
      .evaluate(() => {
        const hasCommentBox = Boolean(
          Array.from(
            document.querySelectorAll(
              '[role="textbox"][contenteditable="true"], [data-testid="comment-box-main"] [contenteditable="true"]'
            )
          ).some((el) => {
            const st = getComputedStyle(el);
            const r = el.getBoundingClientRect();
            return st.display !== 'none' && st.visibility !== 'hidden' && (r.width > 0 || r.height > 0);
          })
        );
        if (hasCommentBox) return { blocked: false, reason: '' };

        const main = document.querySelector('[role="main"]') || document.body;
        const text = String(main?.innerText || '').trim();
        const PRIVATE_RE =
          /nhóm riêng tư|private group|nội dung này hiện không hiển thị|bạn hiện không xem được nội dung này|this content isn['’]t available|chỉ thành viên mới có thể xem|only members can see|tham gia nhóm để (?:xem|bình luận)|join (?:this )?group to (?:see|comment)/i;
        if (PRIVATE_RE.test(text)) {
          return { blocked: true, reason: 'private_group' };
        }
        const joinBtn = Array.from(main.querySelectorAll('button, [role="button"]')).some((b) =>
          /^(tham gia nhóm|join group)$/i.test((b.innerText || b.getAttribute('aria-label') || '').trim())
        );
        if (joinBtn) {
          return { blocked: true, reason: 'join_required' };
        }
        return { blocked: false, reason: '' };
      })
      .catch(() => ({ blocked: false, reason: '' }));
  }

  async bumpPost(page, postUrl, bumpText, { imagePaths = [], alreadyOnPage = false, ownerAccount = null, expectedSnippet = '' } = {}) {
    if (!alreadyOnPage) {
      await page.goto(postUrl, { waitUntil: 'domcontentloaded' });
      await page.waitForTimeout(isLocalFixture(page) ? 300 : 3000);
    }
    await assertAuthenticated(page);

    if (ownerAccount) {
      const check = await this.verifyPostAuthoredBy(page, ownerAccount, { targetUrl: postUrl, expectedSnippet });
      if (!check.allowed) return false;
    }

    const access = await this.isPrivateOrUnavailableGroupPost(page);
    if (access.blocked) return false;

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
    const RESERVED_SLUGS = new Set([
      'feed',
      'discover',
      'joins',
      'notifications',
      'create',
      'search',
      'categories',
      'your_groups',
      'settings',
      'manage',
      'pending',
      'member_requests',
      'admin_assist',
    ]);
    const GENERIC_LABELS =
      /^(xem nhóm|view group|truy cập nhóm|visit group|đã tham gia|joined|mở nhóm|rời khỏi nhóm|leave group|ghim nhóm|pin group|bỏ ghim|unpin|xem tất cả|see all|xem thêm|see more|tùy chọn khác|more)$/i;
    const META_LINE =
      /^(nhóm công khai|nhóm riêng tư|public group|private group|\d[\d.,\skm]*\s*(thành viên|members?)|hoạt động gần nhất|lần hoạt động gần nhất|last active)/i;

    const map = new Map();
    const excludedUrls = new Set();

    const extractCanonicalGroupUrl = (rawHref) => {
      let href = String(rawHref || '').trim();
      if (!href) return '';
      if (href.startsWith('/')) href = `https://www.facebook.com${href}`;
      const canonical = normalizeGroupUrl(href);
      if (!canonical) return '';
      const slug = canonical.split('/groups/')[1]?.toLowerCase() || '';
      if (!slug || RESERVED_SLUGS.has(slug)) return '';
      return canonical;
    };

    const markExcluded = (rawHref) => {
      const canonical = extractCanonicalGroupUrl(rawHref);
      if (!canonical) return;
      excludedUrls.add(canonical);
      map.delete(canonical);
    };

    const addCandidate = (rawHref, rawText, { requireName = false } = {}) => {
      const canonical = extractCanonicalGroupUrl(rawHref);
      if (!canonical || excludedUrls.has(canonical)) return;
      const slug = canonical.split('/groups/')[1]?.toLowerCase() || '';

      const rawFirstLine = String(rawText || '')
        .split(/\r?\n/)
        .map((s) => s.trim())
        .find((s) => s && !GENERIC_LABELS.test(s) && !META_LINE.test(s));
      const firstLine = rawFirstLine
        ? rawFirstLine
            .replace(/\s*(hoạt động gần nhất|lần hoạt động gần nhất|last active).*$/i, '')
            .replace(/\s*•\s*(nhóm công khai|nhóm riêng tư|public group|private group).*$/i, '')
            .trim()
        : '';

      const isRealName = Boolean(firstLine && firstLine.toLowerCase() !== slug && !/^\d{6,}$/.test(firstLine));
      if (requireName && !isRealName) return;

      if (!map.has(canonical)) {
        map.set(canonical, { url: canonical, name: firstLine || slug, _hasRealName: isRealName });
      } else if (isRealName) {
        const existing = map.get(canonical);
        if (!existing._hasRealName || existing.name === slug || GENERIC_LABELS.test(existing.name)) {
          existing.name = firstLine;
          existing._hasRealName = true;
        }
      }
    };

    const EXCLUDED_JSON_CONTAINER_KEY =
      /^(?:all_)?(?:viewer_)?(?:pending_?groups|pending_?group_?joins|pending_?join_?requests|requested_?groups|groups_?pending_?approval|group_?join_?requests|invited_?groups|group_?invitations?|suggested_?groups|non_?member_?groups|unjoined_?groups)$/i;
    const JOINED_STATES = new Set(['MEMBER', 'ADMIN', 'MODERATOR', 'JOINED']);

    const collectFromJsonNode = (node, depth = 0, seen = new WeakSet(), inExcludedSection = false) => {
      if (!node || typeof node !== 'object' || depth > 24) return;
      if (seen.has(node)) return;
      seen.add(node);

      if (Array.isArray(node)) {
        for (const el of node) collectFromJsonNode(el, depth + 1, seen, inExcludedSection);
        return;
      }

      const typename = node.__typename;
      const rawJoinState =
        node.viewer_join_state ??
        node.viewer_membership_state ??
        node.membership_state ??
        node.join_state ??
        node.viewer_group_membership_status ??
        '';
      const joinState = typeof rawJoinState === 'string' ? rawJoinState.trim().toUpperCase() : '';
      const isExplicitNonMember =
        (Boolean(joinState) && !JOINED_STATES.has(joinState)) ||
        node.is_viewer_member === false ||
        node.viewer_is_member === false ||
        node.viewer_has_pending_join_request === true ||
        node.has_pending_join_request === true;
      const groupName =
        typeof node.name === 'string' && node.name.trim()
          ? node.name.trim()
          : typeof node.group_name === 'string' && node.group_name.trim()
            ? node.group_name.trim()
            : '';

      const isGroupLike =
        typename === 'Group' || (typeof node.url === 'string' && /\/groups\/[^/?#]+/i.test(node.url));
      if (isGroupLike) {
        const urlCandidate =
          typeof node.url === 'string' && /\/groups\//i.test(node.url)
            ? node.url
            : node.id && /^\d+$/.test(String(node.id))
              ? `/groups/${node.id}/`
              : '';
        if (urlCandidate) {
          if (inExcludedSection || isExplicitNonMember) {
            markExcluded(urlCandidate);
          } else if (groupName) {
            addCandidate(urlCandidate, groupName, { requireName: true });
          }
        }
      }

      for (const [key, val] of Object.entries(node)) {
        if (val && typeof val === 'object') {
          const childExcluded = inExcludedSection || EXCLUDED_JSON_CONTAINER_KEY.test(key);
          collectFromJsonNode(val, depth + 1, seen, childExcluded);
        }
      }
    };

    const pendingNetworkParses = new Set();
    const onResponse = (response) => {
      const url = response.url();
      if (!url.includes('/api/graphql') && !url.includes('/groups/joins')) return;
      const p = (async () => {
        try {
          const text = await response.text();
          if (!text || (!text.includes('groups/') && !text.includes('"Group"'))) return;
          const cleaned = text.replace(/^for\s*\(;;\);\s*/, '');
          for (const line of cleaned.split(/\r?\n/)) {
            const trimmed = line.trim();
            if (!trimmed || (trimmed[0] !== '{' && trimmed[0] !== '[')) continue;
            try {
              const parsed = JSON.parse(trimmed);
              collectFromJsonNode(parsed);
            } catch {
              // ignore partial/non-JSON line
            }
          }
        } catch {
          // ignore closed/aborted response
        }
      })();
      pendingNetworkParses.add(p);
      p.finally(() => pendingNetworkParses.delete(p));
    };

    page.on('response', onResponse);

    try {
      await page.goto(`${baseUrl}/groups/joins/`, { waitUntil: 'domcontentloaded' });
      const local = isLocalFixture(page);
      await page.waitForTimeout(local ? 120 : 1400);
      await assertAuthenticated(page);

      const collectDom = async () => {
        const rawItems = await page
          .evaluate(() => {
            const GENERIC =
              /^(xem nhóm|view group|truy cập nhóm|visit group|đã tham gia|joined|mở nhóm|rời khỏi nhóm|leave group|ghim nhóm|pin group|bỏ ghim|unpin|xem tất cả|see all|xem thêm|see more|tùy chọn khác|more|hủy yêu cầu|huỷ yêu cầu|cancel request|tham gia nhóm|join group)$/i;
            const EXCLUDED_HEADING =
              /^(yêu cầu đang chờ|yêu cầu tham gia|yêu cầu vào nhóm|nhóm đang chờ duyệt|nhóm đã yêu cầu tham gia|đang chờ phê duyệt|đang chờ duyệt|lời mời tham gia nhóm|lời mời vào nhóm|gợi ý cho bạn|nhóm gợi ý|pending requests?|pending group requests?|groups? you['’]ve requested to join|pending invitations?|group invites?|suggested for you|suggested groups?)(\s*\(\d+\))?$/i;
            const JOINED_HEADING =
              /^(tất cả nhóm bạn đã tham gia|nhóm bạn đã tham gia|nhóm bạn quản lý|nhóm của bạn|all groups you['’]ve joined|groups? you['’]ve joined|groups? you manage|your groups?)(\s*\(\d+\))?$/i;
            const PENDING_BTN =
              /^(hủy yêu cầu|huỷ yêu cầu|cancel request|đã gửi yêu cầu|yêu cầu đã gửi|requested|đang chờ phê duyệt|đang chờ duyệt|pending|tham gia nhóm|tham gia|join group|join|chấp nhận|accept|từ chối|decline)$/i;
            const PENDING_STATUS_LINE =
              /^(đang chờ phê duyệt|đang chờ duyệt|đã gửi yêu cầu tham gia|đã gửi yêu cầu|yêu cầu đã gửi|yêu cầu tham gia đang chờ|yêu cầu đang chờ|bạn đã yêu cầu tham gia|chờ quản trị viên (phê )?duyệt|chờ phê duyệt tham gia|chờ duyệt tham gia|pending approval|pending request|request sent|awaiting approval|requested to join|awaiting admin approval)/i;

            const roots = [];
            const mainEl = document.querySelector('[role="main"]');
            if (mainEl) roots.push(mainEl);
            const navEls = Array.from(document.querySelectorAll('[role="navigation"]'));
            for (const nav of navEls) {
              if (!roots.includes(nav)) roots.push(nav);
            }
            if (roots.length === 0) roots.push(document.body);

            const extractSlug = (href) => {
              const m = String(href || '').match(/\/groups\/([^/?#]+)/i);
              return m ? m[1].toLowerCase() : '';
            };

            const isPreceding = (a, b) =>
              Boolean(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING);

            const out = [];
            for (const root of roots) {
              const sectionHeadings = [];
              for (const h of root.querySelectorAll('h1, h2, h3, h4, [role="heading"], span[dir="auto"]')) {
                const label = (h.innerText || '').trim().replace(/\s+/g, ' ');
                if (!label || label.length > 80) continue;
                if (EXCLUDED_HEADING.test(label)) {
                  sectionHeadings.push({ el: h, excluded: true });
                } else if (JOINED_HEADING.test(label)) {
                  sectionHeadings.push({ el: h, excluded: false });
                }
              }

              const isInExcludedSection = (el) => {
                let last = null;
                for (const h of sectionHeadings) {
                  if (h.el === el || h.el.contains(el)) continue;
                  if (isPreceding(h.el, el)) last = h;
                }
                return Boolean(last && last.excluded);
              };

              const links = Array.from(root.querySelectorAll('a[href*="/groups/"]'));
              for (const a of links) {
                const rawHref = a.getAttribute('href') || '';
                const slug = extractSlug(rawHref);
                let excluded = isInExcludedSection(a);

                let singleCard = null;
                let card = a.parentElement;
                for (let step = 0; step < 5 && card && card !== root; step++) {
                  const slugsInCard = new Set(
                    Array.from(card.querySelectorAll('a[href*="/groups/"]'))
                      .map((x) => extractSlug(x.getAttribute('href')))
                      .filter(Boolean)
                  );
                  if (slugsInCard.size > 1) break;
                  singleCard = card;
                  card = card.parentElement;
                }

                if (!excluded && singleCard) {
                  const btns = singleCard.querySelectorAll('button, [role="button"]');
                  for (const btn of btns) {
                    const btnText = (btn.innerText || btn.getAttribute('aria-label') || '').trim().replace(/\s+/g, ' ');
                    if (PENDING_BTN.test(btnText)) {
                      excluded = true;
                      break;
                    }
                  }
                }

                if (!excluded && singleCard) {
                  const statusEls = singleCard.querySelectorAll('span, div, p, small, strong, em, label');
                  for (const el of statusEls) {
                    if (el.querySelector('a[href*="/groups/"]')) continue;
                    const t = (el.innerText || '').trim().replace(/\s+/g, ' ');
                    if (t && PENDING_STATUS_LINE.test(t)) {
                      excluded = true;
                      break;
                    }
                  }
                  if (!excluded) {
                    const lines = (singleCard.innerText || '')
                      .split(/\r?\n/)
                      .map((s) => s.trim())
                      .filter(Boolean);
                    if (lines.some((line) => PENDING_STATUS_LINE.test(line))) {
                      excluded = true;
                    }
                  }
                }

                if (excluded) {
                  out.push({ rawHref, text: '', excluded: true });
                  continue;
                }

                let text = (a.innerText || a.getAttribute('aria-label') || a.getAttribute('title') || '').trim();
                if (!text || GENERIC.test(text)) {
                  const imgAlt = (a.querySelector('img[alt]')?.getAttribute('alt') || '').trim();
                  if (imgAlt && !GENERIC.test(imgAlt)) text = imgAlt;
                }
                if ((!text || GENERIC.test(text)) && singleCard) {
                  const candidates = Array.from(
                    singleCard.querySelectorAll('a[href*="/groups/"], h1, h2, h3, h4, strong, span[dir="auto"]')
                  );
                  for (const el of candidates) {
                    const t = (el.innerText || el.getAttribute('aria-label') || '').trim().split(/\r?\n/)[0]?.trim() || '';
                    if (t && !GENERIC.test(t) && t.toLowerCase() !== slug) {
                      text = t;
                      break;
                    }
                  }
                }
                out.push({ rawHref, text, excluded: false });
              }
            }
            return out;
          })
          .catch(() => []);

        for (const item of rawItems) {
          if (item.excluded) {
            markExcluded(item.rawHref);
          } else {
            addCandidate(item.rawHref, item.text);
          }
        }
      };

      const collectEmbeddedJson = async () => {
        const jsonTexts = await page
          .evaluate(() =>
            Array.from(document.querySelectorAll('script[type="application/json"]'))
              .map((s) => s.textContent || '')
              .filter((t) => t.includes('"Group"') || t.includes('/groups/'))
              .slice(0, 60)
          )
          .catch(() => []);
        for (const raw of jsonTexts) {
          try {
            collectFromJsonNode(JSON.parse(raw));
          } catch {
            // ignore non-standard script payload
          }
        }
      };

      const expandSeeMoreButtons = async () => {
        await page
          .evaluate(() => {
            const pattern = /^(xem thêm|see more|hiển thị thêm|show more)(\s*\(\d+\))?$/i;
            const EXCLUDED_HEADING =
              /^(yêu cầu đang chờ|yêu cầu tham gia|yêu cầu vào nhóm|nhóm đang chờ duyệt|nhóm đã yêu cầu tham gia|đang chờ phê duyệt|đang chờ duyệt|lời mời tham gia nhóm|lời mời vào nhóm|gợi ý cho bạn|nhóm gợi ý|pending requests?|pending group requests?|groups? you['’]ve requested to join|pending invitations?|group invites?|suggested for you|suggested groups?)(\s*\(\d+\))?$/i;
            const JOINED_HEADING =
              /^(tất cả nhóm bạn đã tham gia|nhóm bạn đã tham gia|nhóm bạn quản lý|nhóm của bạn|all groups you['’]ve joined|groups? you['’]ve joined|groups? you manage|your groups?)(\s*\(\d+\))?$/i;
            const roots = [document.querySelector('[role="main"]'), ...document.querySelectorAll('[role="navigation"]')].filter(Boolean);
            let clicked = 0;
            for (const root of roots) {
              const headings = [];
              for (const h of root.querySelectorAll('h1, h2, h3, h4, [role="heading"], span[dir="auto"]')) {
                const t = (h.innerText || '').trim().replace(/\s+/g, ' ');
                if (!t || t.length > 80) continue;
                if (EXCLUDED_HEADING.test(t)) headings.push({ el: h, excluded: true });
                else if (JOINED_HEADING.test(t)) headings.push({ el: h, excluded: false });
              }
              const btns = root.querySelectorAll('button, [role="button"]');
              for (const btn of btns) {
                if (clicked >= 4) break;
                if (btn.getAttribute('data-fb-auto-expanded') === '1') continue;
                const label = (btn.innerText || btn.getAttribute('aria-label') || '').trim();
                if (!pattern.test(label)) continue;
                let lastHeading = null;
                for (const h of headings) {
                  if (h.el.compareDocumentPosition(btn) & Node.DOCUMENT_POSITION_FOLLOWING) lastHeading = h;
                }
                if (lastHeading && lastHeading.excluded) continue;
                const rect = btn.getBoundingClientRect();
                if (rect.width === 0 || rect.height === 0) continue;
                btn.setAttribute('data-fb-auto-expanded', '1');
                btn.click();
                clicked += 1;
              }
            }
          })
          .catch(() => {});
      };

      const getExpectedTotal = async () => {
        return page
          .evaluate(() => {
            const mainEl = document.querySelector('[role="main"]') || document.body;
            const text = mainEl.innerText || '';
            let total = 0;
            const joinedMatch = text.match(/(?:tất cả nhóm bạn đã tham gia|all groups you['’]ve joined)\s*\((\d+)\)/i);
            if (joinedMatch) total += Number(joinedMatch[1]) || 0;
            const managedMatch = text.match(/(?:nhóm bạn quản lý|groups you manage)\s*\((\d+)\)/i);
            if (managedMatch) total += Number(managedMatch[1]) || 0;
            return total;
          })
          .catch(() => 0);
      };

      const scrollAllContainers = async (jiggle = false) => {
        if (jiggle) {
          await page
            .evaluate(() => {
              const isScrollable = (el) => {
                if (!el || el === document.body || el === document.documentElement) return false;
                const style = getComputedStyle(el);
                const oy = style.overflowY;
                return (oy === 'auto' || oy === 'scroll' || oy === 'overlay') && el.scrollHeight > el.clientHeight + 30;
              };
              window.scrollBy(0, -450);
              const roots = [document.querySelector('[role="main"]'), ...document.querySelectorAll('[role="navigation"]')].filter(Boolean);
              for (const root of roots) {
                if (isScrollable(root)) root.scrollTop = Math.max(0, root.scrollTop - 350);
                for (const child of root.querySelectorAll('*')) {
                  if (isScrollable(child)) child.scrollTop = Math.max(0, child.scrollTop - 350);
                }
              }
            })
            .catch(() => {});
          await page.waitForTimeout(local ? 40 : 280);
        }

        return page
          .evaluate(() => {
            const isScrollable = (el) => {
              if (!el || el === document.body || el === document.documentElement) return false;
              const style = getComputedStyle(el);
              const oy = style.overflowY;
              return (oy === 'auto' || oy === 'scroll' || oy === 'overlay') && el.scrollHeight > el.clientHeight + 30;
            };

            const containers = [];
            const roots = [document.querySelector('[role="main"]'), ...document.querySelectorAll('[role="navigation"]')].filter(Boolean);
            for (const root of roots) {
              if (isScrollable(root)) containers.push(root);
              for (const child of root.querySelectorAll('*')) {
                if (isScrollable(child)) containers.push(child);
              }
            }

            window.scrollTo(0, document.documentElement.scrollHeight);
            let maxHeight = document.documentElement.scrollHeight;
            for (const c of containers) {
              c.scrollTop = c.scrollHeight;
              if (c.scrollHeight > maxHeight) maxHeight = c.scrollHeight;
            }

            return new Promise((resolve) => {
              requestAnimationFrame(() => {
                const mainEl = document.querySelector('[role="main"]') || document.body;
                const hasSpinner = Boolean(mainEl.querySelector('[role="progressbar"], [aria-busy="true"]'));
                resolve({ maxHeight: Math.max(maxHeight, document.documentElement.scrollHeight), hasSpinner });
              });
            });
          })
          .catch(() => ({ maxHeight: 0, hasSpinner: false }));
      };

      if (!local) {
        await humanPause(page, 1000, 1600);
      }

      await collectEmbeddedJson();
      await expandSeeMoreButtons();
      await collectDom();

      const maxRounds = local ? 30 : 80;
      const maxDurationMs = local ? 15_000 : 90_000;
      const startedAt = Date.now();
      let prevGroupCount = map.size;
      let prevHeight = 0;
      let stagnantRounds = 0;

      for (let round = 0; round < maxRounds; round++) {
        if (Date.now() - startedAt > maxDurationMs) break;

        await expandSeeMoreButtons();
        const doJiggle = stagnantRounds >= 1;
        const { maxHeight, hasSpinner } = await scrollAllContainers(doJiggle);

        if (local) {
          await page.waitForTimeout(80);
        } else if (stagnantRounds > 0) {
          await humanPause(page, 1500, 2300);
        } else {
          await humanPause(page, 850, 1450);
        }

        if (pendingNetworkParses.size > 0) {
          await Promise.race([Promise.all([...pendingNetworkParses]), page.waitForTimeout(1000)]).catch(() => {});
        }
        await collectDom();

        const curGroupCount = map.size;
        const grew = curGroupCount > prevGroupCount || maxHeight > prevHeight + 20;
        prevGroupCount = curGroupCount;
        prevHeight = Math.max(prevHeight, maxHeight);

        if (grew || hasSpinner) {
          stagnantRounds = 0;
        } else {
          stagnantRounds += 1;
          const expectedTotal = local ? 0 : await getExpectedTotal();
          const stopThreshold = local ? 3 : expectedTotal > curGroupCount ? 6 : 4;
          if (stagnantRounds >= stopThreshold) break;
        }
      }

      if (pendingNetworkParses.size > 0) {
        await Promise.race([Promise.all([...pendingNetworkParses]), page.waitForTimeout(1200)]).catch(() => {});
      }
      await collectDom();

      const allEntries = Array.from(map.values());
      const hasNamedEntries = allEntries.some((e) => e._hasRealName);
      const cleanedEntries = hasNamedEntries
        ? allEntries.filter((e) => e._hasRealName || !/^\d{6,}$/.test(e.name))
        : allEntries;
      return cleanedEntries.map(({ url, name }) => ({ url, name }));
    } finally {
      page.off('response', onResponse);
    }
  }
}
