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
    this.activeContexts = new Set();
    this._accountLocks = new Map();
  }

  getProfileDir(accountId) {
    return path.join(this.profilesDir, accountId);
  }

  isManualLoginActive(accountId) {
    return this.manualContexts.has(accountId);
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

    let context;
    try {
      context = await this._launchContext(accountId, headless);
      this.activeContexts.add(context);
      const page = context.pages()[0] || (await context.newPage());
      page.setDefaultTimeout(20_000);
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
      await ctx.close().catch(() => {});
    }
    for (const ctx of this.activeContexts) {
      await ctx.close().catch(() => {});
    }
    this.activeContexts.clear();
  }
}
