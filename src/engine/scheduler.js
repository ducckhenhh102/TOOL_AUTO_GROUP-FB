import { getLocalDateKey, isWithinActiveHours, parseTimeRangeSlot } from '../core/normalize.js';

function minutesToTodayMs(date, totalMinutes) {
  return new Date(
    date.getFullYear(),
    date.getMonth(),
    date.getDate(),
    Math.floor(totalMinutes / 60),
    totalMinutes % 60,
    0,
    0
  ).getTime();
}

/**
 * Periodically checks active hours, multi-slot/range daily posting, comment scanning, auto-bumping, and cross-commenting.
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
    this._slotTargets = new Map();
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

  /**
   * Computes deterministic per-day start minute and optional window end minute for a slot.
   * - For range slots (`08:00-10:00`): picks a random start inside the first 35% of the window,
   *   and enforces strict cutoff at `endMin` (never starts before `startMin` or at/after `endMin`).
   * - For legacy single-time slots (`08:30`): applies ±jitterMinutes with no hard cutoff.
   */
  _evaluateSlotDue(date, dateKey, rawSlot, nowMinutes, jitterMax, kind, inActiveHours) {
    const parsed = parseTimeRangeSlot(rawSlot);
    if (!parsed) return { due: false, windowEndMs: null };

    const key = `${dateKey}:${kind}:${parsed.canonical}`;
    if (parsed.isRange) {
      if (nowMinutes < parsed.startMin || nowMinutes >= parsed.endMin) {
        return { due: false, windowEndMs: null };
      }
      if (!this._slotTargets.has(key)) {
        const span = parsed.endMin - parsed.startMin;
        const maxOffset = Math.max(0, Math.min(span - 1, Math.floor(span * 0.35)));
        const offset = Math.floor(this.rng() * (maxOffset + 1));
        this._slotTargets.set(key, parsed.startMin + offset);
      }
      const targetMin = this._slotTargets.get(key);
      if (nowMinutes >= targetMin && nowMinutes < parsed.endMin) {
        return { due: true, windowEndMs: minutesToTodayMs(date, parsed.endMin) };
      }
      return { due: false, windowEndMs: null };
    }

    if (!inActiveHours) return { due: false, windowEndMs: null };
    if (!this._slotTargets.has(key)) {
      const offset = Math.round((this.rng() * 2 - 1) * (jitterMax || 0));
      this._slotTargets.set(key, parsed.startMin + offset);
    }
    return { due: nowMinutes >= this._slotTargets.get(key), windowEndMs: null };
  }

  async tick() {
    if (this._ticking) return;
    this._ticking = true;
    try {
      const settings = this.store.getSettings();
      if (settings.masterPaused) return;

      const nowMs = this.now();
      const date = new Date(nowMs);
      const inActiveHours = isWithinActiveHours(date, settings.activeHoursStart, settings.activeHoursEnd);
      const dateKey = getLocalDateKey(date);
      const nowMinutes = date.getHours() * 60 + date.getMinutes();

      // 1. Auto-Reply (Notification scan + tiered fallback sweep) — gated by activeHours
      if (inActiveHours && !settings.realtimeComments) {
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

      // 2. Daily Multi-Slot / Time-Range Posting
      for (const slot of settings.dailyPostSlots || []) {
        const triggerKey = `${dateKey}:${slot}`;
        if (this._triggeredSlots.has(triggerKey)) continue;
        const { due, windowEndMs } = this._evaluateSlotDue(
          date,
          dateKey,
          slot,
          nowMinutes,
          settings.slotJitterMinutes ?? 10,
          'post',
          inActiveHours
        );
        if (due) {
          this._triggeredSlots.add(triggerKey);
          const postOpts = windowEndMs ? { windowEndMs } : undefined;
          (postOpts ? this.workflows.runDailyPostSlot(slot, postOpts) : this.workflows.runDailyPostSlot(slot)).catch(() => {});
        }
      }

      // 3. Auto-Bump (scheduled time ranges/slots if configured, otherwise every 60m within activeHours)
      const bumpSlots = Array.isArray(settings.dailyBumpSlots) ? settings.dailyBumpSlots : [];
      if (bumpSlots.length > 0) {
        for (const slot of bumpSlots) {
          const triggerKey = `${dateKey}:bump:${slot}`;
          if (this._triggeredBumpSlots.has(triggerKey)) continue;
          const { due, windowEndMs } = this._evaluateSlotDue(
            date,
            dateKey,
            slot,
            nowMinutes,
            settings.slotJitterMinutes ?? 10,
            'bump',
            inActiveHours
          );
          if (due) {
            this._triggeredBumpSlots.add(triggerKey);
            const opts = windowEndMs ? { slot, windowEndMs } : { slot };
            this.workflows.runAutoBump(opts).catch(() => {});
          }
        }
      } else if (inActiveHours && nowMs - this._lastBumpAt >= 60 * 60_000) {
        this._lastBumpAt = nowMs;
        this.workflows.runAutoBump().catch(() => {});
      }

      // 4. Cross-Commenting (independent time ranges/slots if configured, otherwise every 60m within activeHours)
      if (settings.crossCommentEnabled && typeof this.workflows.runCrossComment === 'function') {
        const crossSlots = Array.isArray(settings.dailyCrossCommentSlots) ? settings.dailyCrossCommentSlots : [];
        if (crossSlots.length > 0) {
          for (const slot of crossSlots) {
            const crossKey = `${dateKey}:cross:${slot}`;
            if (this._triggeredCrossSlots.has(crossKey)) continue;
            const { due, windowEndMs } = this._evaluateSlotDue(
              date,
              dateKey,
              slot,
              nowMinutes,
              settings.slotJitterMinutes ?? 10,
              'cross',
              inActiveHours
            );
            if (due) {
              this._triggeredCrossSlots.add(crossKey);
              const opts = windowEndMs ? { slot, windowEndMs } : { slot };
              this.workflows.runCrossComment(opts).catch(() => {});
            }
          }
        } else if (inActiveHours && nowMs - this._lastCrossCommentAt >= 60 * 60_000) {
          this._lastCrossCommentAt = nowMs;
          this.workflows.runCrossComment().catch(() => {});
        }
      }
    } finally {
      this._ticking = false;
    }
  }
}
