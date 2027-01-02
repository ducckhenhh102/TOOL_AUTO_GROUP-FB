import fs from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import { chromium } from 'playwright-core';
import { checkAccountIp, findNetworkConflicts, Socks5BridgeManager } from '../core/network.js';

const DEFAULT_VIEWPORT = Object.freeze({ width: 1366, height: 768 });
const WEBRTC_ISOLATION_ARGS = Object.freeze([
  '--force-webrtc-ip-handling-policy=disable_non_proxied_udp',
  '--enforce-webrtc-ip-permission-check',
]);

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

export class ProxyError extends Error {
  constructor(message, code = 'PROXY_ERROR') {
    super(message);
    this.name = 'ProxyError';
    this.code = code;
  }
}

function isValidProxyConfigForLaunch(network) {
  if (!network || network.mode !== 'proxy') return false;
  if (network.protocol !== 'http' && network.protocol !== 'socks5') return false;
  if (typeof network.host !== 'string' || !network.host || /\s/.test(network.host) || /[/?#@]/.test(network.host)) {
    return false;
  }
  if (network.host.includes(':') && net.isIP(network.host) !== 6) return false;

  const port =
    typeof network.port === 'number'
      ? network.port
      : /^\d+$/.test(String(network.port ?? '').trim())
        ? Number(String(network.port).trim())
        : NaN;
  return Number.isInteger(port) && port >= 1 && port <= 65535;
}

function sanitizeSecrets(message, network) {
  let out = String(message || '');
  const password = network?.password;
  if (!password) return out;

  const secrets = [password];
  try {
    secrets.push(encodeURIComponent(password));
  } catch {
    // ignore malformed URI sequence
  }
  if (network.username !== undefined) {
    secrets.push(Buffer.from(`${network.username || ''}:${password}`, 'utf8').toString('base64'));
  }
  for (const secret of secrets) {
    if (secret && secret.length >= 4) {
      out = out.split(secret).join('***');
    }
  }
  return out;
}

function isIpCheckStale(network, { forceCheck = false, nowMs, ttlMs }) {
  if (forceCheck) return true;
  if (network.lastCheckOk !== true) return true;
  if (typeof network.lastCheckedAt !== 'number' || !Number.isFinite(network.lastCheckedAt)) return true;
  return nowMs - network.lastCheckedAt >= ttlMs;
}

function resolveAccountViewport(account) {
  const vp = account?.viewport;
  if (vp && Number.isInteger(vp.width) && vp.width > 0 && Number.isInteger(vp.height) && vp.height > 0) {
    return { width: vp.width, height: vp.height };
  }
  return { ...DEFAULT_VIEWPORT };
}

function getNetworkLaunchKey(network) {
  if (!network || network.mode !== 'proxy') return 'direct';
  return `${network.protocol}:${String(network.host || '').trim().toLowerCase()}:${Number(network.port)}:${String(network.username || '').trim()}:${String(network.password || '')}`;
}

/**
 * Manages per-account persistent Chrome profiles via Playwright with Two-Gate proxy/IP isolation.
 */
export class BrowserManager {
  /**
   * @param {{ profilesDir: string, chromeExecutablePath?: string, launchPersistentContext?: Function, store?: object, checkIpFn?: Function, bridgeManager?: Socks5BridgeManager, now?: Function }} options
   */
  constructor({
    profilesDir,
    chromeExecutablePath,
    launchPersistentContext,
    store,
    checkIpFn,
    bridgeManager,
    now,
  } = {}) {
    this.profilesDir = profilesDir;
    this.chromeExecutablePath = chromeExecutablePath;
    this._launch = launchPersistentContext || ((dir, opts) => chromium.launchPersistentContext(dir, opts));
    this.store = store || null;
    this.checkIpFn = checkIpFn || checkAccountIp;
    this.bridgeManager = bridgeManager || new Socks5BridgeManager();
    this.now = now || Date.now;
    this.manualContexts = new Map();
    this.persistentContexts = new Map();
    this.activeContexts = new Set();
    this._activeTempContexts = new Map();
    this._accountLocks = new Map();
    this._inFlightIpChecks = new Map();
    this._networkGeneration = new Map();
    this._globalGeneration = 0;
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

  _getNetworkGen(accountId) {
    return `${this._globalGeneration}:${this._networkGeneration.get(accountId) || 0}`;
  }

  _bumpNetworkGen(accountId) {
    this._networkGeneration.set(accountId, (this._networkGeneration.get(accountId) || 0) + 1);
  }

  async _withAccountLock(accountId, fn) {
    const prev = this._accountLocks.get(accountId) || Promise.resolve();
    let release;
    const current = new Promise((res) => {
      release = res;
    });
    const tail = prev.then(() => current);
    this._accountLocks.set(accountId, tail);

    await prev;
    try {
      return await fn();
    } finally {
      release();
      if (this._accountLocks.get(accountId) === tail) {
        this._accountLocks.delete(accountId);
      }
    }
  }

  _trackTempContext(accountId, context) {
    this.activeContexts.add(context);
    let set = this._activeTempContexts.get(accountId);
    if (!set) {
      set = new Set();
      this._activeTempContexts.set(accountId, set);
    }
    set.add(context);
  }

  _untrackTempContext(accountId, context) {
    this.activeContexts.delete(context);
    const set = this._activeTempContexts.get(accountId);
    if (set) {
      set.delete(context);
      if (set.size === 0) {
        this._activeTempContexts.delete(accountId);
      }
    }
  }

  async _closeBridgeIfIdle(accountId) {
    if (
      this.isManualLoginActive(accountId) ||
      this.isPersistentActive(accountId) ||
      (this._activeTempContexts.get(accountId)?.size || 0) > 0
    ) {
      return;
    }
    await this.bridgeManager.closeBridge(accountId).catch(() => {});
  }

  _runDeduplicatedIpCheck(accountId, netCfg, { mode, accountName } = {}) {
    const netKey = getNetworkLaunchKey(netCfg);
    const expectedGen = this._getNetworkGen(accountId);
    const checkKey = `${accountId}::${netKey}::${expectedGen}`;
    let inFlight = this._inFlightIpChecks.get(checkKey);
    if (!inFlight) {
      inFlight = (async () => {
        let res;
        try {
          res = await this.checkIpFn(netCfg);
        } catch (err) {
          res = {
            ok: false,
            errorCode: 'IP_CHECK_FAILED',
            message: sanitizeSecrets(err?.message || 'Không thể kiểm tra IP công khai.', netCfg),
          };
        }

        const currentAccount = this.store.getAccount(accountId);
        const currentNetKey = currentAccount ? getNetworkLaunchKey(currentAccount.network) : '';
        if (this._getNetworkGen(accountId) !== expectedGen || !currentAccount || currentNetKey !== netKey) {
          return {
            ok: false,
            ip: '',
            stale: true,
            message: 'Cấu hình mạng của tài khoản đã thay đổi hoặc đã được đặt lại.',
          };
        }

        const ok = Boolean(res?.ok);
        const ip = ok ? String(res?.ip || '').trim() : '';
        const checkedAt = this.now();
        const safeError = ok ? '' : sanitizeSecrets(res?.message || 'Proxy không hoạt động', netCfg);

        if (mode === 'proxy') {
          this.store.updateAccountIpCheck(accountId, {
            ok,
            ip,
            error: safeError,
            checkedAt,
          });
        } else if (ok) {
          this.store.updateAccountIpCheck(accountId, {
            ok: true,
            ip,
            error: '',
            checkedAt,
          });
        } else {
          const warnMsg = sanitizeSecrets(res?.message || 'Không thể kiểm tra IP mạng nhà lúc này', netCfg);
          this.store.addLog({
            level: 'warn',
            accountId,
            flow: 'network',
            message: `Cảnh báo kiểm tra IP mạng nhà (${accountName || accountId}): ${warnMsg}. Vẫn tiếp tục mở trình duyệt.`,
          });
        }

        return { ok, ip, stale: false, message: safeError };
      })().finally(() => {
        if (this._inFlightIpChecks.get(checkKey) === inFlight) {
          this._inFlightIpChecks.delete(checkKey);
        }
      });
      this._inFlightIpChecks.set(checkKey, inFlight);
    }
    return inFlight;
  }

  async _verifyAccountNetwork(accountId, { forceCheck = false } = {}) {
    if (!this.store) {
      return {
        network: { mode: 'direct' },
        viewport: { ...DEFAULT_VIEWPORT },
      };
    }

    const account = this.store.getAccount(accountId);
    if (!account) {
      return {
        network: { mode: 'direct' },
        viewport: { ...DEFAULT_VIEWPORT },
      };
    }

    const settings = this.store.getSettings() || {};
    const rawTtl = Number(settings.ipCheckTtlMinutes ?? 15);
    const ttlMs = Math.max(1, Number.isFinite(rawTtl) ? rawTtl : 15) * 60_000;
    const rawNet = account.network && typeof account.network === 'object' ? account.network : { mode: 'direct' };
    const mode = rawNet.mode === 'proxy' ? 'proxy' : 'direct';

    // Gate 1 (ALWAYS-ON for proxy accounts, even when strictIpIsolation === false)
    if (mode === 'proxy') {
      if (!isValidProxyConfigForLaunch(rawNet)) {
        throw new ProxyError('Cấu hình Proxy chưa hợp lệ hoặc còn thiếu host/port.', 'INVALID_PROXY');
      }

      if (isIpCheckStale(rawNet, { forceCheck, nowMs: this.now(), ttlMs })) {
        const res = await this._runDeduplicatedIpCheck(accountId, rawNet, {
          mode: 'proxy',
          accountName: account.name,
        });
        if (!res.ok) {
          throw new ProxyError(res.message || 'Proxy không hoạt động', 'PROXY_ERROR');
        }
      }
    }

    // Gate 2 (OPTIONAL — ONLY when user explicitly enables strictIpIsolation === true)
    if (settings.strictIpIsolation === true) {
      const configConflicts = findNetworkConflicts(this.store.listAccounts(), accountId, {
        includeTargetIfDisabled: true,
      });
      const dupConfig = configConflicts.find(
        (c) => c.code === 'DUPLICATE_DIRECT' || c.code === 'DUPLICATE_PROXY'
      );
      if (dupConfig) {
        throw new ProxyError(dupConfig.message, 'IP_CONFLICT');
      }

      if (mode === 'direct') {
        const latestAccount = this.store.getAccount(accountId) || account;
        const latestNet = latestAccount.network || rawNet;
        if (isIpCheckStale(latestNet, { forceCheck, nowMs: this.now(), ttlMs })) {
          const directRes = await this._runDeduplicatedIpCheck(accountId, latestNet, {
            mode: 'direct',
            accountName: latestAccount.name,
          });
          if (directRes?.stale) {
            throw new ProxyError(directRes.message || 'Cấu hình mạng của tài khoản đã được đặt lại.', 'PROXY_ERROR');
          }
        }
      }

      const exitConflicts = findNetworkConflicts(this.store.listAccounts(), accountId, {
        includeTargetIfDisabled: true,
      });
      const dupExit = exitConflicts.find((c) => c.code === 'DUPLICATE_EXIT_IP');
      if (dupExit) {
        throw new ProxyError(dupExit.message, 'IP_CONFLICT');
      }
    }

    const freshAccount = this.store.getAccount(accountId) || account;
    return {
      network: freshAccount.network || { mode: 'direct' },
      viewport: resolveAccountViewport(freshAccount),
    };
  }

  async _resolvePlaywrightProxy(accountId, network) {
    if (!network || network.mode !== 'proxy') {
      await this.bridgeManager.closeBridge(accountId).catch(() => {});
      return undefined;
    }

    const host = String(network.host || '').trim();
    const formattedHost = host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
    const port = Number(network.port);
    const username = String(network.username || '').trim();
    const password = String(network.password || '');

    if (network.protocol === 'http') {
      await this.bridgeManager.closeBridge(accountId).catch(() => {});
      return {
        server: `http://${formattedHost}:${port}`,
        ...(username || password ? { username, password } : {}),
      };
    }

    if (network.protocol === 'socks5') {
      if (!username && !password) {
        await this.bridgeManager.closeBridge(accountId).catch(() => {});
        return { server: `socks5://${formattedHost}:${port}` };
      }
      try {
        const bridge = await this.bridgeManager.ensureBridge(accountId, network);
        return { server: bridge.server };
      } catch (err) {
        throw new ProxyError(
          sanitizeSecrets(err?.message || 'Không thể khởi tạo cầu nối proxy SOCKS5 cục bộ.', network),
          'PROXY_ERROR'
        );
      }
    }

    throw new ProxyError('Giao thức proxy không được hỗ trợ.', 'INVALID_PROXY');
  }

  async _launchContext(accountId, headless) {
    const gen = this._getNetworkGen(accountId);
    const { network, viewport } = await this._verifyAccountNetwork(accountId);
    if (this._getNetworkGen(accountId) !== gen) {
      throw new ProxyError('Cấu hình mạng của tài khoản đã được đặt lại.', 'PROXY_ERROR');
    }

    const proxy = await this._resolvePlaywrightProxy(accountId, network);
    if (this._getNetworkGen(accountId) !== gen) {
      await this._closeBridgeIfIdle(accountId);
      throw new ProxyError('Cấu hình mạng của tài khoản đã được đặt lại.', 'PROXY_ERROR');
    }

    const profileDir = this.getProfileDir(accountId);
    await fs.mkdir(profileDir, { recursive: true });
    const args = [
      '--disable-blink-features=AutomationControlled',
      '--disable-notifications',
      '--no-first-run',
      '--no-default-browser-check',
      ...(network.mode === 'proxy' ? WEBRTC_ISOLATION_ARGS : []),
    ];
    const opts = {
      channel: this.chromeExecutablePath ? undefined : 'chrome',
      executablePath: this.chromeExecutablePath || undefined,
      headless,
      viewport,
      ...(proxy ? { proxy } : {}),
      ignoreDefaultArgs: ['--enable-automation'],
      args,
    };

    try {
      const context = await this._launch(profileDir, opts);
      if (this._getNetworkGen(accountId) !== gen) {
        await context?.close?.().catch(() => {});
        await this._closeBridgeIfIdle(accountId);
        throw new ProxyError('Cấu hình mạng của tài khoản đã được đặt lại.', 'PROXY_ERROR');
      }
      return { context, networkKey: getNetworkLaunchKey(network) };
    } catch (err) {
      await this._closeBridgeIfIdle(accountId);
      throw err;
    }
  }

  async ensurePersistentContext(accountId, { headless = false, onClose } = {}) {
    if (this.isManualLoginActive(accountId)) {
      throw new ProfileLockedError();
    }
    const existing = this.persistentContexts.get(accountId);
    if (existing && existing.headless === headless && existing.watcherPage && !existing.watcherPage.isClosed?.()) {
      return existing;
    }

    return this._withAccountLock(accountId, async () => {
      if (this.isManualLoginActive(accountId)) {
        throw new ProfileLockedError();
      }
      const again = this.persistentContexts.get(accountId);
      if (again && again.headless === headless && again.watcherPage && !again.watcherPage.isClosed?.()) {
        return again;
      }
      if (again) {
        await this.closePersistentContext(accountId);
      }

      const gen = this._getNetworkGen(accountId);
      const { context, networkKey } = await this._launchContext(accountId, headless);
      let watcherPage;
      try {
        watcherPage = context.pages()[0] || (await context.newPage());
        watcherPage.setDefaultTimeout?.(20_000);
      } catch (err) {
        await context.close().catch(() => {});
        await this._closeBridgeIfIdle(accountId);
        throw err;
      }

      if (this._getNetworkGen(accountId) !== gen) {
        await watcherPage?.close?.().catch(() => {});
        await context.close().catch(() => {});
        await this._closeBridgeIfIdle(accountId);
        throw new ProxyError('Cấu hình mạng của tài khoản đã được đặt lại.', 'PROXY_ERROR');
      }

      const entry = { context, watcherPage, headless, networkKey };
      this.persistentContexts.set(accountId, entry);
      context.on('close', () => {
        if (this.persistentContexts.get(accountId)?.context === context) {
          this.persistentContexts.delete(accountId);
          this._closeBridgeIfIdle(accountId).catch(() => {});
          if (onClose) onClose();
        }
      });
      return entry;
    });
  }

  async closePersistentContext(accountId) {
    const entry = this.persistentContexts.get(accountId);
    if (!entry) return;
    this.persistentContexts.delete(accountId);
    await entry.context.close().catch(() => {});
    await this._closeBridgeIfIdle(accountId);
  }

  async openManualLogin(accountId, onClose) {
    if (this.manualContexts.has(accountId)) {
      const existing = this.manualContexts.get(accountId);
      if (existing && !existing.pending && typeof existing.pages === 'function') {
        const page = existing.pages()[0];
        if (page && typeof page.bringToFront === 'function') {
          await page.bringToFront().catch(() => {});
        }
      }
      return;
    }
    const pendingToken = { pending: true };
    this.manualContexts.set(accountId, pendingToken);
    let context = null;
    try {
      const pendingLock = this._accountLocks.get(accountId);
      if (pendingLock) {
        await pendingLock.catch(() => {});
      }
      await this.closePersistentContext(accountId);
      if (this.manualContexts.get(accountId) !== pendingToken) {
        await this._closeBridgeIfIdle(accountId);
        return;
      }

      const launched = await this._launchContext(accountId, false);
      context = launched.context;
      if (this.manualContexts.get(accountId) !== pendingToken) {
        await context.close().catch(() => {});
        await this._closeBridgeIfIdle(accountId);
        return;
      }

      this.manualContexts.set(accountId, context);
      context.on('close', () => {
        if (this.manualContexts.get(accountId) === context) {
          this.manualContexts.delete(accountId);
          this._closeBridgeIfIdle(accountId).catch(() => {});
          if (onClose) onClose();
        }
      });
      const page = context.pages()[0] || (await context.newPage());
      if (typeof page.goto === 'function') {
        await page.goto('https://www.facebook.com/', { waitUntil: 'domcontentloaded' }).catch(() => {});
      }
    } catch (err) {
      const cur = this.manualContexts.get(accountId);
      if (cur === pendingToken || (context && cur === context)) {
        this.manualContexts.delete(accountId);
      }
      if (context) {
        await context.close().catch(() => {});
      }
      await this._closeBridgeIfIdle(accountId);
      throw err;
    }
  }

  async closeManualLogin(accountId) {
    if (!this.manualContexts.has(accountId)) return;
    const context = this.manualContexts.get(accountId);
    this.manualContexts.delete(accountId);
    if (context && typeof context.close === 'function') {
      await context.close().catch(() => {});
    }
    await this._closeBridgeIfIdle(accountId);
  }

  async withAccountPage(accountId, { headless = false } = {}, fn) {
    if (this.isManualLoginActive(accountId)) {
      throw new ProfileLockedError();
    }

    return this._withAccountLock(accountId, async () => {
      if (this.isManualLoginActive(accountId)) {
        throw new ProfileLockedError();
      }

      const persistent = this.persistentContexts.get(accountId);
      if (persistent && persistent.context && !persistent.watcherPage?.isClosed?.()) {
        const gen = this._getNetworkGen(accountId);
        let verified;
        try {
          verified = await this._verifyAccountNetwork(accountId);
          if (this._getNetworkGen(accountId) !== gen) {
            throw new ProxyError('Cấu hình mạng của tài khoản đã được đặt lại.', 'PROXY_ERROR');
          }
        } catch (err) {
          if (err instanceof ProxyError) {
            await this.closePersistentContext(accountId);
            await this.bridgeManager.closeBridge(accountId).catch(() => {});
          }
          throw err;
        }

        if (!persistent.networkKey || persistent.networkKey === getNetworkLaunchKey(verified.network)) {
          let workerPage;
          try {
            workerPage = await persistent.context.newPage();
            if (this._getNetworkGen(accountId) !== gen) {
              await this.closePersistentContext(accountId);
              await this.bridgeManager.closeBridge(accountId).catch(() => {});
              throw new ProxyError('Cấu hình mạng của tài khoản đã được đặt lại.', 'PROXY_ERROR');
            }
            workerPage.setDefaultTimeout?.(20_000);
            return await fn(workerPage, persistent.context);
          } finally {
            if (workerPage) {
              await workerPage.close().catch(() => {});
            }
          }
        }

        // Network config changed since persistent launch: close stale context and relaunch with new network
        await this.closePersistentContext(accountId);
      }

      let context;
      try {
        const gen = this._getNetworkGen(accountId);
        const launched = await this._launchContext(accountId, headless);
        context = launched.context;
        if (this._getNetworkGen(accountId) !== gen) {
          await context.close().catch(() => {});
          context = null;
          throw new ProxyError('Cấu hình mạng của tài khoản đã được đặt lại.', 'PROXY_ERROR');
        }
        this._trackTempContext(accountId, context);
        const page = context.pages()[0] || (await context.newPage());
        if (this._getNetworkGen(accountId) !== gen) {
          throw new ProxyError('Cấu hình mạng của tài khoản đã được đặt lại.', 'PROXY_ERROR');
        }
        page.setDefaultTimeout?.(20_000);
        return await fn(page, context);
      } finally {
        if (context) {
          this._untrackTempContext(accountId, context);
          await context.close().catch(() => {});
        }
        await this._closeBridgeIfIdle(accountId);
      }
    });
  }

  async resetAccountNetwork(accountId) {
    this._bumpNetworkGen(accountId);
    await this.closeManualLogin(accountId);
    await this.closePersistentContext(accountId);
    const tempSet = this._activeTempContexts.get(accountId);
    if (tempSet) {
      for (const ctx of [...tempSet]) {
        this._untrackTempContext(accountId, ctx);
        await ctx.close().catch(() => {});
      }
    }
    await this.bridgeManager.closeBridge(accountId);
  }

  async closeAll() {
    this._globalGeneration += 1;
    for (const [accountId, ctx] of this.manualContexts.entries()) {
      this._bumpNetworkGen(accountId);
      this.manualContexts.delete(accountId);
      await ctx?.close?.().catch(() => {});
    }
    for (const [accountId, entry] of this.persistentContexts.entries()) {
      this._bumpNetworkGen(accountId);
      this.persistentContexts.delete(accountId);
      await entry.context.close().catch(() => {});
    }
    for (const accountId of [...this._activeTempContexts.keys()]) {
      this._bumpNetworkGen(accountId);
    }
    this._activeTempContexts.clear();
    for (const ctx of this.activeContexts) {
      await ctx.close().catch(() => {});
    }
    this.activeContexts.clear();
    await this.bridgeManager.closeAll();
  }
}
