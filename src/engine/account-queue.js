import { CheckpointError, ProfileLockedError, ProxyError } from '../browser/browser-manager.js';

export const PRIORITY = Object.freeze({
  REPLY: 100,
  POST: 50,
  BUMP: 10,
});

/**
 * Serialized per-account priority queue with checkpoint isolation and manual-login lock deferral.
 */
export class AccountQueueManager {
  /**
   * @param {{ store: import('../storage/store.js').Store, browserManager: import('../browser/browser-manager.js').BrowserManager }} deps
   */
  constructor({ store, browserManager }) {
    this.store = store;
    this.browserManager = browserManager;
    this._queues = new Map();
    this._running = new Set();
    this._seq = 0;
  }

  _getQueue(accountId) {
    if (!this._queues.has(accountId)) {
      this._queues.set(accountId, []);
    }
    return this._queues.get(accountId);
  }

  isBusy(accountId) {
    return this._running.has(accountId) || this._getQueue(accountId).length > 0;
  }

  getQueueDepth(accountId) {
    return this._getQueue(accountId).length;
  }

  pauseAccount(accountId, reason = 'Đã tạm dừng thủ công') {
    this.clearAccount(accountId);
    this.store.setAccountStatus(accountId, 'PAUSED', reason);
  }

  resumeAccount(accountId) {
    this.store.setAccountStatus(accountId, 'READY', '');
  }

  setMasterPaused(paused) {
    this.store.updateSettings({ masterPaused: Boolean(paused) });
    if (paused) {
      for (const acc of this.store.listAccounts()) {
        this.clearAccount(acc.id);
      }
    }
  }

  clearAccount(accountId) {
    const q = this._getQueue(accountId);
    while (q.length > 0) {
      const item = q.shift();
      item.resolve({ skipped: 'cleared' });
    }
  }

  enqueue(accountId, job) {
    const priority = job.priority ?? PRIORITY[String(job.kind || 'post').toUpperCase()] ?? PRIORITY.POST;
    return new Promise((resolve) => {
      const q = this._getQueue(accountId);
      q.push({
        seq: ++this._seq,
        priority,
        kind: job.kind || 'post',
        label: job.label || job.kind || 'job',
        run: job.run,
        resolve,
      });
      q.sort((a, b) => b.priority - a.priority || a.seq - b.seq);
      this._drain(accountId);
    });
  }

  async _drain(accountId) {
    if (this._running.has(accountId)) return;
    const q = this._getQueue(accountId);
    if (q.length === 0) return;

    this._running.add(accountId);
    try {
      while (q.length > 0) {
        const item = q.shift();
        const settings = this.store.getSettings();
        const acc = this.store.getAccount(accountId);

        if (settings.masterPaused) {
          item.resolve({ skipped: 'master_paused' });
          continue;
        }
        if (!acc || !acc.enabled || acc.status === 'PAUSED' || acc.status === 'NEEDS_ATTENTION' || acc.status === 'NOT_LOGGED_IN') {
          item.resolve({ skipped: 'account_unavailable' });
          continue;
        }
        if (this.browserManager.isManualLoginActive(accountId)) {
          this.store.addLog({
            level: 'info',
            accountId,
            flow: item.kind,
            message: `Bỏ qua tác vụ "${item.label}" vì Chrome đang mở để đăng nhập thủ công.`,
          });
          item.resolve({ skipped: 'manual_login_active' });
          continue;
        }

        const prevStatus = acc.status;
        this.store.setAccountStatus(accountId, 'RUNNING', item.label);
        try {
          const result = await item.run();
          if (this.store.getAccount(accountId)?.status === 'RUNNING') {
            this.store.setAccountStatus(accountId, prevStatus === 'RUNNING' ? 'READY' : prevStatus, '');
          }
          item.resolve(result);
        } catch (err) {
          if (err instanceof CheckpointError || err instanceof ProxyError) {
            const message =
              err instanceof ProxyError
                ? `Tài khoản "${acc.name}" gặp sự cố mạng/Proxy (${err.code}): ${err.message}. Đã dừng hàng đợi của nick này để tránh trùng/rò IP.`
                : `Tài khoản "${acc.name}" gặp sự cố (${err.code}): ${err.message}. Đã dừng hàng đợi của nick này để chờ bạn xử lý thủ công.`;
            this.store.setAccountStatus(accountId, 'NEEDS_ATTENTION', err.message);
            this.store.addLog({
              level: 'error',
              accountId,
              flow: item.kind,
              message,
            });
            this.clearAccount(accountId);
            item.resolve({ error: err.message, code: err.code });
            break;
          }
          if (err instanceof ProfileLockedError) {
            if (this.store.getAccount(accountId)?.status === 'RUNNING') {
              this.store.setAccountStatus(accountId, 'READY', '');
            }
            item.resolve({ skipped: 'manual_login_active' });
            continue;
          }
          if (this.store.getAccount(accountId)?.status === 'RUNNING') {
            this.store.setAccountStatus(accountId, 'READY', '');
          }
          this.store.addLog({
            level: 'error',
            accountId,
            flow: item.kind,
            message: `Lỗi tác vụ "${item.label}": ${err.message}`,
          });
          item.resolve({ error: err.message });
        }
      }
    } finally {
      this._running.delete(accountId);
    }
  }
}
