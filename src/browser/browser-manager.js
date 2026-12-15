import fs from 'node:fs/promises';
import path from 'node:path';
import { chromium } from 'playwright-core';

export class CheckpointError extends Error {
  constructor(message, code = 'CHECKPOINT') {
    super(message);
    this.name = 'CheckpointError';
    this.code = code;
  }
}

export class ProfileLockedError extends Error {
  constructor(message = 'Hồ sơ trình duyệt đang mở để đăng nhập thủ công') {
    super(message);
    this.name = 'ProfileLockedError';
    this.code = 'PROFILE_LOCKED';
  }
}

/**
 * Manages per-account persistent Chrome profiles via Playwright.
 */
export class BrowserManager {
  /**
   * @param {{ profilesDir: string, chromeExecutablePath?: string, launchPersistentContext?: Function }} options
   */
  constructor({ profilesDir, chromeExecutablePath, launchPersistentContext } = {}) {
    this.profilesDir = profilesDir;
    this.chromeExecutablePath = chromeExecutablePath;
    this._launch = launchPersistentContext || ((dir, opts) => chromium.launchPersistentContext(dir, opts));
    this.manualContexts = new Map();
    this.persistentContexts = new Map();
    this.activeContexts = new Set();
    this._accountLocks = new Map();
  }

  getProfileDir(accountId) {
    return path.join(this.profilesDir, accountId);
  }

  isManualLoginActive(accountId) {
    return this.manualContexts.has(accountId);
  }

  isPersistentActive(accountId) {
    return this.persistentContexts.has(accountId);
  }

  async _launchContext(accountId, headless) {
    const profileDir = this.getProfileDir(accountId);
    await fs.mkdir(profileDir, { recursive: true });
    const opts = {
      channel: this.chromeExecutablePath ? undefined : 'chrome',
      executablePath: this.chromeExecutablePath || undefined,
      headless,
      viewport: { width: 1366, height: 768 },
      ignoreDefaultArgs: ['--enable-automation'],
      args: [
        '--disable-blink-features=AutomationControlled',
        '--disable-notifications',
        '--no-first-run',
        '--no-default-browser-check',
      ],
    };
    return this._launch(profileDir, opts);
  }

  async ensurePersistentContext(accountId, { headless = false, onClose } = {}) {
    if (this.isManualLoginActive(accountId)) {
      throw new ProfileLockedError();
    }
    const existing = this.persistentContexts.get(accountId);
    if (existing && existing.headless === headless && existing.watcherPage && !existing.watcherPage.isClosed?.()) {
      return existing;
    }
    if (existing) {
      await this.closePersistentContext(accountId);
    }

    const prev = this._accountLocks.get(accountId) || Promise.resolve();
    let release;
    const current = new Promise((res) => {
      release = res;
    });
    this._accountLocks.set(accountId, prev.then(() => current));

    await prev;
    try {
      if (this.isManualLoginActive(accountId)) {
        throw new ProfileLockedError();
      }
      const again = this.persistentContexts.get(accountId);
      if (again && again.headless === headless && again.watcherPage && !again.watcherPage.isClosed?.()) {
        return again;
      }
      const context = await this._launchContext(accountId, headless);
      const watcherPage = context.pages()[0] || (await context.newPage());
      watcherPage.setDefaultTimeout?.(20_000);
      const entry = { context, watcherPage, headless };
      this.persistentContexts.set(accountId, entry);
      context.on('close', () => {
        if (this.persistentContexts.get(accountId)?.context === context) {
          this.persistentContexts.delete(accountId);
          if (onClose) onClose();
        }
      });
      return entry;
    } finally {
      release();
    }
  }

  async closePersistentContext(accountId) {
    const entry = this.persistentContexts.get(accountId);
    if (!entry) return;
    this.persistentContexts.delete(accountId);
    await entry.context.close().catch(() => {});
  }

  async openManualLogin(accountId, onClose) {
    if (this.manualContexts.has(accountId)) {
      return;
    }
    this.manualContexts.set(accountId, null);
    try {
      const pendingLock = this._accountLocks.get(accountId);
      if (pendingLock) {
        await pendingLock.catch(() => {});
      }
      await this.closePersistentContext(accountId);
      if (!this.manualContexts.has(accountId)) return;

      const context = await this._launchContext(accountId, false);
      this.manualContexts.set(accountId, context);
      context.on('close', () => {
        this.manualContexts.delete(accountId);
        if (onClose) onClose();
      });
      const page = context.pages()[0] || (await context.newPage());
      if (typeof page.goto === 'function') {
        await page.goto('https://www.facebook.com/', { waitUntil: 'domcontentloaded' }).catch(() => {});
      }
    } catch (err) {
      this.manualContexts.delete(accountId);
      throw err;
    }
  }

  async closeManualLogin(accountId) {
    const context = this.manualContexts.get(accountId);
    if (!context) return;
    this.manualContexts.delete(accountId);
    await context.close().catch(() => {});
  }

  async withAccountPage(accountId, { headless = false } = {}, fn) {
    if (this.isManualLoginActive(accountId)) {
      throw new ProfileLockedError();
    }

    const prev = this._accountLocks.get(accountId) || Promise.resolve();
    let release;
    const current = new Promise((res) => {
      release = res;
    });
    this._accountLocks.set(accountId, prev.then(() => current));

    await prev;
    if (this.isManualLoginActive(accountId)) {
      release();
      throw new ProfileLockedError();
    }

    const persistent = this.persistentContexts.get(accountId);
    if (persistent && persistent.context && !persistent.watcherPage?.isClosed?.()) {
      let workerPage;
      try {
        workerPage = await persistent.context.newPage();
        workerPage.setDefaultTimeout?.(20_000);
        return await fn(workerPage, persistent.context);
      } finally {
        if (workerPage) {
          await workerPage.close().catch(() => {});
        }
        release();
      }
    }

    let context;
    try {
      context = await this._launchContext(accountId, headless);
      this.activeContexts.add(context);
      const page = context.pages()[0] || (await context.newPage());
      page.setDefaultTimeout?.(20_000);
      return await fn(page, context);
    } finally {
      if (context) {
        this.activeContexts.delete(context);
        await context.close().catch(() => {});
      }
      release();
    }
  }

  async closeAll() {
    for (const [accountId, ctx] of this.manualContexts.entries()) {
      this.manualContexts.delete(accountId);
      await ctx?.close().catch(() => {});
    }
    for (const [accountId, entry] of this.persistentContexts.entries()) {
      this.persistentContexts.delete(accountId);
      await entry.context.close().catch(() => {});
    }
    for (const ctx of this.activeContexts) {
      await ctx.close().catch(() => {});
    }
    this.activeContexts.clear();
  }
}
