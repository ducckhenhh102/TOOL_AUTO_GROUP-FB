import fs from 'node:fs/promises';
import path from 'node:path';
import { getLocalDateKey, groupPostKey, isWithinActiveHours, normalizeGroupUrl, parseTimeRangeSlot } from '../core/normalize.js';
import {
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

function trackedPosts(store, accountId) {
  return store.listPosts().filter(p =>
    p.accountId === accountId && p.status === 'TRACKED' && groupPostKey(p.postUrl)
  );
}

function matchNotification(posts, notif) {
  const key = groupPostKey(notif?.href);
  if (!key) return null;
  const type = new URL(notif.href).searchParams.get('notif_t');
  if (type && type.toLowerCase() !== 'group_comment') return null;
  return posts.find(p => groupPostKey(p.postUrl) === key);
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

  async handlePostApprovalNotification(accountId, notif, scanPage = null) {
    const cleanUrl = groupPostKey(notif?.href);
    const notifGroup = normalizeGroupUrl(cleanUrl);
    if (!cleanUrl || !notifGroup) return { promoted: false };
    const existingTracked = trackedPosts(this.store, accountId).find(p => groupPostKey(p.postUrl) === cleanUrl);
    if (existingTracked) {
      if (!existingTracked.approvedAt) {
        this.store.updatePost(existingTracked.id, { approvedAt: this.now() });
      }
      return { promoted: false, alreadyTracked: true, postId: existingTracked.id };
    }

    const pending = this.store.pendingInGroup(accountId, notifGroup);
    if (!pending.length || this.store.listPosts().some(p =>
      p.status !== 'PENDING_APPROVAL' && groupPostKey(p.postUrl) === cleanUrl
    )) return { promoted: false };

    let matched = this.store.findPendingPostMatch(accountId, '', '', cleanUrl);
    if (!matched && pending.some(p => !p.postUrl)) {
      // Polling already owns this account's queue and worker page. Re-enqueuing
      // inside it would deadlock. Live notifications use a separate worker tab.
      if (!scanPage) {
        const result = await this.queue.enqueue(accountId, {
          kind: 'post',
          priority: PRIORITY.REPLY,
          label: 'Đối chiếu nội dung bài được duyệt',
          run: () => this.browserManager.withAccountPage(
            accountId, { headless: this.store.getSettings().headless },
            page => this.handlePostApprovalNotification(accountId, notif, page)
          ),
        });
        return result?.promoted ? result : { promoted: false };
      }
      const text = await this.adapter.readApprovedPostText(scanPage, cleanUrl);
      if (this._isInterrupted(accountId)) return { promoted: false };
      // Re-read after navigation: a row might have been removed or stopped.
      matched = text?.trim() && this.store.findPendingPostMatch(accountId, '', text, cleanUrl);
      if (!matched || !pending.some(p => p.id === matched.id)) {
        this.store.addLog({
          level: 'warn', accountId, flow: 'post',
          message: `Giữ trạng thái chờ duyệt tại "${pending[0].groupName || notifGroup}" vì ${text?.trim() ? 'nội dung không khớp duy nhất một bài' : 'chưa đọc được nội dung bài viết'}. ${cleanUrl}`,
        });
        return { promoted: false };
      }
    }
    if (matched) {
      this.store.updatePost(matched.id, {
        status: 'TRACKED',
        postUrl: cleanUrl,
        approvedAt: this.now(),
        pendingText: undefined,
        requiresContentMatch: undefined,
      });
      this.store.addLog({
        level: 'info',
        accountId,
        flow: 'post',
        message: `Bài chờ duyệt tại "${matched.groupName || 'nhóm'}" đã được quản trị viên duyệt — đã cập nhật bảng sang Đang theo dõi.`,
      });
      return { promoted: true, postId: matched.id };
    }

    return { promoted: false };
  }

  async _replyOnSavedPost(page, acc, post, { settings, dateKey, summary, realtime = false, notificationId = '' }) {
    // A post can be stopped, reassigned or removed while a page loads or a reply is being typed.
    const canReply = () => !this._isInterrupted(acc.id) && this.store.listPosts().some(p =>
      p.id === post.id && p.accountId === acc.id && p.status === 'TRACKED' && p.postUrl === post.postUrl
    );
    if (!canReply()) return 0;
    let alreadyOnPage = false;
    if (!post.slotKey) {
      const ownership = await this._verifyOwnPostOnPage(page, acc, post.postUrl, {
        expectedSnippet: post.contentSnippet || '',
      });
      if (!canReply()) return 0;
      if (!ownership.allowed) {
        if (ownership.status === 'mismatch') {
          this.store.updatePost(post.id, { status: 'STOPPED', bumpEnabled: false });
        }
        this.store.addLog({
          level: 'warn', accountId: acc.id, flow: 'reply',
          message: `Chặn trả lời vì không xác nhận được tác giả bài viết của "${acc.name}".`,
        });
        return 0;
      }
      alreadyOnPage = Boolean(ownership.navigated);
    }

    const comments = await this.adapter.extractPostComments(page, post.postUrl, {
      fast: realtime, alreadyOnPage, notificationId,
    });
    if (!canReply()) return 0;
    const label = post.groupName || post.postUrl;
    if (notificationId && !comments.some(c => c.commentId === notificationId)) {
      summary.retryable = true;
      this.store.addLog({
        level: 'warn', flow: 'reply', accountId: acc.id,
        message: `Chưa thấy bình luận ${notificationId} trên bài đã lưu tại "${label}". Sẽ kiểm tra lại nếu còn thông báo.`,
      });
    }
    const skipped = new Map();
    const reasons = {
      own_account: 'của chủ bài', replied_in_dom: 'đã có phản hồi của chủ bài',
      unknown_author: 'chưa xác định được tác giả',
      already_replied: 'đã trả lời trước đó', empty_comment: 'không đọc được nội dung',
    };
    this.store.updatePost(post.id, { lastScannedAt: this.now() });
    let replyCount = post.replyCount || 0;
    // Comments from sibling accounts still qualify on the owner's saved post.
    const checkComment = current => shouldReplyToComment(
      current, post.id, [this.store.getAccount(acc.id) || acc], this.store.getRepliedKeySet()
    );
    for (const c of comments) {
      if (!canReply() || !hasQuota(this.store.getDailyStats(acc.id, dateKey), 'reply', settings)) break;
      const decision = checkComment(c);
      if (!decision.reply) {
        skipped.set(decision.reason, (skipped.get(decision.reason) || 0) + 1);
        continue;
      }
      const picked = pickTemplate(this.store.listTemplates('reply'), this.store.getLastUsedTemplateId('reply'), this.rng);
      if (!picked) break;
      this.store.markTemplateUsed('reply', picked.id);
      const imagePaths = await this._resolveTemplateImages(picked.images, { single: true });
      if (!canReply()) break;
      const ok = await this.adapter.replyToComment(page, post.postUrl, c, picked.renderedText, {
        fast: !realtime, alreadyOnPage: true, imagePaths,
        canReply: current => canReply() && (!current || checkComment(current).reply),
        onBlocked: (reason = 'Chưa bấm được nút Trả lời') => {
          if (realtime) summary.retryable = true;
          this.store.addLog({
            level: 'warn', flow: 'reply', accountId: acc.id,
            message: `${reason} tại "${label}" (ID ${c.commentId}). Chưa gửi, có thể thử lại ở lần quét sau.`,
          });
        },
      });
      if (!ok) continue;
      this.store.recordReply(decision.key, { postId: post.id, authorName: c.authorName });
      this.store.incrementDailyStat(acc.id, 'reply', dateKey);
      this.store.updatePost(post.id, { replyCount: ++replyCount, lastCustomerCommentAt: this.now() });
      this.store.addCommentRecord({
        type: 'reply',
        accountId: acc.id,
        postOwnerAccountId: post.accountId,
        postId: post.id,
        postUrl: post.postUrl,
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
        level: 'info', accountId: acc.id, flow: 'reply',
        message: `${realtime ? 'Real-time: ' : ''}Đã trả lời bình luận của "${c.authorName || 'khách'}" trên "${post.groupName || post.postUrl}".`,
      });
      if (!realtime) {
        const delay = randomBetweenMs(settings.commentDelayMinSec, settings.commentDelayMaxSec, this.rng);
        if (!(await this._interruptibleSleep(acc.id, delay))) break;
      }
    }
    if (skipped.size || !comments.length) {
      const details = Array.from(skipped, ([why, count]) => `${count} ${reasons[why] || why}`).join(', ');
      this.store.addLog({
        level: 'info', flow: 'reply', accountId: acc.id,
        message: `"${label}" — ${details ? 'Đã bỏ qua ' + details : 'Chưa tìm thấy bình luận khớp ID bài viết'}.`,
      });
    }
    return comments.length;
  }

  async runNotificationAndReplyScan({ manual = false, includeFallback = true, accountId = null } = {}) {
    const settings = this.store.getSettings();
    const nowMs = this.now();
    const dateKey = getLocalDateKey(new Date(nowMs));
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
                const res = await this.handlePostApprovalNotification(acc.id, approval, page);
                if (res.promoted) summary.promoted += 1;
              }

              const accPosts = trackedPosts(this.store, acc.id);
              const repliedSet = this.store.getRepliedKeySet();
              const targets = new Set();
              const notified = new Map();
              for (const notif of commentNotifications) {
                const cid = extractCommentId(notif.href);
                if (cid && repliedSet.has(cid)) continue;
                const post = matchNotification(accPosts, notif);
                if (post) {
                  targets.add(post);
                  if (cid && !notified.has(post)) notified.set(post, cid);
                }
              }

              if (manual) {
                const trackWindowMs = (settings.trackWindowDays ?? 7) * 24 * 3600_000;
                for (const p of accPosts) {
                  if (nowMs - (p.createdAt || 0) <= trackWindowMs) targets.add(p);
                }
              } else if (includeFallback) {
                for (const p of selectFallbackSweepPosts(accPosts, nowMs, settings)) targets.add(p);
              }

              let foundComments = 0;
              for (const post of targets) {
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
                foundComments += await this._replyOnSavedPost(page, acc, post, {
                  settings, dateKey, summary, notificationId: notified.get(post),
                });
              }

              this.store.addLog({
                level: 'info',
                accountId: acc.id,
                flow: 'reply',
                message: `Quét xong ${targets.size} bài (${commentNotifications.length} thông báo bình luận nhóm, ${foundComments} bình luận, đã trả lời ${summary.replied} khách).`,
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

    const cid = new URL(notif.href).searchParams.get('comment_id');
    if (cid && this.store.hasReplied(cid)) return { replied: 0 };
    const post = matchNotification(trackedPosts(this.store, accountId), notif);
    if (!post) return { replied: 0 };
    const summary = { replied: 0 };

    await this.queue.enqueue(accountId, {
      kind: 'reply',
      priority: PRIORITY.REPLY,
      label: 'Real-time trả lời bình luận mới',
      run: async () => {
        if (!hasQuota(this.store.getDailyStats(accountId, dateKey), 'reply', settings)) return;
        await this.browserManager.withAccountPage(accountId, { headless: settings.headless }, async (page) => {
          await this._replyOnSavedPost(page, acc, post, { settings, dateKey, summary, realtime: true, notificationId: cid });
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
