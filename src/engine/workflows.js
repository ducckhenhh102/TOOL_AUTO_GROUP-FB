import fs from 'node:fs/promises';
import path from 'node:path';
import { getLocalDateKey, isWithinActiveHours, normalizeGroupUrl, parseTimeRangeSlot } from '../core/normalize.js';
import {
  cleanApprovedPostUrl,
  hasQuota,
  isOwnPostCommentNotification,
  selectBumpCandidateForGroup,
  selectCrossCommentCandidatesForAccount,
  selectDueGroupsForSlot,
  selectFallbackSweepPosts,
  shouldReplyToComment,
} from '../core/rules.js';
import { pickTemplate } from '../core/spintax.js';
import { PRIORITY } from './account-queue.js';

function randomBetweenMs(minSec, maxSec, rng) {
  const min = Math.max(0, minSec) * 1000;
  const max = Math.max(min, maxSec * 1000);
  return Math.round(min + rng() * (max - min));
}

function normalizeUrlBase(url) {
  return String(url || '').split('?')[0].replace(/\/+$/, '').toLowerCase();
}

function toCanonicalPostScanUrl(rawHref) {
  if (!rawHref || typeof rawHref !== 'string') return '';
  let parsed;
  try {
    parsed = new URL(rawHref);
  } catch {
    return rawHref;
  }
  const host = parsed.hostname.toLowerCase();
  if (host === '127.0.0.1' || host === 'localhost') return rawHref;
  const grp = normalizeGroupUrl(rawHref);
  if (!grp) return rawHref;
  const pathPid = parsed.pathname.match(/\/(?:posts|permalink)\/(\d+)/i)?.[1] || '';
  const paramPid =
    parsed.searchParams.get('post_id') ||
    parsed.searchParams.get('multi_permalinks')?.split(',')[0]?.trim() ||
    '';
  const pid = pathPid || (/^\d+$/.test(paramPid) ? paramPid : '');
  if (!pid) return rawHref;
  const cid = parsed.searchParams.get('comment_id') || '';
  return cid ? `${grp}/posts/${pid}/?comment_id=${encodeURIComponent(cid)}` : `${grp}/posts/${pid}/`;
}

/**
 * Coordinates the 3 core Facebook automation workflows across accounts.
 */
export class WorkflowRunner {
  constructor({ store, browserManager, adapter, queue, sleep, rng = Math.random, now = Date.now }) {
    this.store = store;
    this.browserManager = browserManager;
    this.adapter = adapter;
    this.queue = queue;
    this.sleep = sleep || ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.rng = rng;
    this.now = now;
    this._inFlightPostKeys = new Set();
    this._inFlightCrossPostIds = new Set();
  }

  _resolveEffectiveSlot(slot, manual, nowMs, dailyPostSlots = []) {
    if (!manual && slot) return slot;
    const d = new Date(nowMs);
    const nowMin = d.getHours() * 60 + d.getMinutes();
    let bestSlot = null;
    let bestDiff = Infinity;
    for (const s of dailyPostSlots) {
      const parsed = parseTimeRangeSlot(s);
      if (!parsed) continue;
      if (parsed.isRange && nowMin >= parsed.startMin && nowMin < parsed.endMin) {
        return parsed.canonical;
      }
      const diff = Math.abs(nowMin - parsed.startMin);
      if (diff <= 60 && diff < bestDiff) {
        bestDiff = diff;
        bestSlot = parsed.canonical;
      }
    }
    if (bestSlot) return bestSlot;
    return `manual-${String(d.getHours()).padStart(2, '0')}`;
  }

  _isPastWindow(windowEndMs) {
    return Boolean(windowEndMs && this.now() >= windowEndMs);
  }

  _isInterrupted(accountId, windowEndMs = null) {
    if (this._isPastWindow(windowEndMs)) return true;
    const s = this.store.getSettings();
    const acc = this.store.getAccount(accountId);
    return Boolean(
      s.masterPaused ||
        !acc ||
        !acc.enabled ||
        acc.status === 'PAUSED' ||
        this.browserManager.isManualLoginActive(accountId)
    );
  }

  async _interruptibleSleep(accountId, totalMs, windowEndMs = null) {
    let remaining = totalMs;
    while (remaining > 0) {
      if (this._isInterrupted(accountId, windowEndMs)) return false;
      const step = Math.min(remaining, 1000);
      await this.sleep(step);
      remaining -= step;
    }
    return !this._isInterrupted(accountId, windowEndMs);
  }

  _activeAccounts() {
    return this.store
      .listAccounts()
      .filter((a) => a.enabled && a.status !== 'PAUSED' && a.status !== 'NEEDS_ATTENTION' && a.status !== 'NOT_LOGGED_IN');
  }

  _orderAndStaggerAccounts(accounts, settings, manual) {
    if (manual || accounts.length <= 1) {
      return accounts.map((acc) => ({ acc, staggerMs: 0 }));
    }
    const shuffled = [...accounts];
    for (let i = shuffled.length - 1; i > 0; i--) {
      const j = Math.min(i, Math.floor(this.rng() * (i + 1)));
      [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]];
    }
    let cumulativeMs = 0;
    return shuffled.map((acc, idx) => {
      if (idx > 0) {
        cumulativeMs += randomBetweenMs(
          settings.accountStaggerMinSec ?? 30,
          settings.accountStaggerMaxSec ?? 90,
          this.rng
        );
      }
      return { acc, staggerMs: cumulativeMs };
    });
  }

  async _resolveTemplateImages(images, { single = false } = {}) {
    if (!Array.isArray(images) || images.length === 0 || !this.store.mediaDir) return [];
    const valid = [];
    for (const name of images) {
      const safe = path.basename(String(name || '').trim());
      if (!safe) continue;
      const fullPath = path.join(this.store.mediaDir, safe);
      try {
        await fs.access(fullPath);
        valid.push(fullPath);
      } catch {
        // skip missing image file
      }
    }
    if (single && valid.length > 1) {
      const idx = Math.min(valid.length - 1, Math.floor(this.rng() * valid.length));
      return [valid[idx]];
    }
    return single ? valid.slice(0, 1) : valid;
  }

  async _waitAccountStagger(accountId, flow, staggerMs, windowEndMs = null) {
    if (staggerMs <= 0) return !this._isPastWindow(windowEndMs);
    if (this._isPastWindow(windowEndMs)) return false;
    this.store.addLog({
      level: 'info',
      accountId,
      flow,
      message: `Lệch pha đa tài khoản: chờ ${Math.round(staggerMs / 1000)}s trước khi bắt đầu...`,
    });
    return this._interruptibleSleep(accountId, staggerMs, windowEndMs);
  }

  async runDailyPostSlot(slot, { manual = false, accountId = null, windowEndMs = null } = {}) {
    const settings = this.store.getSettings();
    const nowMs = this.now();
    const dateKey = getLocalDateKey(new Date(nowMs));
    const effectiveSlot = this._resolveEffectiveSlot(slot, manual, nowMs, settings.dailyPostSlots || []);
    let accounts = this._activeAccounts();
    if (accountId) {
      accounts = accounts.filter((a) => a.id === accountId);
    }
    const staggeredAccounts = this._orderAndStaggerAccounts(accounts, settings, manual);
    const postTemplates = this.store.listTemplates('post');
    const summary = { posted: 0, pending: 0, skipped: 0 };

    if (postTemplates.filter((t) => t.enabled !== false).length === 0) {
      this.store.addLog({ level: 'warn', flow: 'post', message: 'Chưa có mẫu bài đăng chữ nào được bật.' });
      return summary;
    }

    await Promise.all(
      staggeredAccounts.map(({ acc, staggerMs }) =>
        this.queue.enqueue(acc.id, {
          kind: 'post',
          priority: PRIORITY.POST,
          label: `Đăng bài lượt ${effectiveSlot}`,
          run: async () => {
            const completedKeys = this.store.getCompletedSlotKeys();
            const onePerGroupPerDay = (settings.maxPostsPerGroupPerDay ?? 1) === 1;
            // Strictly scope to ONLY groups owned by this exact account
            const accOwnGroups = this.store.listGroups().filter((g) => g.accountId === acc.id && g.enabled !== false);
            const rawDue = selectDueGroupsForSlot(accOwnGroups, acc.id, dateKey, effectiveSlot, completedKeys, this.rng);
            const seenUrls = new Set();
            const dueGroups = rawDue.filter((g) => {
              if (!g || g.accountId !== acc.id) return false;
              const norm = normalizeGroupUrl(g.url) || g.url;
              if (seenUrls.has(norm)) return false;
              seenUrls.add(norm);
              if (onePerGroupPerDay && this.store.hasPostedGroupOnDate(acc.id, g.id, g.url, dateKey)) {
                return false;
              }
              return !this.store.hasPostedInSlotOrCooldown(acc.id, g.id, g.url, dateKey, effectiveSlot, this.now(), 60);
            });
            if (dueGroups.length === 0) return;

            if (this._isPastWindow(windowEndMs)) {
              this.store.addLog({
                level: 'info',
                accountId: acc.id,
                flow: 'post',
                message: `Đã hết khoảng giờ đăng ${effectiveSlot} — tự động dừng lượt này.`,
              });
              return;
            }
            if (staggerMs > 0 && !(await this._waitAccountStagger(acc.id, 'post', staggerMs, windowEndMs))) return;

            await this.browserManager.withAccountPage(acc.id, { headless: settings.headless }, async (page) => {
              for (let i = 0; i < dueGroups.length; i++) {
                if (this._isPastWindow(windowEndMs)) {
                  this.store.addLog({
                    level: 'info',
                    accountId: acc.id,
                    flow: 'post',
                    message: `Đã hết khoảng giờ đăng ${effectiveSlot} — tự động dừng lượt này.`,
                  });
                  break;
                }
                if (this._isInterrupted(acc.id, windowEndMs)) break;
                const grp = dueGroups[i];
                if (!grp || grp.accountId !== acc.id) continue;
                const normUrl = normalizeGroupUrl(grp.url) || grp.url;
                const lockKey = onePerGroupPerDay
                  ? `${acc.id}:${normUrl}:${dateKey}`
                  : `${acc.id}:${normUrl}:${dateKey}:${effectiveSlot}`;
                const alreadyToday =
                  onePerGroupPerDay && this.store.hasPostedGroupOnDate(acc.id, grp.id, grp.url, dateKey);
                if (
                  this._inFlightPostKeys.has(lockKey) ||
                  alreadyToday ||
                  this.store.hasPostedInSlotOrCooldown(acc.id, grp.id, grp.url, dateKey, effectiveSlot, this.now(), 60)
                ) {
                  summary.skipped += 1;
                  this.store.addLog({
                    level: 'info',
                    accountId: acc.id,
                    flow: 'post',
                    message: alreadyToday
                      ? `Bỏ qua "${grp.name}" vì hôm nay nhóm này đã đăng rồi.`
                      : `Bỏ qua "${grp.name}" vì nick này đã đăng trong khung giờ ${effectiveSlot}.`,
                  });
                  continue;
                }

                const stats = this.store.getDailyStats(acc.id, dateKey);
                if (!hasQuota(stats, 'post', settings)) {
                  this.store.addLog({
                    level: 'warn',
                    accountId: acc.id,
                    flow: 'post',
                    message: `Nick "${acc.name}" đã đạt giới hạn ${settings.maxPostsPerDay} bài/ngày.`,
                  });
                  break;
                }

                const picked = pickTemplate(this.store.listTemplates('post'), this.store.getLastUsedTemplateId('post'), this.rng);
                if (!picked) break;
                this.store.markTemplateUsed('post', picked.id);
                const imagePaths = await this._resolveTemplateImages(picked.images, { single: false });

                this._inFlightPostKeys.add(lockKey);
                let result;
                try {
                  result = await this.adapter.postDiscussionToGroup(page, grp.url, picked.renderedText, {
                    imagePaths,
                    authorName: acc.fbProfileName || '',
                    authorUrl: acc.fbProfileUrl || '',
                  });
                } finally {
                  this._inFlightPostKeys.delete(lockKey);
                }
                this.store.markSlotDone(grp.id, dateKey, effectiveSlot, acc.id, grp.url);

                if (result.status === 'SKIPPED_NO_DISCUSSION') {
                  summary.skipped += 1;
                  this.store.addLog({
                    level: 'warn',
                    accountId: acc.id,
                    flow: 'post',
                    message: `Bỏ qua nhóm "${grp.name}": ${result.reason}`,
                  });
                } else if (result.status === 'PENDING_APPROVAL') {
                  summary.pending += 1;
                  this.store.incrementDailyStat(acc.id, 'post', dateKey);
                  const shouldAutoDisable = settings.autoDisableModeratedGroups !== false;
                  this.store.updateGroup(grp.id, {
                    lastPostedAt: this.now(),
                    ...(shouldAutoDisable ? { enabled: false, disabledReason: 'Nhóm bắt duyệt bài' } : {}),
                  });
                  this.store.addPost({
                    accountId: acc.id,
                    groupId: grp.id,
                    groupUrl: grp.url,
                    groupName: grp.name,
                    postUrl: '',
                    contentSnippet: picked.renderedText,
                    status: 'PENDING_APPROVAL',
                    slotKey: `${dateKey}:${effectiveSlot}`,
                    createdAt: this.now(),
                  });
                  this.store.addLog({
                    level: shouldAutoDisable ? 'warn' : 'info',
                    accountId: acc.id,
                    flow: 'post',
                    message: shouldAutoDisable
                      ? `Đã gửi bài vào "${grp.name}" (chờ QTV duyệt) — đã tự động tắt nhóm này để các lượt/ngày sau không đăng lại.`
                      : `Đã gửi bài vào "${grp.name}" (đang chờ quản trị viên duyệt).`,
                  });
                } else {
                  summary.posted += 1;
                  this.store.incrementDailyStat(acc.id, 'post', dateKey);
                  this.store.updateGroup(grp.id, { lastPostedAt: this.now() });
                  this.store.addPost({
                    accountId: acc.id,
                    groupId: grp.id,
                    groupUrl: grp.url,
                    groupName: grp.name,
                    postUrl: result.postUrl || '',
                    contentSnippet: picked.renderedText,
                    status: 'TRACKED',
                    slotKey: `${dateKey}:${effectiveSlot}`,
                    createdAt: this.now(),
                  });
                  this.store.addLog({
                    level: 'info',
                    accountId: acc.id,
                    flow: 'post',
                    message: result.postUrl
                      ? `Đã đăng bài thành công vào "${grp.name}" — Link: ${result.postUrl}`
                      : `Đã đăng bài thành công vào "${grp.name}" (chưa lấy được link ngay).`,
                  });
                }

                if (i < dueGroups.length - 1) {
                  const ok = await this._interruptibleSleep(
                    acc.id,
                    randomBetweenMs(settings.postDelayMinSec, settings.postDelayMaxSec, this.rng),
                    windowEndMs
                  );
                  if (!ok) {
                    if (this._isPastWindow(windowEndMs)) {
                      this.store.addLog({
                        level: 'info',
                        accountId: acc.id,
                        flow: 'post',
                        message: `Đã hết khoảng giờ đăng ${effectiveSlot} — tự động dừng lượt này.`,
                      });
                    }
                    break;
                  }
                }
              }
            });
          },
        })
      )
    );

    return summary;
  }

  async _verifyOwnPostOnPage(page, acc, targetUrl, { expectedSnippet = '' } = {}) {
    if (typeof this.adapter?.verifyPostAuthoredBy !== 'function') {
      return { allowed: true, status: 'skipped', navigated: false, postAuthor: null };
    }
    if (typeof page?.goto === 'function') {
      await page.goto(targetUrl, { waitUntil: 'domcontentloaded' });
      const isLocal = /^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?\//i.test(page.url?.() || '');
      if (isLocal) {
        await page.waitForTimeout?.(250);
      } else {
        await page
          .waitForSelector?.(
            '[role="dialog"] [role="article"], [role="main"] [role="article"], [data-ad-rendering-role="profile_name"]',
            { timeout: 7000 }
          )
          .catch(() => {});
        await page.waitForTimeout?.(1200);
      }
    }
    const freshAcc = this.store.getAccount(acc.id) || acc;
    const check = await this.adapter.verifyPostAuthoredBy(page, freshAcc, { targetUrl, expectedSnippet });
    if (check?.detectedAccount && (check.detectedAccount.fbProfileName || check.detectedAccount.fbProfileUrl)) {
      this.store.upsertAccount({
        id: acc.id,
        ...(check.detectedAccount.fbProfileName && !freshAcc.fbProfileName ? { fbProfileName: check.detectedAccount.fbProfileName } : {}),
        ...(check.detectedAccount.fbProfileUrl && !freshAcc.fbProfileUrl ? { fbProfileUrl: check.detectedAccount.fbProfileUrl } : {}),
      });
    }
    return { ...check, navigated: true };
  }

  handlePostApprovalNotification(accountId, notif) {
    if (!notif?.href) return { promoted: false };
    const cleanUrl = cleanApprovedPostUrl(notif.href) || notif.href;
    const notifGroup = normalizeGroupUrl(cleanUrl) || normalizeGroupUrl(notif.href);
    const extractPid = (u) => {
      try {
        const parsed = new URL(String(u || ''));
        const m = parsed.pathname.match(/\/(?:posts|permalink)\/(\d+)/i);
        if (m) return m[1];
        return parsed.searchParams.get('post_id') || parsed.searchParams.get('multi_permalinks')?.split(',')[0] || '';
      } catch {
        return '';
      }
    };
    const normBase = (u) => {
      try {
        const parsed = new URL(String(u || ''));
        return `${parsed.origin}${parsed.pathname}`.replace(/\/+$/, '');
      } catch {
        return String(u || '').trim();
      }
    };

    const notifPid = extractPid(cleanUrl) || extractPid(notif.href);
    const cleanBase = normBase(cleanUrl);
    const existingTracked = this.store.listPosts().find(
      (p) =>
        p.accountId === accountId &&
        p.status === 'TRACKED' &&
        p.postUrl &&
        (normBase(p.postUrl) === cleanBase || (notifPid && extractPid(p.postUrl) === notifPid))
    );
    if (existingTracked) {
      if (!existingTracked.approvedAt) {
        this.store.updatePost(existingTracked.id, { approvedAt: this.now() });
      }
      return { promoted: false, alreadyTracked: true, postId: existingTracked.id };
    }

    const matched = this.store.findPendingPostMatch(accountId, notif.text || '', '', cleanUrl);
    if (matched) {
      this.store.updatePost(matched.id, {
        status: 'TRACKED',
        postUrl: cleanUrl,
        approvedAt: this.now(),
      });
      this.store.addLog({
        level: 'info',
        accountId,
        flow: 'post',
        message: `Bài chờ duyệt tại "${matched.groupName || 'nhóm'}" đã được quản trị viên duyệt — đã cập nhật bảng sang Đang theo dõi.`,
      });
      return { promoted: true, postId: matched.id };
    }

    // If user posted manually (or pending row was removed) in a selected enabled group, auto-add to table!
    if (notifGroup && /\/(?:posts|permalink)\/\d+/i.test(cleanUrl)) {
      const grp = this.store
        .listGroups()
        .find((g) => g.accountId === accountId && g.enabled !== false && normalizeGroupUrl(g.url) === notifGroup);
      if (grp) {
        const created = this.store.addPost({
          accountId,
          groupId: grp.id,
          groupUrl: notifGroup,
          groupName: grp.name || notifGroup.split('/groups/')[1] || 'Nhóm Facebook',
          postUrl: cleanUrl,
          contentSnippet: String(notif.text || 'Bài viết đã được quản trị viên duyệt').slice(0, 100),
          status: 'TRACKED',
          approvedAt: this.now(),
          createdAt: this.now(),
        });
        this.store.addLog({
          level: 'info',
          accountId,
          flow: 'post',
          message: `Phát hiện bài vừa được quản trị viên duyệt tại "${grp.name || notifGroup}" — đã thêm vào bảng theo dõi.`,
        });
        return { promoted: true, created: true, postId: created.id };
      }
    }

    return { promoted: false };
  }

  async runNotificationAndReplyScan({ manual = false, includeFallback = true, accountId = null } = {}) {
    const settings = this.store.getSettings();
    const nowMs = this.now();
    const dateKey = getLocalDateKey(new Date(nowMs));
    const allAccounts = this.store.listAccounts();
    let activeAccounts = this._activeAccounts();
    if (accountId) {
      activeAccounts = activeAccounts.filter((a) => a.id === accountId);
    }
    const replyTemplates = this.store.listTemplates('reply');
    const summary = { replied: 0, promoted: 0 };

    if (replyTemplates.filter((t) => t.enabled !== false).length === 0) {
      this.store.addLog({ level: 'warn', flow: 'reply', message: 'Chưa có mẫu trả lời bình luận khách nào được bật.' });
      return summary;
    }

    // Expire stale pending posts (> pendingExpireDays)
    const expireMs = (settings.pendingExpireDays ?? 7) * 24 * 3600_000;
    for (const p of this.store.listPosts()) {
      if (p.status === 'PENDING_APPROVAL' && nowMs - (p.createdAt || 0) > expireMs) {
        this.store.updatePost(p.id, { status: 'STOPPED' });
      }
    }

    const extractPostNumericId = (u) => {
      const str = String(u || '');
      const pathMatch = str.match(/\/(?:posts|permalink)\/(\d+)/i);
      if (pathMatch) return pathMatch[1];
      try {
        const parsed = new URL(str);
        return parsed.searchParams.get('post_id') || '';
      } catch {
        return '';
      }
    };

    const extractCommentId = (u) => {
      try {
        return new URL(String(u || '')).searchParams.get('comment_id') || '';
      } catch {
        return '';
      }
    };

    await Promise.all(
      activeAccounts.map((acc) =>
        this.queue.enqueue(acc.id, {
          kind: 'reply',
          priority: PRIORITY.REPLY,
          label: 'Quét thông báo & trả lời bình luận',
          run: async () => {
            await this.browserManager.withAccountPage(acc.id, { headless: settings.headless }, async (page) => {
              this.store.addLog({ level: 'info', accountId: acc.id, flow: 'reply', message: `Đang quét thông báo & bình luận cho "${acc.name}"...` });
              const { commentNotifications, approvalNotifications } = await this.adapter.scanNotifications(page);

              for (const approval of approvalNotifications) {
                const res = this.handlePostApprovalNotification(acc.id, approval);
                if (res.promoted) summary.promoted += 1;
              }

              const allAccPosts = this.store.listPosts().filter((p) => p.accountId === acc.id && p.postUrl);
              const accPosts = allAccPosts.filter((p) => p.status === 'TRACKED');
              const enabledGroups = this.store.listGroups().filter((g) => g.accountId === acc.id && g.enabled !== false);
              const repliedSet = this.store.getRepliedKeySet();
              const targetPostsMap = new Map();

              for (const notif of commentNotifications) {
                const notifCid = extractCommentId(notif.href);
                if (notifCid && repliedSet.has(notifCid)) continue;

                const notifBase = normalizeUrlBase(notif.href);
                const notifPid = extractPostNumericId(notif.href);
                const notifGroup = normalizeGroupUrl(notif.href);
                const isStrictOwnPost = isOwnPostCommentNotification(notif.href, notif.text);

                // 1. Check posts already known for this account (if user manually STOPPED a post, do not re-create it)
                const anyKnownPost = allAccPosts.find(
                  (p) => normalizeUrlBase(p.postUrl) === notifBase || (notifPid && extractPostNumericId(p.postUrl) === notifPid)
                );
                if (anyKnownPost && anyKnownPost.status === 'STOPPED') continue;
                let matchedPost = anyKnownPost && anyKnownPost.status === 'TRACKED' ? anyKnownPost : null;

                // Reject explicitly non-own-post notifications (e.g. group_comment_follow / other author)
                if (!matchedPost && !isStrictOwnPost) continue;
                if (matchedPost) {
                  let nt = '';
                  try {
                    nt = (new URL(notif.href).searchParams.get('notif_t') || '').toLowerCase();
                  } catch {
                    // ignore
                  }
                  if (nt && nt !== 'group_comment') continue;
                }

                // 2. If user posted MANUALLY in one of their SELECTED (enabled) groups, verify ownership on-page before saving!
                if (!matchedPost && isStrictOwnPost && notifGroup && notifPid) {
                  const grp = enabledGroups.find((g) => normalizeGroupUrl(g.url) === notifGroup);
                  if (grp) {
                    const canonicalPostUrl = `${notifGroup}/posts/${notifPid}`;
                    const pendingKey = `candidate:${notifPid}`;
                    if (!targetPostsMap.has(pendingKey)) {
                      targetPostsMap.set(pendingKey, {
                        post: null,
                        pendingCreate: {
                          accountId: acc.id,
                          groupId: grp.id,
                          groupUrl: notifGroup,
                          groupName: grp.name || notifGroup.split('/groups/')[1] || 'Nhóm Facebook',
                          postUrl: canonicalPostUrl,
                          contentSnippet: String(notif.text || 'Bài đăng thủ công của tài khoản').slice(0, 100),
                          status: 'TRACKED',
                          createdAt: this.now(),
                        },
                        scanUrl: toCanonicalPostScanUrl(notif.href),
                      });
                    }
                  }
                }

                if (matchedPost) {
                  targetPostsMap.set(matchedPost.id, {
                    post: matchedPost,
                    pendingCreate: null,
                    scanUrl: toCanonicalPostScanUrl(notif.href),
                  });
                }
              }

              if (manual) {
                const trackWindowMs = (settings.trackWindowDays ?? 7) * 24 * 3600_000;
                for (const p of accPosts) {
                  if (nowMs - (p.createdAt || 0) <= trackWindowMs && !targetPostsMap.has(p.id)) {
                    targetPostsMap.set(p.id, { post: p, pendingCreate: null, scanUrl: p.postUrl });
                  }
                }
              } else if (includeFallback) {
                for (const p of selectFallbackSweepPosts(accPosts, nowMs, settings)) {
                  if (!targetPostsMap.has(p.id)) {
                    targetPostsMap.set(p.id, { post: p, pendingCreate: null, scanUrl: p.postUrl });
                  }
                }
              }

              let foundComments = 0;
              for (const entry of targetPostsMap.values()) {
                if (this._isInterrupted(acc.id)) break;
                if (!hasQuota(this.store.getDailyStats(acc.id, dateKey), 'reply', settings)) {
                  this.store.addLog({
                    level: 'warn',
                    accountId: acc.id,
                    flow: 'reply',
                    message: `Nick "${acc.name}" đã đạt giới hạn ${settings.maxRepliesPerDay} lượt trả lời/ngày.`,
                  });
                  break;
                }

                const { scanUrl, pendingCreate } = entry;
                let { post } = entry;

                // Posts published directly by our own tool (non-empty slotKey) are already verified as own posts;
                // skip brittle DOM author scraping that can misread Facebook sidebar contacts.
                let alreadyNavigated = false;
                if (!post || !post.slotKey) {
                  const ownership = await this._verifyOwnPostOnPage(page, acc, scanUrl, {
                    expectedSnippet: post?.contentSnippet || '',
                  });
                  alreadyNavigated = Boolean(ownership.navigated);
                  if (!ownership.allowed) {
                    if (post && ownership.status === 'mismatch') {
                      this.store.updatePost(post.id, { status: 'STOPPED', bumpEnabled: false });
                    }
                    const otherAuthor = ownership.postAuthor?.authorName || 'người khác';
                    this.store.addLog({
                      level: 'warn',
                      accountId: acc.id,
                      flow: 'reply',
                      message: `Chặn trả lời: bài viết là của "${otherAuthor}", không phải của "${acc.name}"${post && ownership.status === 'mismatch' ? ' — đã ngừng theo dõi bài này' : ''}.`,
                    });
                    continue;
                  }
                }

                if (!post && pendingCreate) {
                  post = this.store.addPost(pendingCreate);
                  accPosts.unshift(post);
                }
                if (!post) continue;

                const comments = await this.adapter.extractPostComments(page, scanUrl, { alreadyOnPage: alreadyNavigated });
                foundComments += comments.length;
                this.store.updatePost(post.id, { lastScannedAt: this.now() });
                let currentReplyCount = post.replyCount || 0;

                for (const c of comments) {
                  if (this._isInterrupted(acc.id)) break;
                  if (!hasQuota(this.store.getDailyStats(acc.id, dateKey), 'reply', settings)) break;
                  // Skip only the post owner's own comments; reply to everyone else (including sibling cross-comments)
                  const decision = shouldReplyToComment(c, post.id, [acc], this.store.getRepliedKeySet());
                  if (!decision.reply) continue;

                  const picked = pickTemplate(this.store.listTemplates('reply'), this.store.getLastUsedTemplateId('reply'), this.rng);
                  if (!picked) break;
                  this.store.markTemplateUsed('reply', picked.id);
                  const imagePaths = await this._resolveTemplateImages(picked.images, { single: true });

                  const ok = await this.adapter.replyToComment(page, scanUrl, c, picked.renderedText, {
                    fast: true,
                    alreadyOnPage: true,
                    imagePaths,
                  });
                  if (ok) {
                    currentReplyCount += 1;
                    this.store.recordReply(decision.key, { postId: post.id, authorName: c.authorName });
                    this.store.incrementDailyStat(acc.id, 'reply', dateKey);
                    this.store.updatePost(post.id, {
                      replyCount: currentReplyCount,
                      lastCustomerCommentAt: this.now(),
                    });
                    this.store.addCommentRecord({
                      type: 'reply',
                      accountId: acc.id,
                      postOwnerAccountId: post.accountId,
                      postId: post.id,
                      postUrl: post.postUrl || scanUrl,
                      groupId: post.groupId,
                      groupUrl: post.groupUrl,
                      groupName: post.groupName,
                      targetAuthor: c.authorName || 'Khách',
                      commentText: picked.renderedText,
                      hasImage: imagePaths.length > 0,
                      createdAt: this.now(),
                    });
                    summary.replied += 1;
                    this.store.addLog({
                      level: 'info',
                      accountId: acc.id,
                      flow: 'reply',
                      message: `Đã trả lời bình luận của "${c.authorName || 'khách'}" trên "${post.groupName || post.postUrl}".`,
                    });
                    const keepGoing = await this._interruptibleSleep(acc.id, randomBetweenMs(settings.commentDelayMinSec, settings.commentDelayMaxSec, this.rng));
                    if (!keepGoing) break;
                  }
                }
              }

              this.store.addLog({
                level: 'info',
                accountId: acc.id,
                flow: 'reply',
                message: `Quét xong ${targetPostsMap.size} bài (${commentNotifications.length} thông báo bình luận nhóm, ${foundComments} bình luận, đã trả lời ${summary.replied} khách).`,
              });
            });
          },
        })
      )
    );

    return summary;
  }

  async handleRealtimeCommentNotification(accountId, notif) {
    const settings = this.store.getSettings();
    const nowMs = this.now();
    const dateKey = getLocalDateKey(new Date(nowMs));
    const acc = this.store.getAccount(accountId);
    if (!acc || !acc.enabled || acc.status === 'PAUSED' || acc.status === 'NEEDS_ATTENTION') return { replied: 0 };

    const replyTemplates = this.store.listTemplates('reply');
    if (replyTemplates.filter((t) => t.enabled !== false).length === 0) return { replied: 0 };

    if (!isOwnPostCommentNotification(notif?.href, notif?.text)) return { replied: 0 };

    let notifCid = '';
    let notifPid = '';
    try {
      const u = new URL(String(notif?.href || ''));
      notifCid = u.searchParams.get('comment_id') || '';
      notifPid = u.searchParams.get('post_id') || '';
    } catch {
      // ignore
    }
    if (!notifPid) {
      const m = String(notif?.href || '').match(/\/(?:posts|permalink)\/(\d+)/i);
      if (m) notifPid = m[1];
    }
    if (notifCid && this.store.hasReplied(notifCid)) return { replied: 0 };

    const allAccounts = this.store.listAccounts();
    const summary = { replied: 0 };

    await this.queue.enqueue(accountId, {
      kind: 'reply',
      priority: PRIORITY.REPLY,
      label: 'Real-time trả lời bình luận mới',
      run: async () => {
        if (!hasQuota(this.store.getDailyStats(accountId, dateKey), 'reply', settings)) return;

        const notifGroup = normalizeGroupUrl(notif.href);
        const allAccPosts = this.store.listPosts().filter((p) => p.accountId === accountId && p.postUrl);
        const enabledGroups = this.store.listGroups().filter((g) => g.accountId === accountId && g.enabled !== false);

        const anyKnown = allAccPosts.find((p) => {
          if (notifPid && String(p.postUrl || '').includes(notifPid)) return true;
          return normalizeUrlBase(p.postUrl) === normalizeUrlBase(notif.href);
        });
        if (anyKnown && anyKnown.status === 'STOPPED') return;
        let post = anyKnown && anyKnown.status === 'TRACKED' ? anyKnown : null;

        let pendingCreate = null;
        if (!post && notifGroup && notifPid) {
          const grp = enabledGroups.find((g) => normalizeGroupUrl(g.url) === notifGroup);
          if (!grp) return;
          pendingCreate = {
            accountId,
            groupId: grp.id,
            groupUrl: notifGroup,
            groupName: grp.name || notifGroup.split('/groups/')[1] || 'Nhóm Facebook',
            postUrl: `${notifGroup}/posts/${notifPid}`,
            contentSnippet: String(notif.text || 'Bài đăng thủ công của tài khoản').slice(0, 100),
            status: 'TRACKED',
            createdAt: this.now(),
          };
        }
        if (!post && !pendingCreate) return;

        const canonicalScanUrl = toCanonicalPostScanUrl(notif.href);
        const targetLabel = post?.groupName || pendingCreate?.groupName || post?.postUrl || canonicalScanUrl;
        this.store.addLog({
          level: 'info',
          accountId,
          flow: 'reply',
          message: `Real-time: Phát hiện bình luận mới tại "${targetLabel}", đang kiểm tra bình luận...`,
        });

        await this.browserManager.withAccountPage(accountId, { headless: settings.headless }, async (page) => {
          let alreadyNavigated = false;
          if (!post || !post.slotKey) {
            const ownership = await this._verifyOwnPostOnPage(page, acc, canonicalScanUrl, {
              expectedSnippet: post?.contentSnippet || '',
            });
            alreadyNavigated = Boolean(ownership.navigated);
            if (!ownership.allowed) {
              if (post && ownership.status === 'mismatch') {
                this.store.updatePost(post.id, { status: 'STOPPED', bumpEnabled: false });
              }
              const otherAuthor = ownership.postAuthor?.authorName || 'người khác';
              this.store.addLog({
                level: 'warn',
                accountId,
                flow: 'reply',
                message: `Real-time: Chặn trả lời vì bài viết là của "${otherAuthor}", không phải bài của "${acc.name}".`,
              });
              return;
            }
          }

          if (!post && pendingCreate) {
            post = this.store.addPost(pendingCreate);
          }
          if (!post) return;

          const comments = await this.adapter.extractPostComments(page, canonicalScanUrl, {
            fast: true,
            alreadyOnPage: alreadyNavigated,
          });
          this.store.updatePost(post.id, { lastScannedAt: this.now() });
          let currentReplyCount = post.replyCount || 0;

          for (const c of comments) {
            if (this._isInterrupted(accountId)) break;
            if (!hasQuota(this.store.getDailyStats(accountId, dateKey), 'reply', settings)) break;
            // Skip only the post owner's own comments; reply to everyone else (including sibling cross-comments)
            const decision = shouldReplyToComment(c, post.id, [acc], this.store.getRepliedKeySet());
            if (!decision.reply) continue;

            const picked = pickTemplate(this.store.listTemplates('reply'), this.store.getLastUsedTemplateId('reply'), this.rng);
            if (!picked) break;
            this.store.markTemplateUsed('reply', picked.id);
            const imagePaths = await this._resolveTemplateImages(picked.images, { single: true });

            const ok = await this.adapter.replyToComment(page, canonicalScanUrl, c, picked.renderedText, {
              alreadyOnPage: true,
              imagePaths,
            });
            if (ok) {
              currentReplyCount += 1;
              this.store.recordReply(decision.key, { postId: post.id, authorName: c.authorName });
              this.store.incrementDailyStat(accountId, 'reply', dateKey);
              this.store.updatePost(post.id, {
                replyCount: currentReplyCount,
                lastCustomerCommentAt: this.now(),
              });
              this.store.addCommentRecord({
                type: 'reply',
                accountId,
                postOwnerAccountId: post.accountId,
                postId: post.id,
                postUrl: post.postUrl || canonicalScanUrl,
                groupId: post.groupId,
                groupUrl: post.groupUrl,
                groupName: post.groupName,
                targetAuthor: c.authorName || 'Khách',
                commentText: picked.renderedText,
                hasImage: imagePaths.length > 0,
                createdAt: this.now(),
              });
              summary.replied += 1;
              this.store.addLog({
                level: 'info',
                accountId,
                flow: 'reply',
                message: `Real-time: Đã trả lời ngay bình luận của "${c.authorName || 'khách'}" trên "${post.groupName || post.postUrl}".`,
              });
            }
          }
        });
      },
    });

    return summary;
  }

  async runAutoBump({ manual = false, slot = null, windowEndMs = null } = {}) {
    const settings = this.store.getSettings();
    const nowMs = this.now();
    const dateKey = getLocalDateKey(new Date(nowMs));
    const activeAccounts = this._activeAccounts();
    const staggeredAccounts = this._orderAndStaggerAccounts(activeAccounts, settings, manual);
    const bumpTemplates = this.store.listTemplates('bump');
    const summary = { bumped: 0 };

    if (bumpTemplates.filter((t) => t.enabled !== false).length === 0) {
      this.store.addLog({ level: 'warn', flow: 'bump', message: 'Chưa có mẫu bình luận lại bài viết nào được bật.' });
      return summary;
    }

    const bumpRules = manual ? { ...settings, bumpIdleHours: 0 } : settings;

    await Promise.all(
      staggeredAccounts.map(({ acc, staggerMs }) =>
        this.queue.enqueue(acc.id, {
          kind: 'bump',
          priority: PRIORITY.BUMP,
          label: 'Bình luận lại bài viết',
          run: async () => {
            const accGroups = this.store.listGroups().filter((g) => g.accountId === acc.id && g.enabled !== false);
            const allPosts = this.store.listPosts().filter((p) => p.accountId === acc.id && p.postUrl);
            const bumpedKeys = this.store.getBumpedGroupDateKeys();

            const candidates = [];
            for (const grp of accGroups) {
              const cand = selectBumpCandidateForGroup(allPosts, grp.id, dateKey, bumpedKeys, nowMs, bumpRules);
              if (cand) candidates.push({ grp, post: cand });
            }
            if (candidates.length === 0) {
              this.store.addLog({
                level: 'info',
                accountId: acc.id,
                flow: 'bump',
                message: `Không có bài viết nào đủ điều kiện bình luận lại cho "${acc.name}" (mỗi nhóm tối đa 1 bài/ngày trong ${settings.bumpWindowHours || 24} giờ gần nhất).`,
              });
              return;
            }

            if (this._isPastWindow(windowEndMs)) {
              this.store.addLog({
                level: 'info',
                accountId: acc.id,
                flow: 'bump',
                message: `Đã hết khoảng giờ bình luận lại ${slot || ''} — tự động dừng lượt này.`,
              });
              return;
            }
            if (staggerMs > 0 && !(await this._waitAccountStagger(acc.id, 'bump', staggerMs, windowEndMs))) return;

            await this.browserManager.withAccountPage(acc.id, { headless: settings.headless }, async (page) => {
              for (let i = 0; i < candidates.length; i++) {
                if (this._isPastWindow(windowEndMs)) {
                  this.store.addLog({
                    level: 'info',
                    accountId: acc.id,
                    flow: 'bump',
                    message: `Đã hết khoảng giờ bình luận lại ${slot || ''} — tự động dừng lượt này.`,
                  });
                  break;
                }
                if (this._isInterrupted(acc.id, windowEndMs)) break;
                const { grp, post } = candidates[i];
                if (!grp || grp.accountId !== acc.id || !post || post.accountId !== acc.id) continue;
                if (!hasQuota(this.store.getDailyStats(acc.id, dateKey), 'bump', settings)) {
                  this.store.addLog({
                    level: 'warn',
                    accountId: acc.id,
                    flow: 'bump',
                    message: `Nick "${acc.name}" đã đạt giới hạn ${settings.maxBumpsPerDay} lượt bình luận lại bài viết/ngày.`,
                  });
                  break;
                }

                const isToolPublished = Boolean(post.slotKey);
                let alreadyNavigated = false;
                if (!isToolPublished) {
                  const ownership = await this._verifyOwnPostOnPage(page, acc, post.postUrl, {
                    expectedSnippet: post.contentSnippet || '',
                  });
                  alreadyNavigated = Boolean(ownership.navigated);
                  if (!ownership.allowed) {
                    if (ownership.status === 'mismatch') {
                      this.store.updatePost(post.id, { status: 'STOPPED', bumpEnabled: false });
                    }
                    const otherAuthor = ownership.postAuthor?.authorName || 'người khác';
                    this.store.addLog({
                      level: 'warn',
                      accountId: acc.id,
                      flow: 'bump',
                      message: `Chặn bình luận lại: bài tại "${grp.name}" là của "${otherAuthor}", không phải bài của "${acc.name}"${ownership.status === 'mismatch' ? ' — đã tự ngừng theo dõi' : ''}.`,
                    });
                    continue;
                  }
                }

                const picked = pickTemplate(this.store.listTemplates('bump'), this.store.getLastUsedTemplateId('bump'), this.rng);
                if (!picked) break;
                this.store.markTemplateUsed('bump', picked.id);
                const imagePaths = await this._resolveTemplateImages(picked.images, { single: true });

                const ok = await this.adapter.bumpPost(page, post.postUrl, picked.renderedText, {
                  imagePaths,
                  alreadyOnPage: alreadyNavigated,
                  ownerAccount: isToolPublished ? null : acc,
                  expectedSnippet: post.contentSnippet || '',
                });
                if (ok) {
                  this.store.markGroupBumped(grp.id, dateKey);
                  this.store.incrementDailyStat(acc.id, 'bump', dateKey);
                  this.store.updatePost(post.id, {
                    bumpCount: (post.bumpCount || 0) + 1,
                    lastBumpedAt: this.now(),
                  });
                  this.store.addCommentRecord({
                    type: 'bump',
                    accountId: acc.id,
                    postOwnerAccountId: post.accountId,
                    postId: post.id,
                    postUrl: post.postUrl,
                    groupId: grp.id,
                    groupUrl: grp.url || post.groupUrl,
                    groupName: grp.name || post.groupName,
                    targetAuthor: '',
                    commentText: picked.renderedText,
                    hasImage: imagePaths.length > 0,
                    createdAt: this.now(),
                  });
                  summary.bumped += 1;
                  this.store.addLog({
                    level: 'info',
                    accountId: acc.id,
                    flow: 'bump',
                    message: `Đã bình luận lại bài viết tại nhóm "${grp.name}"${slot ? ` (khung ${slot})` : ''}.`,
                  });
                  if (i < candidates.length - 1) {
                    const keepGoing = await this._interruptibleSleep(
                      acc.id,
                      randomBetweenMs(settings.commentDelayMinSec, settings.commentDelayMaxSec, this.rng),
                      windowEndMs
                    );
                    if (!keepGoing) {
                      if (this._isPastWindow(windowEndMs)) {
                        this.store.addLog({
                          level: 'info',
                          accountId: acc.id,
                          flow: 'bump',
                          message: `Đã hết khoảng giờ bình luận lại ${slot || ''} — tự động dừng lượt này.`,
                        });
                      }
                      break;
                    }
                  }
                } else {
                  this.store.addLog({
                    level: 'warn',
                    accountId: acc.id,
                    flow: 'bump',
                    message: `Không tìm thấy ô bình luận trên bài của nhóm "${grp.name}".`,
                  });
                }
              }
            });
          },
        })
      )
    );

    return summary;
  }

  async runCrossComment({ manual = false, slot = null, targetDate = '', windowEndMs = null } = {}) {
    const settings = this.store.getSettings();
    if (!manual && !settings.crossCommentEnabled) {
      return { commented: 0 };
    }
    const nowMs = this.now();
    const dateKey = getLocalDateKey(new Date(nowMs));
    const cleanTargetDate = /^\d{4}-\d{2}-\d{2}$/.test(String(targetDate || '').trim())
      ? String(targetDate).trim()
      : '';
    const activeAccounts = this._activeAccounts();
    const summary = { commented: 0 };

    if (activeAccounts.length < 2) {
      this.store.addLog({
        level: 'info',
        flow: 'cross',
        message: 'Cần ít nhất 2 tài khoản đang bật & đã đăng nhập để chạy bình luận chéo.',
      });
      return summary;
    }

    const crossTemplates = this.store.listTemplates('cross').filter((t) => t.enabled !== false);
    const bumpTemplates = this.store.listTemplates('bump').filter((t) => t.enabled !== false);
    const tplType = crossTemplates.length > 0 ? 'cross' : bumpTemplates.length > 0 ? 'bump' : '';
    if (!tplType) {
      this.store.addLog({
        level: 'warn',
        flow: 'cross',
        message: 'Chưa có mẫu bình luận chéo (hoặc mẫu bình luận lại bài viết) nào được bật.',
      });
      return summary;
    }

    const staggeredAccounts = this._orderAndStaggerAccounts(activeAccounts, settings, manual);
    const crossRules = manual ? { ...settings, crossCommentDelayMinutes: 0 } : settings;

    await Promise.all(
      staggeredAccounts.map(({ acc: commenter, staggerMs }) =>
        this.queue.enqueue(commenter.id, {
          kind: 'crossComment',
          priority: PRIORITY.BUMP,
          label: cleanTargetDate ? `Bình luận chéo ngày ${cleanTargetDate}` : 'Bình luận chéo bài nick khác',
          run: async () => {
            const commenterGroupUrls = new Set(
              this.store
                .listGroups()
                .filter((g) => g.accountId === commenter.id)
                .map((g) => normalizeGroupUrl(g.url))
                .filter(Boolean)
            );
            const candidates = selectCrossCommentCandidatesForAccount(
              this.store.listPosts(),
              commenter.id,
              commenterGroupUrls,
              dateKey,
              this.store.getCrossCommentKeys(),
              nowMs,
              crossRules,
              { targetDate: cleanTargetDate }
            );
            if (candidates.length === 0) {
              this.store.addLog({
                level: 'info',
                accountId: commenter.id,
                flow: 'cross',
                message: cleanTargetDate
                  ? `Không có bài viết nào của nick khác trong ngày ${cleanTargetDate} để "${commenter.name}" bình luận chéo.`
                  : `Không có bài viết nào của nick khác đủ điều kiện để "${commenter.name}" bình luận chéo.`,
              });
              return;
            }

            if (this._isPastWindow(windowEndMs)) {
              this.store.addLog({
                level: 'info',
                accountId: commenter.id,
                flow: 'cross',
                message: `Đã hết khoảng giờ bình luận chéo ${slot || ''} — tự động dừng lượt này.`,
              });
              return;
            }
            if (staggerMs > 0 && !(await this._waitAccountStagger(commenter.id, 'cross', staggerMs, windowEndMs))) return;

            await this.browserManager.withAccountPage(commenter.id, { headless: settings.headless }, async (page) => {
              for (let i = 0; i < candidates.length; i++) {
                if (this._isPastWindow(windowEndMs)) {
                  this.store.addLog({
                    level: 'info',
                    accountId: commenter.id,
                    flow: 'cross',
                    message: `Đã hết khoảng giờ bình luận chéo ${slot || ''} — tự động dừng lượt này.`,
                  });
                  break;
                }
                if (this._isInterrupted(commenter.id, windowEndMs)) break;
                const post = candidates[i];
                if (!post || !post.postUrl || post.accountId === commenter.id) continue;
                if (!hasQuota(this.store.getDailyStats(commenter.id, dateKey), 'crossComment', settings)) {
                  this.store.addLog({
                    level: 'warn',
                    accountId: commenter.id,
                    flow: 'cross',
                    message: `Nick "${commenter.name}" đã đạt giới hạn ${settings.crossCommentMaxPerDay ?? 25} lượt bình luận chéo/ngày.`,
                  });
                  break;
                }

                const freshKeys = this.store.getCrossCommentKeys();
                if (
                  this._inFlightCrossPostIds.has(post.id) ||
                  freshKeys.has(`post:${post.id}:${dateKey}`) ||
                  freshKeys.has(`${post.id}:${commenter.id}:${dateKey}`)
                ) {
                  continue;
                }

                const postOwner = this.store.getAccount(post.accountId);
                if (!postOwner) continue;

                this._inFlightCrossPostIds.add(post.id);
                let ok = false;
                try {
                  const activePool = this.store.listTemplates('cross').filter((t) => t.enabled !== false).length > 0 ? 'cross' : 'bump';
                  const picked = pickTemplate(
                    this.store.listTemplates(activePool),
                    this.store.getLastUsedTemplateId(activePool),
                    this.rng
                  );
                  if (!picked) break;
                  this.store.markTemplateUsed(activePool, picked.id);
                  const imagePaths = await this._resolveTemplateImages(picked.images, { single: true });

                  // Open the saved post link directly from "Bài đã đăng" and comment (no brittle DOM author scrape)
                  ok = await this.adapter.bumpPost(page, post.postUrl, picked.renderedText, {
                    imagePaths,
                    alreadyOnPage: false,
                    ownerAccount: null,
                  });
                  if (ok) {
                    this.store.markCrossCommented(post.id, commenter.id, dateKey);
                    this.store.incrementDailyStat(commenter.id, 'crossComment', dateKey);
                    this.store.updatePost(post.id, {
                      crossCommentCount: (post.crossCommentCount || 0) + 1,
                      lastCrossCommentedAt: this.now(),
                    });
                    this.store.addCommentRecord({
                      type: 'cross',
                      accountId: commenter.id,
                      postOwnerAccountId: postOwner.id,
                      postId: post.id,
                      postUrl: post.postUrl,
                      groupId: post.groupId,
                      groupUrl: post.groupUrl,
                      groupName: post.groupName,
                      targetAuthor: postOwner.name || '',
                      commentText: picked.renderedText,
                      hasImage: imagePaths.length > 0,
                      createdAt: this.now(),
                    });
                    summary.commented += 1;
                    this.store.addLog({
                      level: 'info',
                      accountId: commenter.id,
                      flow: 'cross',
                      message: `🤝 "${commenter.name}" đã bình luận chéo bài của "${postOwner.name}" tại "${post.groupName || post.postUrl}"${slot ? ` (khung ${slot})` : cleanTargetDate ? ` (ngày ${cleanTargetDate})` : ''}.`,
                    });
                  } else {
                    const normGrp = normalizeGroupUrl(post.groupUrl || post.postUrl);
                    const isMember = Boolean(normGrp && commenterGroupUrls.has(normGrp));
                    const access =
                      typeof this.adapter.isPrivateOrUnavailableGroupPost === 'function'
                        ? await this.adapter.isPrivateOrUnavailableGroupPost(page).catch(() => ({ blocked: false }))
                        : { blocked: !isMember };
                    if (access.blocked || !isMember) {
                      this.store.markCrossCommentPrivateSkip(commenter.id, post.groupUrl || post.postUrl, post.id);
                      this.store.addLog({
                        level: 'info',
                        accountId: commenter.id,
                        flow: 'cross',
                        message: `Bỏ qua nhóm riêng tư "${post.groupName || post.postUrl}" vì "${commenter.name}" chưa tham gia (sẽ tự bỏ qua nhóm này ở các lượt sau).`,
                      });
                    } else {
                      this.store.addLog({
                        level: 'warn',
                        accountId: commenter.id,
                        flow: 'cross',
                        message: `Nick "${commenter.name}" không thấy ô bình luận trên bài tại "${post.groupName || post.postUrl}" (có thể bài đã khóa bình luận).`,
                      });
                    }
                  }
                } finally {
                  this._inFlightCrossPostIds.delete(post.id);
                }

                if (ok && i < candidates.length - 1) {
                  const keepGoing = await this._interruptibleSleep(
                    commenter.id,
                    randomBetweenMs(settings.commentDelayMinSec, settings.commentDelayMaxSec, this.rng),
                    windowEndMs
                  );
                  if (!keepGoing) {
                    if (this._isPastWindow(windowEndMs)) {
                      this.store.addLog({
                        level: 'info',
                        accountId: commenter.id,
                        flow: 'cross',
                        message: `Đã hết khoảng giờ bình luận chéo ${slot || ''} — tự động dừng lượt này.`,
                      });
                    }
                    break;
                  }
                }
              }
            });
          },
        })
      )
    );

    return summary;
  }
}
