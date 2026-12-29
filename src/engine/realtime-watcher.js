import { groupPostKey, isWithinActiveHours } from '../core/normalize.js';
import { isOwnPostCommentNotification, isPostApprovalNotification } from '../core/rules.js';
import { CheckpointError, ProfileLockedError, ProxyError } from '../browser/browser-manager.js';
import { assertAuthenticated } from '../browser/facebook-adapter.js';

function extractCommentIdFromUrl(url) {
  try {
    return new URL(String(url || '')).searchParams.get('comment_id') || '';
  } catch {
    return '';
  }
}

/**
 * Keeps a persistent Facebook tab open per active account and listens for live
 * notification push events (toast links & notification bell unread increments)
 * with zero page reloads.
 */
export class RealtimeWatcher {
  constructor({
    store,
    browserManager,
    workflows,
    homeUrl = 'https://www.facebook.com/notifications',
    pollIntervalMs = 1000,
    startupStaggerMs = 2000,
    sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
    now = Date.now,
  }) {
    this.store = store;
    this.browserManager = browserManager;
    this.workflows = workflows;
    this.homeUrl = homeUrl;
    this.pollIntervalMs = pollIntervalMs;
    this.startupStaggerMs = startupStaggerMs;
    this.sleep = sleep;
    this.now = now;
    this._timer = null;
    this._syncing = false;
    this._stopped = false;
    this._runGen = 0;
    this._seenToastKeys = new Map();
    this._seenApprovalKeys = new Map();
    this._lastBellCount = new Map();
    this._lastTitleCount = new Map();
    this._lastPeriodicBellAt = new Map();
    this._inFlightBellScan = new Set();
    this._wsTriggerTimers = new Map();
    this._initializedAccounts = new Set();
    this._attachedPages = new WeakSet();
  }

  _dispatchRealtimeNotif(accountId, notif) {
    if (!isOwnPostCommentNotification(notif?.href, notif?.text)) return false;
    const cid = extractCommentIdFromUrl(notif.href);
    const postKey = groupPostKey(notif.href);
    if (!postKey) return false;
    const key = `${accountId}::${postKey}::${cid || notif.href}`;
    if (this._seenToastKeys.get(key) > this.now() || (cid && this.store.hasReplied(cid))) return false;
    this._seenToastKeys.set(key, Infinity);
    if (this._seenToastKeys.size > 500) {
      const first = this._seenToastKeys.keys().next().value;
      this._seenToastKeys.delete(first);
    }
    if (typeof this.workflows.handleRealtimeCommentNotification === 'function') {
      this.workflows.handleRealtimeCommentNotification(accountId, notif).then(result => {
        // Retry a missing comment or blocked editor, never an uncertain send.
        if (result?.retryable && this._seenToastKeys.has(key)) this._seenToastKeys.set(key, this.now() + 60_000);
      }).catch(() => {});
    }
    return true;
  }

  async _dispatchApprovalNotif(accountId, notif) {
    if (!isPostApprovalNotification(notif?.href, notif?.text)) return false;
    const cleanUrl = groupPostKey(notif.href);
    if (!cleanUrl) return false;
    const key = `${accountId}::${cleanUrl}`;
    if (this._seenApprovalKeys.get(key) > this.now()) return false;
    this._seenApprovalKeys.set(key, Infinity);
    if (this._seenApprovalKeys.size > 500) {
      const first = this._seenApprovalKeys.keys().next().value;
      this._seenApprovalKeys.delete(first);
    }
    let resolved = false;
    try {
      const res = await this.workflows.handlePostApprovalNotification?.(accountId, { ...notif, href: cleanUrl });
      resolved = res?.promoted || res?.alreadyTracked;
      return Boolean(res?.promoted);
    } finally {
      // A slow or incomplete page is not a successful approval. Allow a later scan to retry.
      if (!resolved) this._seenApprovalKeys.set(key, this.now() + 60_000);
    }
  }

  _attachNetworkListener(accountId, page) {
    if (!page || typeof page.on !== 'function' || this._attachedPages.has(page)) return;
    this._attachedPages.add(page);

    // Signal A: GraphQL response interception (extracts exact notification URL in 0ms)
    page.on('response', async (res) => {
      try {
        if (!res.url().includes('/api/graphql') || res.status() !== 200) return;
        const body = await res.text();
        if (!body.includes('group_comment') && !body.includes('comment_id=') && !body.includes('post_approved')) return;
        const unescaped = body.replace(/\\\//g, '/').replace(/\\u0026/g, '&');
        const matches = unescaped.match(
          /https:\/\/(?:www\.|m\.)?facebook\.com\/groups\/[^"\\'\s]+(?:notif_t=group_comment|comment_id=\d+|notif_t=[^"\\'\s&]*post_approved)[^"\\'\s]*/g
        );
        if (!matches) return;
        for (const href of matches) {
          if (isPostApprovalNotification(href, '')) {
            this._dispatchApprovalNotif(accountId, { href, text: '' }).catch(() => {});
          } else if (isOwnPostCommentNotification(href, '')) {
            const dispatched = this._dispatchRealtimeNotif(accountId, { href, text: '' });
            if (dispatched && this._wsTriggerTimers.has(accountId)) {
              clearTimeout(this._wsTriggerTimers.get(accountId));
              this._wsTriggerTimers.delete(accountId);
            }
          }
        }
      } catch {
        // ignore non-text / closed responses
      }
    });

    // Signal B: WebSocket push frame interception (< 0.5s detection on Facebook MQTT push)
    page.on('websocket', (ws) => {
      ws.on('framereceived', (frame) => {
        try {
          const payload = typeof frame.payload === 'string' ? frame.payload : Buffer.from(frame.payload).toString('utf8');
          if (!/group_comment|post_approved|notif_update|notifications_seen|new_notif|comment_id/i.test(payload)) return;

          const directMatch = payload
            .replace(/\\\//g, '/')
            .replace(/\\u0026/g, '&')
            .match(/https:\/\/(?:www\.|m\.)?facebook\.com\/groups\/[^"\\'\s]+(?:notif_t=group_comment|comment_id=\d+|notif_t=[^"\\'\s&]*post_approved)[^"\\'\s]*/);
          if (directMatch) {
            if (isPostApprovalNotification(directMatch[0], '')) {
              this._dispatchApprovalNotif(accountId, { href: directMatch[0], text: '' }).catch(() => {});
              return;
            }
            if (isOwnPostCommentNotification(directMatch[0], '')) {
              this._dispatchRealtimeNotif(accountId, { href: directMatch[0], text: '' });
              return;
            }
          }

          // Debounce 700ms to let GraphQL/toast provide the URL first; otherwise read warm bell dropdown immediately
          if (!this._wsTriggerTimers.has(accountId) && !this._inFlightBellScan.has(accountId)) {
            const t = setTimeout(() => {
              this._wsTriggerTimers.delete(accountId);
              this._triggerBellCheck(accountId, page, 'tín hiệu đẩy WebSocket').catch(() => {});
            }, 700);
            this._wsTriggerTimers.set(accountId, t);
          }
        } catch {
          // ignore binary frames that cannot decode
        }
      });
    });
  }

  async _scanNotificationsPageDom(accountId, page) {
    try {
      const items = await page.evaluate(() => {
        const links = Array.from(document.querySelectorAll('a[href*="/groups/"]'));
        return links
          .map((a) => ({
            href: new URL(a.getAttribute('href') || '', location.href).toString(),
            text: (a.innerText || '').trim(),
          }))
          .filter(
            (x) =>
              x.href.includes('notif_t=group_comment') ||
              x.href.includes('post_approved') ||
              (x.href.includes('comment_id=') && /bình luận|comment/i.test(x.text)) ||
              /phê duyệt bài viết|duyệt bài viết|đã được (?:phê )?duyệt|approved your post|was approved/i.test(x.text)
          )
          .slice(0, 20);
      });
      let dispatched = 0;
      for (const item of items) {
        if (await this._dispatchApprovalNotif(accountId, item)) dispatched += 1;
        else if (this._dispatchRealtimeNotif(accountId, item)) dispatched += 1;
      }
      return dispatched;
    } catch {
      return 0;
    }
  }

  async _triggerBellCheck(accountId, page, reason) {
    if (this._inFlightBellScan.has(accountId)) return;
    this._inFlightBellScan.add(accountId);
    try {
      let fastCount = await this._scanNotificationsPageDom(accountId, page);
      if (fastCount === 0) {
        fastCount = await this._readInPageBellDropdown(accountId, page);
      }
      if (fastCount === 0 && !page.url().includes('/notifications')) {
        this.store.addLog({
          level: 'info',
          accountId,
          flow: 'reply',
          message: `Real-time: Phát hiện ${reason}, đang kiểm tra trang thông báo...`,
        });
        await this.workflows.runNotificationAndReplyScan({ accountId, includeFallback: false });
      }
    } catch {
      // logged by workflow/queue
    } finally {
      this._inFlightBellScan.delete(accountId);
    }
  }

  async _readInPageBellDropdown(accountId, page) {
    try {
      const bell = page.locator('[aria-label*="Thông báo"], [aria-label*="Notifications"]').first();
      if (!(await bell.isVisible({ timeout: 800 }).catch(() => false))) return 0;
      await bell.click().catch(() => {});
      await page
        .waitForSelector('a[href*="notif_t=group_comment"], [role="dialog"] a[href*="comment_id="]', { timeout: 1800 })
        .catch(() => {});
      const items = await page.evaluate(() => {
        const root = document.querySelector('[role="dialog"]') || document.body;
        const links = Array.from(root.querySelectorAll('a[href*="/groups/"]'));
        return links
          .map((a) => ({
            href: new URL(a.getAttribute('href') || '', location.href).toString(),
            text: (a.innerText || '').trim(),
          }))
          .filter(
            (x) =>
              x.href.includes('notif_t=group_comment') ||
              x.href.includes('post_approved') ||
              (x.href.includes('comment_id=') && /bình luận|comment/i.test(x.text)) ||
              /phê duyệt bài viết|duyệt bài viết|đã được (?:phê )?duyệt|approved your post|was approved/i.test(x.text)
          )
          .slice(0, 12);
      });
      await page.keyboard.press('Escape').catch(() => {});
      let dispatched = 0;
      for (const item of items) {
        if (await this._dispatchApprovalNotif(accountId, item)) dispatched += 1;
        else if (this._dispatchRealtimeNotif(accountId, item)) dispatched += 1;
      }
      return dispatched;
    } catch {
      return 0;
    }
  }

  start() {
    if (this._timer) return;
    this._stopped = false;
    this._runGen += 1;
    this._timer = setInterval(() => {
      this.syncOnce().catch(() => {});
    }, this.pollIntervalMs);
    this.syncOnce().catch(() => {});
  }

  async stop() {
    this._stopped = true;
    this._runGen += 1;
    if (this._timer) {
      clearInterval(this._timer);
      this._timer = null;
    }
    for (const t of this._wsTriggerTimers.values()) clearTimeout(t);
    this._wsTriggerTimers.clear();
    for (const accId of [...this._initializedAccounts]) {
      await this.browserManager.closePersistentContext(accId);
    }
    this._initializedAccounts.clear();
    this._lastBellCount.clear();
    this._lastTitleCount.clear();
    this._lastPeriodicBellAt.clear();
  }

  isListening(accountId) {
    return this._initializedAccounts.has(accountId) && this.browserManager.isPersistentActive(accountId);
  }

  _isAborted(runGen) {
    return this._stopped || this._runGen !== runGen;
  }

  _isWatcherActive(settings) {
    return (
      Boolean(settings.realtimeComments) &&
      !settings.masterPaused &&
      isWithinActiveHours(new Date(this.now()), settings.activeHoursStart, settings.activeHoursEnd)
    );
  }

  _isAccountEligible(acc) {
    return (
      Boolean(acc) &&
      Boolean(acc.enabled) &&
      acc.status !== 'PAUSED' &&
      acc.status !== 'NEEDS_ATTENTION' &&
      acc.status !== 'NOT_LOGGED_IN' &&
      !this.browserManager.isManualLoginActive(acc.id)
    );
  }

  _clearAccountState(accountId) {
    this._initializedAccounts.delete(accountId);
    this._lastBellCount.delete(accountId);
    this._lastTitleCount.delete(accountId);
  }

  _checkSyncState(accountId, runGen) {
    if (this._isAborted(runGen)) return { abort: true };
    const latestSettings = this.store.getSettings();
    if (!this._isWatcherActive(latestSettings)) return { abort: true };
    const freshAcc = this.store.getAccount(accountId);
    if (!this._isAccountEligible(freshAcc)) return { abort: false, skip: true };
    return { abort: false, skip: false, settings: latestSettings };
  }

  async syncOnce() {
    if (this._syncing || this._stopped) return;
    this._syncing = true;
    const runGen = this._runGen;
    try {
      const settings = this.store.getSettings();
      const active = this._isWatcherActive(settings);

      const accounts = this.store.listAccounts();
      const eligibleIds = new Set(
        active ? accounts.filter((a) => this._isAccountEligible(a)).map((a) => a.id) : []
      );

      // Close persistent contexts for accounts no longer eligible
      for (const accId of [...this._initializedAccounts]) {
        if (this._isAborted(runGen)) return;
        if (!eligibleIds.has(accId)) {
          await this.browserManager.closePersistentContext(accId);
          this._clearAccountState(accId);
        }
      }

      if (!active || this._isAborted(runGen)) return;

      let launchedThisTick = 0;
      for (const accId of eligibleIds) {
        let state = this._checkSyncState(accId, runGen);
        if (state.abort) return;
        if (state.skip) continue;

        const wasActive = this.browserManager.isPersistentActive(accId);
        if (!wasActive && launchedThisTick > 0 && this.startupStaggerMs > 0) {
          await this.sleep(this.startupStaggerMs);
          state = this._checkSyncState(accId, runGen);
          if (state.abort) return;
          if (state.skip) continue;
        }

        await this._watchAccount(accId, state.settings, runGen);
        if (this._isAborted(runGen)) return;
        if (!wasActive && this.browserManager.isPersistentActive(accId)) {
          launchedThisTick += 1;
        }
      }
    } finally {
      this._syncing = false;
    }
  }

  async _haltAccountOnError(accountId, reason, logMessage) {
    await this.browserManager.closePersistentContext(accountId);
    this._clearAccountState(accountId);
    if (this._wsTriggerTimers.has(accountId)) {
      clearTimeout(this._wsTriggerTimers.get(accountId));
      this._wsTriggerTimers.delete(accountId);
    }
    this.store.setAccountStatus(accountId, 'NEEDS_ATTENTION', reason);
    this.store.addLog({
      level: 'error',
      accountId,
      flow: 'reply',
      message: logMessage,
    });
  }

  async _watchAccount(accountId, settings, runGen = this._runGen) {
    let entry;
    try {
      const wasActive = this.browserManager.isPersistentActive(accountId);
      entry = await this.browserManager.ensurePersistentContext(accountId, {
        headless: Boolean(settings.headless),
        onClose: () => {
          this._clearAccountState(accountId);
        },
      });
      if (this._isAborted(runGen)) {
        await this.browserManager.closePersistentContext(accountId);
        this._clearAccountState(accountId);
        return;
      }
      if (!wasActive || !this._initializedAccounts.has(accountId)) {
        const curUrl = entry.watcherPage.url?.() || '';
        if (!curUrl || curUrl === 'about:blank' || !curUrl.startsWith(this.homeUrl.replace(/\/$/, ''))) {
          await entry.watcherPage.goto(this.homeUrl, { waitUntil: 'domcontentloaded' });
          await entry.watcherPage.waitForTimeout?.(1500);
        }
        if (this._isAborted(runGen)) {
          await this.browserManager.closePersistentContext(accountId);
          this._clearAccountState(accountId);
          return;
        }
        await assertAuthenticated(entry.watcherPage);
        if (this._isAborted(runGen)) {
          await this.browserManager.closePersistentContext(accountId);
          this._clearAccountState(accountId);
          return;
        }
        this._attachNetworkListener(accountId, entry.watcherPage);
        this._initializedAccounts.add(accountId);
        const acc = this.store.getAccount(accountId);
        this.store.addLog({
          level: 'info',
          accountId,
          flow: 'reply',
          message: `Real-time: Đang mở sẵn trang Thông báo Facebook cho "${acc?.name || accountId}" (tự kiểm tra mỗi ${settings.notificationScanIntervalMinutes || 1} phút + bắt thông báo tức thì).`,
        });
        // Scan notifications immediately on startup
        this._lastPeriodicBellAt.set(accountId, this.now());
        const foundInit = await this._scanNotificationsPageDom(accountId, entry.watcherPage);
        if (foundInit === 0) {
          await this._readInPageBellDropdown(accountId, entry.watcherPage);
        }
      }
    } catch (err) {
      if (err instanceof ProfileLockedError) return;
      if (err instanceof ProxyError) {
        await this._haltAccountOnError(
          accountId,
          err.message,
          `Real-time dừng do lỗi Proxy/IP (${err.code}): ${err.message}`
        );
        return;
      }
      if (err instanceof CheckpointError) {
        await this._haltAccountOnError(
          accountId,
          err.message,
          `Real-time dừng do sự cố đăng nhập/checkpoint: ${err.message}`
        );
      }
      return;
    }

    const page = entry.watcherPage;
    if (!page || page.isClosed?.()) return;

    try {
      await assertAuthenticated(page);
    } catch (err) {
      if (err instanceof ProxyError) {
        await this._haltAccountOnError(
          accountId,
          err.message,
          `Real-time dừng do lỗi Proxy/IP (${err.code}): ${err.message}`
        );
        return;
      }
      if (err instanceof CheckpointError) {
        await this._haltAccountOnError(
          accountId,
          err.message,
          `Real-time phát hiện checkpoint/đăng xuất: ${err.message}`
        );
      }
      return;
    }

    // Pure local DOM inspection (ZERO network requests to Facebook)
    const signals = await page
      .evaluate(() => {
        // Signal 1: live visible notification toast links for group comments & post approvals
        const links = Array.from(
          document.querySelectorAll('a[href*="comment_id="], a[href*="notif_t=group_comment"], a[href*="post_approved"], a[href*="/groups/"]')
        );
        const toasts = [];
        const seen = new Set();
        for (const a of links) {
          if (!a.offsetParent) continue;
          const href = a.getAttribute('href') || '';
          if (!href.includes('/groups/')) continue;
          const txt = (a.innerText || '').trim();
          const isComment = href.includes('notif_t=group_comment') || href.includes('comment_id=');
          const isApproval =
            href.includes('post_approved') ||
            /phê duyệt bài viết|duyệt bài viết|đã được (?:phê )?duyệt|approved your post|was approved/i.test(txt);
          if (isComment || isApproval) {
            const full = new URL(href, location.href).toString();
            if (!seen.has(full)) {
              seen.add(full);
              toasts.push({ href: full, text: txt });
            }
          }
        }

        // Signal 2: Notification Bell unread count & document.title `(N) Facebook`
        let bellCount = null;
        const bell = document.querySelector(
          '[aria-label*="Thông báo"], [aria-label*="Notifications"]'
        );
        if (bell) {
          const aria = bell.getAttribute('aria-label') || '';
          const m = aria.match(/(\d+)\s*(?:chưa đọc|thông báo chưa đọc|unread)/i);
          if (m) {
            bellCount = Number(m[1]);
          } else {
            const badgeText = (bell.innerText || '').match(/\b(\d+)\b/);
            bellCount = badgeText ? Number(badgeText[1]) : 0;
          }
        }
        const titleMatch = (document.title || '').match(/^\((\d+)\)/);
        const titleCount = titleMatch ? Number(titleMatch[1]) : 0;
        return { toasts, bellCount, titleCount };
      })
      .catch(() => null);

    if (!signals) return;

    // Handle Signal 1: instant toast hits (approvals & comments)
    let handledToast = false;
    for (const toast of signals.toasts) {
      if (await this._dispatchApprovalNotif(accountId, toast)) {
        handledToast = true;
      } else if (this._dispatchRealtimeNotif(accountId, toast)) {
        handledToast = true;
        if (this._wsTriggerTimers.has(accountId)) {
          clearTimeout(this._wsTriggerTimers.get(accountId));
          this._wsTriggerTimers.delete(accountId);
        }
      }
    }

    // Handle Signal 2: Notification Bell or document.title unread count increased
    const prevBell = this._lastBellCount.get(accountId);
    const prevTitle = this._lastTitleCount.get(accountId);
    if (typeof signals.bellCount === 'number') this._lastBellCount.set(accountId, signals.bellCount);
    if (typeof signals.titleCount === 'number') this._lastTitleCount.set(accountId, signals.titleCount);

    const bellIncreased = prevBell !== undefined && typeof signals.bellCount === 'number' && signals.bellCount > prevBell;
    const titleIncreased = prevTitle !== undefined && typeof signals.titleCount === 'number' && signals.titleCount > prevTitle;

    if ((bellIncreased || titleIncreased) && !handledToast) {
      const reason = bellIncreased
        ? `chuông thông báo tăng (${prevBell} → ${signals.bellCount})`
        : `tiêu đề Facebook báo thông báo mới (${prevTitle} → ${signals.titleCount})`;
      this._lastPeriodicBellAt.set(accountId, this.now());
      await this._triggerBellCheck(accountId, page, reason);
      return;
    }

    // Periodic reliable refresh of the already-open /notifications tab (every notificationScanIntervalMinutes, default 1m)
    const periodicMs = Math.max(1, Number(settings.notificationScanIntervalMinutes) || 1) * 60_000;
    const lastPeriodic = this._lastPeriodicBellAt.get(accountId) || 0;
    if (!handledToast && !this._inFlightBellScan.has(accountId) && this.now() - lastPeriodic >= periodicMs) {
      this._lastPeriodicBellAt.set(accountId, this.now());
      this._inFlightBellScan.add(accountId);
      try {
        if (page.url().includes('/notifications')) {
          await page.reload({ waitUntil: 'domcontentloaded' }).catch(() => {});
          await page
            .waitForSelector('a[href*="notif_t=group_comment"], a[href*="/groups/"]', { timeout: 3500 })
            .catch(() => {});
        }
        const found = await this._scanNotificationsPageDom(accountId, page);
        if (found === 0) {
          await this._readInPageBellDropdown(accountId, page);
        }
      } finally {
        this._inFlightBellScan.delete(accountId);
      }
    }
  }
}
