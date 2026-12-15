import { isWithinActiveHours } from '../core/normalize.js';
import { CheckpointError, ProfileLockedError } from '../browser/browser-manager.js';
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
    homeUrl = 'https://www.facebook.com/',
    pollIntervalMs = 2500,
    now = Date.now,
  }) {
    this.store = store;
    this.browserManager = browserManager;
    this.workflows = workflows;
    this.homeUrl = homeUrl;
    this.pollIntervalMs = pollIntervalMs;
    this.now = now;
    this._timer = null;
    this._syncing = false;
    this._seenToastKeys = new Set();
    this._lastBellCount = new Map();
    this._inFlightBellScan = new Set();
    this._initializedAccounts = new Set();
  }

  start() {
    if (this._timer) return;
    this._timer = setInterval(() => {
      this.syncOnce().catch(() => {});
    }, this.pollIntervalMs);
    this.syncOnce().catch(() => {});
  }

  async stop() {
    if (this._timer) {
      clearInterval(this._timer);
      this._timer = null;
    }
    for (const accId of [...this._initializedAccounts]) {
      await this.browserManager.closePersistentContext(accId);
    }
    this._initializedAccounts.clear();
    this._lastBellCount.clear();
  }

  isListening(accountId) {
    return this._initializedAccounts.has(accountId) && this.browserManager.isPersistentActive(accountId);
  }

  async syncOnce() {
    if (this._syncing) return;
    this._syncing = true;
    try {
      const settings = this.store.getSettings();
      const date = new Date(this.now());
      const active =
        Boolean(settings.realtimeComments) &&
        !settings.masterPaused &&
        isWithinActiveHours(date, settings.activeHoursStart, settings.activeHoursEnd);

      const accounts = this.store.listAccounts();
      const eligibleIds = new Set(
        active
          ? accounts
              .filter(
                (a) =>
                  a.enabled &&
                  a.status !== 'PAUSED' &&
                  a.status !== 'NEEDS_ATTENTION' &&
                  a.status !== 'NOT_LOGGED_IN' &&
                  !this.browserManager.isManualLoginActive(a.id)
              )
              .map((a) => a.id)
          : []
      );

      // Close persistent contexts for accounts no longer eligible
      for (const accId of [...this._initializedAccounts]) {
        if (!eligibleIds.has(accId)) {
          await this.browserManager.closePersistentContext(accId);
          this._initializedAccounts.delete(accId);
          this._lastBellCount.delete(accId);
        }
      }

      if (!active) return;

      for (const accId of eligibleIds) {
        await this._watchAccount(accId, settings);
      }
    } finally {
      this._syncing = false;
    }
  }

  async _watchAccount(accountId, settings) {
    let entry;
    try {
      const wasActive = this.browserManager.isPersistentActive(accountId);
      entry = await this.browserManager.ensurePersistentContext(accountId, {
        headless: Boolean(settings.headless),
        onClose: () => {
          this._initializedAccounts.delete(accountId);
          this._lastBellCount.delete(accountId);
        },
      });
      if (!wasActive || !this._initializedAccounts.has(accountId)) {
        const curUrl = entry.watcherPage.url?.() || '';
        if (!curUrl || curUrl === 'about:blank' || !curUrl.startsWith(this.homeUrl.replace(/\/$/, ''))) {
          await entry.watcherPage.goto(this.homeUrl, { waitUntil: 'domcontentloaded' });
          await entry.watcherPage.waitForTimeout?.(1500);
        }
        await assertAuthenticated(entry.watcherPage);
        this._initializedAccounts.add(accountId);
        const acc = this.store.getAccount(accountId);
        this.store.addLog({
          level: 'info',
          accountId,
          flow: 'reply',
          message: `Real-time: Đang mở sẵn tab Facebook lắng nghe bình luận mới cho "${acc?.name || accountId}".`,
        });
      }
    } catch (err) {
      if (err instanceof ProfileLockedError) return;
      if (err instanceof CheckpointError) {
        await this.browserManager.closePersistentContext(accountId);
        this._initializedAccounts.delete(accountId);
        this.store.setAccountStatus(accountId, 'NEEDS_ATTENTION', err.message);
        this.store.addLog({
          level: 'error',
          accountId,
          flow: 'reply',
          message: `Real-time dừng do sự cố đăng nhập/checkpoint: ${err.message}`,
        });
      }
      return;
    }

    const page = entry.watcherPage;
    if (!page || page.isClosed?.()) return;

    try {
      await assertAuthenticated(page);
    } catch (err) {
      if (err instanceof CheckpointError) {
        await this.browserManager.closePersistentContext(accountId);
        this._initializedAccounts.delete(accountId);
        this.store.setAccountStatus(accountId, 'NEEDS_ATTENTION', err.message);
        this.store.addLog({
          level: 'error',
          accountId,
          flow: 'reply',
          message: `Real-time phát hiện checkpoint/đăng xuất: ${err.message}`,
        });
      }
      return;
    }

    // Pure local DOM inspection (ZERO network requests to Facebook)
    const signals = await page
      .evaluate(() => {
        // Signal 1: live notification toast links for group comments
        const links = Array.from(document.querySelectorAll('a[href*="comment_id="], a[href*="notif_t=group_comment"]'));
        const toasts = [];
        for (const a of links) {
          const href = a.getAttribute('href') || '';
          const txt = (a.innerText || '').trim();
          if (href.includes('/groups/') && (href.includes('notif_t=group_comment') || href.includes('comment_id='))) {
            toasts.push({ href: new URL(href, location.href).toString(), text: txt });
          }
        }

        // Signal 2: Notification Bell unread count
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
        return { toasts, bellCount };
      })
      .catch(() => null);

    if (!signals) return;

    // Handle Signal 1: instant toast hits
    let handledToast = false;
    for (const toast of signals.toasts) {
      const cid = extractCommentIdFromUrl(toast.href);
      const key = cid || toast.href;
      if (this._seenToastKeys.has(key) || (cid && this.store.hasReplied(cid))) continue;
      this._seenToastKeys.add(key);
      if (this._seenToastKeys.size > 500) {
        const first = this._seenToastKeys.values().next().value;
        this._seenToastKeys.delete(first);
      }
      handledToast = true;
      if (typeof this.workflows.handleRealtimeCommentNotification === 'function') {
        this.workflows.handleRealtimeCommentNotification(accountId, toast).catch(() => {});
      }
    }

    // Handle Signal 2: Notification Bell count increased
    if (typeof signals.bellCount === 'number') {
      const prev = this._lastBellCount.get(accountId);
      this._lastBellCount.set(accountId, signals.bellCount);
      if (prev !== undefined && signals.bellCount > prev && !handledToast && !this._inFlightBellScan.has(accountId)) {
        this._inFlightBellScan.add(accountId);
        this.store.addLog({
          level: 'info',
          accountId,
          flow: 'reply',
          message: `Real-time: Chuông thông báo tăng (${prev} → ${signals.bellCount}), kiểm tra bình luận mới ngay...`,
        });
        Promise.resolve(this.workflows.runNotificationAndReplyScan({ includeFallback: false }))
          .catch(() => {})
          .finally(() => {
            this._inFlightBellScan.delete(accountId);
          });
      }
    }
  }
}
