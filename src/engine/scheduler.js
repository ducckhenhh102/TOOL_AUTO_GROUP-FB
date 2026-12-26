import { getLocalDateKey, isWithinActiveHours } from '../core/normalize.js';

function parseHHMMToMinutes(hhmm) {
  const [h, m] = String(hhmm || '00:00').split(':').map(Number);
  return (Number.isFinite(h) ? h : 0) * 60 + (Number.isFinite(m) ? m : 0);
}

/**
 * Periodically checks active hours, multi-slot daily posting, comment scanning, and auto-bumping.
 */
export class Scheduler {
  constructor({ store, workflows, now = Date.now, rng = Math.random, tickIntervalMs = 15_000 }) {
    this.store = store;
    this.workflows = workflows;
    this.now = now;
    this.rng = rng;
    this.tickIntervalMs = tickIntervalMs;
    this._timer = null;
    this._ticking = false;
    this._notifScanInFlight = false;
    this._lastNotifScanAt = 0;
    this._lastBumpAt = 0;
    this._lastCrossCommentAt = 0;
    this._triggeredSlots = new Set();
    this._triggeredBumpSlots = new Set();
    this._triggeredCrossSlots = new Set();
    this._slotJitters = new Map();
  }

  start() {
    if (this._timer) return;
    this._timer = setInterval(() => {
      this.tick().catch(() => {});
    }, this.tickIntervalMs);
  }

  stop() {
    if (this._timer) {
      clearInterval(this._timer);
      this._timer = null;
    }
  }

  _getSlotTargetMinutes(dateKey, slot, jitterMax, kind = 'post') {
    const key = `${dateKey}:${kind}:${slot}`;
    if (!this._slotJitters.has(key)) {
      const offset = Math.round((this.rng() * 2 - 1) * (jitterMax || 0));
      this._slotJitters.set(key, offset);
    }
    return parseHHMMToMinutes(slot) + this._slotJitters.get(key);
  }

  async tick() {
    if (this._ticking) return;
    this._ticking = true;
    try {
      const settings = this.store.getSettings();
      if (settings.masterPaused) return;

      const nowMs = this.now();
      const date = new Date(nowMs);
      if (!isWithinActiveHours(date, settings.activeHoursStart, settings.activeHoursEnd)) {
        return;
      }

      const dateKey = getLocalDateKey(date);
      const nowMinutes = date.getHours() * 60 + date.getMinutes();

      // 1. Auto-Reply (Notification scan + tiered fallback sweep)
      // When realtimeComments is enabled, RealtimeWatcher handles live notifications instantly;
      // Scheduler only runs periodic polling when realtimeComments is disabled.
      if (!settings.realtimeComments) {
        const scanMinutes = Math.max(1, Number(settings.notificationScanIntervalMinutes) || 1);
        const scanMs = scanMinutes * 60_000;
        if (!this._notifScanInFlight && nowMs - this._lastNotifScanAt >= scanMs) {
          this._lastNotifScanAt = nowMs;
          this._notifScanInFlight = true;
          (async () => {
            try {
              await this.workflows.runNotificationAndReplyScan({ includeFallback: true });
            } catch {
              // logged by workflow/queue
            } finally {
              this._notifScanInFlight = false;
            }
          })();
        }
      }

      // 2. Daily Multi-Slot Posting (non-blocking so 15m reply scans stay responsive)
      for (const slot of settings.dailyPostSlots || []) {
        const triggerKey = `${dateKey}:${slot}`;
        if (this._triggeredSlots.has(triggerKey)) continue;
        const targetMinutes = this._getSlotTargetMinutes(dateKey, slot, settings.slotJitterMinutes ?? 10);
        if (nowMinutes >= targetMinutes) {
          this._triggeredSlots.add(triggerKey);
          this.workflows.runDailyPostSlot(slot).catch(() => {});
        }
      }

      // 3. Auto-Bump (scheduled time slots if configured, otherwise every 60m)
      const bumpSlots = Array.isArray(settings.dailyBumpSlots) ? settings.dailyBumpSlots : [];
      if (bumpSlots.length > 0) {
        for (const slot of bumpSlots) {
          const triggerKey = `${dateKey}:bump:${slot}`;
          if (this._triggeredBumpSlots.has(triggerKey)) continue;
          const targetMinutes = this._getSlotTargetMinutes(dateKey, slot, settings.slotJitterMinutes ?? 10, 'bump');
          if (nowMinutes >= targetMinutes) {
            this._triggeredBumpSlots.add(triggerKey);
            this.workflows.runAutoBump({ slot }).catch(() => {});
          }
        }
      } else if (nowMs - this._lastBumpAt >= 60 * 60_000) {
        this._lastBumpAt = nowMs;
        this.workflows.runAutoBump().catch(() => {});
      }

      // 4. Cross-Commenting (independent schedule if configured, otherwise every 60m)
      if (settings.crossCommentEnabled && typeof this.workflows.runCrossComment === 'function') {
        const crossSlots = Array.isArray(settings.dailyCrossCommentSlots) ? settings.dailyCrossCommentSlots : [];
        if (crossSlots.length > 0) {
          for (const slot of crossSlots) {
            const crossKey = `${dateKey}:cross:${slot}`;
            if (this._triggeredCrossSlots.has(crossKey)) continue;
            const targetMinutes = this._getSlotTargetMinutes(dateKey, slot, settings.slotJitterMinutes ?? 10, 'cross');
            if (nowMinutes >= targetMinutes) {
              this._triggeredCrossSlots.add(crossKey);
              this.workflows.runCrossComment({ slot }).catch(() => {});
            }
          }
        } else if (nowMs - this._lastCrossCommentAt >= 60 * 60_000) {
          this._lastCrossCommentAt = nowMs;
          this.workflows.runCrossComment().catch(() => {});
        }
      }
    } finally {
      this._ticking = false;
    }
  }
}
