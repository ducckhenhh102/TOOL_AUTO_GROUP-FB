import crypto from 'node:crypto';
import EventEmitter from 'node:events';
import fs from 'node:fs/promises';
import path from 'node:path';
import { getLocalDateKey, groupPostKey, normalizeGroupUrl, normalizeText, normalizeTimeRangeSlots } from '../core/normalize.js';
import { DEFAULT_ACCOUNT_NETWORK, normalizeNetworkConfig } from '../core/network.js';

export const VIEWPORT_PRESETS = Object.freeze(
  [
    { width: 1366, height: 768 },
    { width: 1440, height: 900 },
    { width: 1280, height: 800 },
    { width: 1536, height: 864 },
    { width: 1600, height: 900 },
  ].map((vp) => Object.freeze(vp))
);

export const DEFAULT_SETTINGS = Object.freeze({
  activeHoursStart: '07:00',
  activeHoursEnd: '22:00',
  dailyPostSlots: ['08:00-10:00', '13:30-15:30', '19:00-21:00'],
  dailyBumpSlots: [],
  dailyCrossCommentSlots: [],
  slotJitterMinutes: 10,
  postDelayMinSec: 90,
  postDelayMaxSec: 240,
  commentDelayMinSec: 15,
  commentDelayMaxSec: 45,
  realtimeComments: true,
  notificationScanIntervalMinutes: 1,
  fallbackRecentIntervalMinutes: 60,
  fallbackOlderIntervalMinutes: 240,
  trackWindowDays: 7,
  pendingExpireDays: 7,
  bumpWindowHours: 24,
  bumpIdleHours: 6,
  maxBumpsPerPost: 1,
  maxBumpsPerGroupPerDay: 1,
  maxPostsPerDay: 45,
  maxPostsPerGroupPerDay: 1,
  maxRepliesPerDay: 50,
  maxBumpsPerDay: 15,
  crossCommentEnabled: true,
  crossCommentWindowHours: 120,
  crossCommentDelayMinutes: 10,
  crossCommentMaxPerPost: 2,
  crossCommentMaxPerDay: 25,
  autoDisableModeratedGroups: true,
  headless: false,
  masterPaused: false,
  accountStaggerMinSec: 30,
  accountStaggerMaxSec: 90,
  ipCheckTtlMinutes: 15,
  strictIpIsolation: false,
});

function isValidViewport(vp) {
  return Boolean(
    vp &&
      typeof vp === 'object' &&
      Number.isInteger(vp.width) &&
      vp.width > 0 &&
      Number.isInteger(vp.height) &&
      vp.height > 0
  );
}

function cloneViewport(vp) {
  return { width: vp.width, height: vp.height };
}

function cloneAccount(acc) {
  if (!acc) return null;
  return {
    ...acc,
    network: acc.network ? { ...acc.network } : { ...DEFAULT_ACCOUNT_NETWORK },
    ...(isValidViewport(acc.viewport) ? { viewport: cloneViewport(acc.viewport) } : {}),
  };
}

/**
 * Returns a shallow copy of `account` with `network.password` removed and `network.hasPassword` added.
 * @param {object} account
 * @returns {object}
 */
export function sanitizeAccountForClient(account) {
  if (!account || typeof account !== 'object') return account;
  const normalizedNet = normalizeNetworkConfig(account.network || {});
  const { password, ...networkWithoutPassword } = normalizedNet;
  const hadPasswordFlag =
    account.network &&
    typeof account.network === 'object' &&
    !('password' in account.network) &&
    Boolean(account.network.hasPassword);
  return {
    ...account,
    ...(isValidViewport(account.viewport) ? { viewport: cloneViewport(account.viewport) } : {}),
    network: {
      ...networkWithoutPassword,
      hasPassword: Boolean(password) || hadPasswordFlag,
    },
  };
}

function createEmptyDb() {
  return {
    settings: { ...DEFAULT_SETTINGS },
    accounts: [],
    groups: [],
    templates: [],
    lastUsedTemplateByType: {},
    posts: [],
    commentLogs: [],
    repliedComments: {},
    completedSlots: {},
    bumpedGroupDates: {},
    crossCommentHistory: {},
    dailyStats: {},
    logs: [],
  };
}

/**
 * Atomic JSON database with `.bak` recovery and event notifications.
 */
export class Store extends EventEmitter {
  /**
   * @param {string} dataDir
   */
  constructor(dataDir) {
    super();
    this.dataDir = dataDir;
    this.profilesDir = path.join(dataDir, 'profiles');
    this.mediaDir = path.join(dataDir, 'media');
    this.dbPath = path.join(dataDir, 'db.json');
    this.bakPath = path.join(dataDir, 'db.json.bak');
    this.tmpPath = path.join(dataDir, 'db.json.tmp');
    this.data = createEmptyDb();
    this._writeChain = Promise.resolve();
    this._dirty = false;
  }

  async init() {
    await fs.mkdir(this.dataDir, { recursive: true });
    await fs.mkdir(this.profilesDir, { recursive: true });
    await fs.mkdir(this.mediaDir, { recursive: true });

    let loaded = null;
    for (const candidate of [this.dbPath, this.bakPath]) {
      try {
        const raw = await fs.readFile(candidate, 'utf8');
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === 'object') {
          loaded = parsed;
          break;
        }
      } catch {
        // Try next candidate
      }
    }

    const base = createEmptyDb();
    if (loaded) {
      const migratedAccounts = [];
      if (Array.isArray(loaded.accounts)) {
        for (const rawAccount of loaded.accounts) {
          if (!rawAccount || typeof rawAccount !== 'object') continue;
          const baseAcc =
            rawAccount.status === 'RUNNING'
              ? { ...rawAccount, status: 'READY', statusNote: '' }
              : { ...rawAccount };
          baseAcc.network = normalizeNetworkConfig(baseAcc.network || {});
          baseAcc.viewport = isValidViewport(baseAcc.viewport)
            ? cloneViewport(baseAcc.viewport)
            : this._pickViewport(migratedAccounts);
          migratedAccounts.push(baseAcc);
        }
      }

      this.data = {
        ...base,
        ...loaded,
        settings: { ...DEFAULT_SETTINGS, ...(loaded.settings || {}) },
        accounts: migratedAccounts,
        lastUsedTemplateByType: loaded.lastUsedTemplateByType || {},
        repliedComments: loaded.repliedComments || {},
        commentLogs: Array.isArray(loaded.commentLogs) ? loaded.commentLogs.slice(0, 2000) : [],
        completedSlots: loaded.completedSlots || {},
        bumpedGroupDates: loaded.bumpedGroupDates || {},
        crossCommentHistory: loaded.crossCommentHistory || {},
        dailyStats: loaded.dailyStats || {},
        logs: Array.isArray(loaded.logs) ? loaded.logs.slice(-500) : [],
      };
      // Restore the safeguard for pending batches saved by earlier versions.
      const firstPending = new Map();
      for (const post of this.data.posts) {
        if (post.status !== 'PENDING_APPROVAL') continue;
        const group = normalizeGroupUrl(post.groupUrl);
        if (!group) continue;
        const key = `${post.accountId}::${group}`;
        const other = firstPending.get(key);
        if (other) {
          other.requiresContentMatch = true;
          post.requiresContentMatch = true;
        } else {
          firstPending.set(key, post);
        }
      }
    } else {
      this.data = base;
      await this._writeNow();
    }
  }

  _scheduleSave() {
    this._dirty = true;
    this._writeChain = this._writeChain.then(() => this._writeNow()).catch(() => {});
  }

  async _writeNow() {
    if (!this._dirty && (await this._exists(this.dbPath))) return;
    const json = JSON.stringify(this.data, null, 2);
    // Only clear the change represented by this snapshot. Updates arriving
    // during the async write must stay dirty for the next queued write.
    this._dirty = false;
    try {
      await fs.writeFile(this.tmpPath, json, 'utf8');
      await fs.rename(this.tmpPath, this.dbPath);
      await fs.copyFile(this.dbPath, this.bakPath).catch(() => {});
    } catch (err) {
      this._dirty = true;
      throw err;
    }
  }

  async _exists(filePath) {
    try {
      await fs.access(filePath);
      return true;
    } catch {
      return false;
    }
  }

  async flush() {
    await this._writeChain;
    if (this._dirty) {
      await this._writeNow();
    }
  }

  _emitState() {
    this._scheduleSave();
    this.emit('state', this.getSnapshot());
  }

  getSnapshot() {
    return {
      settings: { ...this.data.settings },
      accounts: this.data.accounts.map((a) => sanitizeAccountForClient(a)),
      groups: this.data.groups.map((g) => ({ ...g })),
      templates: this.data.templates.map((t) => ({ ...t })),
      posts: this.data.posts.map((p) => ({ ...p })),
      commentLogs: (this.data.commentLogs || []).slice(0, 500).map((c) => ({ ...c })),
      dailyStats: structuredClone(this.data.dailyStats),
      logs: this.data.logs.slice(-200),
    };
  }

  getSettings() {
    return { ...this.data.settings };
  }

  updateSettings(patch) {
    this.data.settings = { ...this.data.settings, ...patch };
    if (Array.isArray(patch?.dailyPostSlots)) {
      this.data.settings.dailyPostSlots = normalizeTimeRangeSlots(patch.dailyPostSlots);
    }
    if (Array.isArray(patch?.dailyBumpSlots)) {
      this.data.settings.dailyBumpSlots = normalizeTimeRangeSlots(patch.dailyBumpSlots);
    }
    if (Array.isArray(patch?.dailyCrossCommentSlots)) {
      this.data.settings.dailyCrossCommentSlots = normalizeTimeRangeSlots(patch.dailyCrossCommentSlots);
    }
    this._emitState();
    return this.getSettings();
  }

  _pickViewport(existingAccounts = []) {
    const used = new Set(
      existingAccounts
        .filter((a) => isValidViewport(a?.viewport))
        .map((a) => `${a.viewport.width}x${a.viewport.height}`)
    );
    const available = VIEWPORT_PRESETS.find((p) => !used.has(`${p.width}x${p.height}`));
    if (available) return cloneViewport(available);
    const fallback = VIEWPORT_PRESETS[existingAccounts.length % VIEWPORT_PRESETS.length];
    return cloneViewport(fallback);
  }

  listAccounts() {
    return this.data.accounts.map((a) => cloneAccount(a));
  }

  getAccount(id) {
    const acc = this.data.accounts.find((a) => a.id === id);
    return cloneAccount(acc);
  }

  upsertAccount(input) {
    const now = Date.now();
    if (input.id) {
      const idx = this.data.accounts.findIndex((a) => a.id === input.id);
      if (idx !== -1) {
        const existing = this.data.accounts[idx];
        const nextNetwork =
          input.network !== undefined
            ? normalizeNetworkConfig(input.network, existing.network)
            : normalizeNetworkConfig(existing.network || {});
        const nextViewport =
          input.viewport !== undefined && isValidViewport(input.viewport)
            ? cloneViewport(input.viewport)
            : isValidViewport(existing.viewport)
              ? cloneViewport(existing.viewport)
              : this._pickViewport(this.data.accounts.filter((a) => a.id !== existing.id));
        const nextAccount = {
          ...existing,
          ...input,
          network: nextNetwork,
          viewport: nextViewport,
          updatedAt: now,
        };
        this.data.accounts[idx] = nextAccount;
        this._emitState();
        return cloneAccount(nextAccount);
      }
    }
    const id = input.id || `acc_${crypto.randomUUID().slice(0, 8)}`;
    const account = {
      id,
      name: input.name || 'Tài khoản Facebook',
      status: input.status || 'NOT_LOGGED_IN',
      statusNote: input.statusNote || '',
      fbProfileName: input.fbProfileName || '',
      fbProfileUrl: input.fbProfileUrl || '',
      enabled: input.enabled !== false,
      network: normalizeNetworkConfig(input.network || {}),
      viewport: isValidViewport(input.viewport)
        ? cloneViewport(input.viewport)
        : this._pickViewport(this.data.accounts),
      createdAt: now,
      updatedAt: now,
    };
    this.data.accounts.push(account);
    this._emitState();
    return cloneAccount(account);
  }

  /**
   * Normalizes and applies a network config patch to an account, preserving credentials when unchanged.
   * @param {string} id
   * @param {object} networkPatch
   * @returns {{ account: object, changed: boolean } | null}
   */
  updateAccountNetwork(id, networkPatch) {
    const idx = this.data.accounts.findIndex((a) => a.id === id);
    if (idx === -1) return null;
    const existing = this.data.accounts[idx];
    const prevNet = normalizeNetworkConfig(existing.network || {});
    const nextNet = normalizeNetworkConfig(networkPatch, prevNet);
    const changed =
      prevNet.mode !== nextNet.mode ||
      prevNet.protocol !== nextNet.protocol ||
      prevNet.host.toLowerCase() !== nextNet.host.toLowerCase() ||
      prevNet.port !== nextNet.port ||
      prevNet.username !== nextNet.username ||
      prevNet.password !== nextNet.password;

    this.data.accounts[idx] = {
      ...existing,
      network: nextNet,
      updatedAt: Date.now(),
    };
    this._emitState();
    return { account: cloneAccount(this.data.accounts[idx]), changed };
  }

  /**
   * Records an exit-IP check result on an account without erasing its proxy password or endpoint config.
   * @param {string} id
   * @param {{ ok: boolean, ip?: string, error?: string, checkedAt?: number }} result
   * @returns {object | null}
   */
  updateAccountIpCheck(id, { ok, ip = '', error = '', checkedAt = Date.now() } = {}) {
    const idx = this.data.accounts.findIndex((a) => a.id === id);
    if (idx === -1) return null;
    const existing = this.data.accounts[idx];
    const currentNet = normalizeNetworkConfig(existing.network || {});
    const nextNet = {
      ...currentNet,
      lastCheckOk: Boolean(ok),
      lastCheckedIp: ok ? String(ip || '').trim() : '',
      lastCheckError: ok ? '' : String(error || ''),
      lastCheckedAt: typeof checkedAt === 'number' && Number.isFinite(checkedAt) ? checkedAt : Date.now(),
    };
    this.data.accounts[idx] = {
      ...existing,
      network: nextNet,
      updatedAt: Date.now(),
    };
    this._emitState();
    return cloneAccount(this.data.accounts[idx]);
  }

  setAccountStatus(id, status, note = '') {
    const idx = this.data.accounts.findIndex((a) => a.id === id);
    if (idx === -1) return null;
    this.data.accounts[idx] = {
      ...this.data.accounts[idx],
      status,
      statusNote: note,
      updatedAt: Date.now(),
    };
    this._emitState();
    return cloneAccount(this.data.accounts[idx]);
  }

  deleteAccount(id) {
    const before = this.data.accounts.length;
    this.data.accounts = this.data.accounts.filter((a) => a.id !== id);
    if (this.data.accounts.length !== before) {
      this._emitState();
      return true;
    }
    return false;
  }

  listGroups() {
    return this.data.groups.map((g) => ({ ...g }));
  }

  addGroup(input) {
    const url = normalizeGroupUrl(input.url);
    if (!url) return null;
    const duplicate = this.data.groups.find((g) => g.url === url && g.accountId === input.accountId);
    if (duplicate) return { ...duplicate };

    const group = {
      id: `grp_${crypto.randomUUID().slice(0, 8)}`,
      url,
      name: input.name || url.split('/groups/')[1] || url,
      accountId: input.accountId,
      enabled: input.enabled !== false,
      lastPostedAt: null,
      createdAt: Date.now(),
    };
    this.data.groups.push(group);
    this._emitState();
    return { ...group };
  }

  addGroupsBulk(itemsOrUrls, accountId) {
    const added = [];
    for (const entry of itemsOrUrls) {
      const rawUrl = typeof entry === 'string' ? entry : entry?.url;
      const customName = typeof entry === 'string' ? '' : String(entry?.name || '').trim();
      const url = normalizeGroupUrl(rawUrl);
      if (!url) continue;
      const exists = this.data.groups.some((g) => g.url === url && g.accountId === accountId);
      if (exists) continue;
      const group = {
        id: `grp_${crypto.randomUUID().slice(0, 8)}`,
        url,
        name: customName || url.split('/groups/')[1] || url,
        accountId,
        enabled: true,
        lastPostedAt: null,
        createdAt: Date.now(),
      };
      this.data.groups.push(group);
      added.push({ ...group });
    }
    if (added.length > 0) this._emitState();
    return added;
  }

  updateGroup(id, patch) {
    const idx = this.data.groups.findIndex((g) => g.id === id);
    if (idx === -1) return null;
    const next = { ...this.data.groups[idx], ...patch };
    if (patch.url) {
      const normalized = normalizeGroupUrl(patch.url);
      if (normalized) next.url = normalized;
    }
    this.data.groups[idx] = next;
    this._emitState();
    return { ...next };
  }

  deleteGroup(id) {
    const before = this.data.groups.length;
    this.data.groups = this.data.groups.filter((g) => g.id !== id);
    if (this.data.groups.length !== before) {
      this._emitState();
      return true;
    }
    return false;
  }

  listTemplates(type) {
    const list = type ? this.data.templates.filter((t) => t.type === type) : this.data.templates;
    return list.map((t) => ({ ...t, images: Array.isArray(t.images) ? [...t.images] : [] }));
  }

  _sanitizeImageList(images) {
    if (!Array.isArray(images)) return [];
    const out = [];
    const seen = new Set();
    for (const raw of images) {
      const name = path.basename(String(raw || '').trim());
      if (!name || !/^[a-zA-Z0-9._-]+$/.test(name) || seen.has(name)) continue;
      seen.add(name);
      out.push(name);
    }
    return out;
  }

  addTemplate({ type, text = '', images = [], enabled = true }) {
    const tpl = {
      id: `tpl_${crypto.randomUUID().slice(0, 8)}`,
      type,
      text: String(text || ''),
      images: this._sanitizeImageList(images),
      enabled: enabled !== false,
      createdAt: Date.now(),
    };
    this.data.templates.push(tpl);
    this._emitState();
    return { ...tpl, images: [...tpl.images] };
  }

  updateTemplate(id, patch) {
    const idx = this.data.templates.findIndex((t) => t.id === id);
    if (idx === -1) return null;
    const next = { ...this.data.templates[idx], ...patch };
    if (patch.images !== undefined) {
      next.images = this._sanitizeImageList(patch.images);
    }
    this.data.templates[idx] = next;
    this._emitState();
    return { ...next, images: Array.isArray(next.images) ? [...next.images] : [] };
  }

  deleteTemplate(id) {
    const before = this.data.templates.length;
    this.data.templates = this.data.templates.filter((t) => t.id !== id);
    if (this.data.templates.length !== before) {
      this._emitState();
      return true;
    }
    return false;
  }

  markTemplateUsed(type, id) {
    this.data.lastUsedTemplateByType[type] = id;
    this._scheduleSave();
  }

  getLastUsedTemplateId(type) {
    return this.data.lastUsedTemplateByType[type] || null;
  }

  listPosts() {
    return this.data.posts.map((p) => ({ ...p }));
  }

  addPost(input) {
    const now = Date.now();
    const post = {
      id: input.id || `post_${crypto.randomUUID().slice(0, 8)}`,
      accountId: input.accountId,
      groupId: input.groupId || '',
      groupUrl: input.groupUrl || '',
      groupName: input.groupName || '',
      postUrl: input.postUrl || '',
      contentSnippet: String(input.contentSnippet || '').slice(0, 120),
      status: input.status || 'TRACKED',
      slotKey: input.slotKey || '',
      bumpEnabled: input.bumpEnabled !== false,
      bumpCount: input.bumpCount || 0,
      crossCommentCount: input.crossCommentCount || 0,
      replyCount: input.replyCount || 0,
      lastBumpedAt: input.lastBumpedAt || null,
      lastCrossCommentedAt: input.lastCrossCommentedAt || null,
      lastCustomerCommentAt: input.lastCustomerCommentAt || null,
      lastScannedAt: input.lastScannedAt || 0,
      createdAt: input.createdAt || now,
      updatedAt: now,
    };
    if (post.status === 'PENDING_APPROVAL') {
      // The dashboard snippet is truncated. Save the actual rendered text until approval.
      post.pendingText = String(input.contentSnippet || '');
      const siblings = this.pendingInGroup(post.accountId, post.groupUrl);
      if (siblings.length) {
        // The last remaining row must still be verified after earlier approvals.
        post.requiresContentMatch = true;
        for (const sibling of siblings) sibling.requiresContentMatch = true;
      }
    }
    this.data.posts.unshift(post);
    this._emitState();
    return { ...post };
  }

  updatePost(id, patch) {
    const idx = this.data.posts.findIndex((p) => p.id === id);
    if (idx === -1) return null;
    this.data.posts[idx] = { ...this.data.posts[idx], ...patch, updatedAt: Date.now() };
    this._emitState();
    return { ...this.data.posts[idx] };
  }

  deletePost(id) {
    const before = this.data.posts.length;
    this.data.posts = this.data.posts.filter((p) => p.id !== id);
    if (this.data.posts.length !== before) {
      this._emitState();
      return true;
    }
    return false;
  }

  pendingInGroup(accountId, href) {
    const group = normalizeGroupUrl(href);
    if (!group) return [];
    return this.data.posts.filter(p => p.accountId === accountId &&
      p.status === 'PENDING_APPROVAL' && normalizeGroupUrl(p.groupUrl) === group);
  }

  findPendingPostMatch(accountId, _notificationText = '', postText = '', href = '') {
    const key = groupPostKey(href);
    if (!key) return null;
    const pending = this.pendingInGroup(accountId, href);
    const known = pending.filter(p => p.postUrl && groupPostKey(p.postUrl) === key);
    if (known.length) return known.length === 1 ? { ...known[0] } : null;

    const normalize = text => normalizeText(text).normalize('NFC').replace(/[\u200B\uFEFF]/g, '');
    const content = normalize(postText);
    const matches = pending.filter(p => {
      if (p.postUrl) return false;
      if (!content) return pending.length === 1 && !p.requiresContentMatch;
      return normalize(p.pendingText ?? p.contentSnippet) === content;
    });
    return matches.length === 1 ? { ...matches[0] } : null;
  }

  hasReplied(key) {
    return Boolean(this.data.repliedComments[key]);
  }

  recordReply(key, meta = {}) {
    this.data.repliedComments[key] = { ...meta, repliedAt: Date.now() };
    this._scheduleSave();
  }

  getRepliedKeySet() {
    return new Set(Object.keys(this.data.repliedComments));
  }

  markSlotDone(groupId, dateKey, slot, accountId = '', groupUrl = '') {
    this.data.completedSlots[`${groupId}:${dateKey}:${slot}`] = Date.now();
    this.data.completedSlots[`${groupId}:${dateKey}`] = Date.now();
    const normUrl = normalizeGroupUrl(groupUrl);
    if (accountId && normUrl) {
      this.data.completedSlots[`acc:${accountId}:${normUrl}:${dateKey}:${slot}`] = Date.now();
      this.data.completedSlots[`acc:${accountId}:${normUrl}:${dateKey}`] = Date.now();
    }
    this._scheduleSave();
  }

  hasPostedGroupOnDate(accountId, groupId, groupUrl, dateKey) {
    if (groupId && this.data.completedSlots[`${groupId}:${dateKey}`]) return true;
    const normUrl = normalizeGroupUrl(groupUrl);
    if (accountId && normUrl && this.data.completedSlots[`acc:${accountId}:${normUrl}:${dateKey}`]) {
      return true;
    }
    const idPrefix = groupId ? `${groupId}:${dateKey}:` : '';
    const urlPrefix = accountId && normUrl ? `acc:${accountId}:${normUrl}:${dateKey}:` : '';
    for (const key of Object.keys(this.data.completedSlots)) {
      if ((idPrefix && key.startsWith(idPrefix)) || (urlPrefix && key.startsWith(urlPrefix))) {
        return true;
      }
    }
    const postedToday = this.data.posts.some((p) => {
      if (!p || p.accountId !== accountId) return false;
      const pUrl = normalizeGroupUrl(p.groupUrl || p.postUrl);
      const sameGroup = (groupId && p.groupId === groupId) || (normUrl && pUrl && pUrl === normUrl);
      if (!sameGroup) return false;
      if (p.slotKey && p.slotKey.startsWith(`${dateKey}:`)) return true;
      return p.createdAt ? getLocalDateKey(new Date(p.createdAt)) === dateKey : false;
    });
    if (postedToday) return true;
    return this.data.groups.some((g) => {
      if (!g || g.accountId !== accountId || !g.lastPostedAt) return false;
      const gUrl = normalizeGroupUrl(g.url);
      const sameGroup = (groupId && g.id === groupId) || (normUrl && gUrl && gUrl === normUrl);
      return sameGroup && getLocalDateKey(new Date(g.lastPostedAt)) === dateKey;
    });
  }

  hasPostedInSlotOrCooldown(accountId, groupId, groupUrl, dateKey, slot, nowMs = Date.now(), cooldownMinutes = 60) {
    if (this.data.completedSlots[`${groupId}:${dateKey}:${slot}`]) return true;
    const normUrl = normalizeGroupUrl(groupUrl);
    if (accountId && normUrl && this.data.completedSlots[`acc:${accountId}:${normUrl}:${dateKey}:${slot}`]) {
      return true;
    }
    const cooldownMs = cooldownMinutes * 60_000;
    const targetSlotKey = `${dateKey}:${slot}`;
    return this.data.posts.some((p) => {
      if (!p || p.accountId !== accountId) return false;
      const pUrl = normalizeGroupUrl(p.groupUrl || p.postUrl);
      const sameGroup = (groupId && p.groupId === groupId) || (normUrl && pUrl && pUrl === normUrl);
      if (!sameGroup) return false;
      if (p.slotKey && p.slotKey === targetSlotKey) return true;
      return Math.abs(nowMs - (p.createdAt || 0)) < cooldownMs;
    });
  }

  getCompletedSlotKeys() {
    return new Set(Object.keys(this.data.completedSlots));
  }

  markGroupBumped(groupId, dateKey) {
    this.data.bumpedGroupDates[`${groupId}:${dateKey}`] = Date.now();
    this._scheduleSave();
  }

  getBumpedGroupDateKeys() {
    return new Set(Object.keys(this.data.bumpedGroupDates));
  }

  markCrossCommented(postId, commenterAccountId, dateKey) {
    const now = Date.now();
    this.data.crossCommentHistory[`${postId}:${commenterAccountId}:${dateKey}`] = now;
    this.data.crossCommentHistory[`post:${postId}:${dateKey}`] = now;
    this._scheduleSave();
  }

  markCrossCommentPrivateSkip(commenterAccountId, groupUrl, postId = '') {
    const now = Date.now();
    const normUrl = normalizeGroupUrl(groupUrl);
    if (commenterAccountId && normUrl) {
      this.data.crossCommentHistory[`private:${commenterAccountId}:${normUrl}`] = now;
    }
    if (commenterAccountId && postId) {
      this.data.crossCommentHistory[`skip:${postId}:${commenterAccountId}`] = now;
    }
    this._scheduleSave();
  }

  getCrossCommentKeys() {
    return new Set(Object.keys(this.data.crossCommentHistory || {}));
  }

  getDailyStats(accountId, dateKey = getLocalDateKey()) {
    const key = `${accountId}:${dateKey}`;
    return { posts: 0, replies: 0, bumps: 0, crossComments: 0, ...(this.data.dailyStats[key] || {}) };
  }

  incrementDailyStat(accountId, kind, dateKey = getLocalDateKey()) {
    const key = `${accountId}:${dateKey}`;
    const cur = this.getDailyStats(accountId, dateKey);
    if (kind === 'post') cur.posts += 1;
    if (kind === 'reply') cur.replies += 1;
    if (kind === 'bump') cur.bumps += 1;
    if (kind === 'crossComment') cur.crossComments += 1;
    this.data.dailyStats[key] = cur;
    this._emitState();
    return cur;
  }

  addLog({ level = 'info', accountId = '', flow = '', message }) {
    const entry = {
      id: `log_${crypto.randomUUID().slice(0, 8)}`,
      ts: Date.now(),
      level,
      accountId,
      flow,
      message: String(message || ''),
    };
    this.data.logs.push(entry);
    if (this.data.logs.length > 500) {
      this.data.logs = this.data.logs.slice(-500);
    }
    this._scheduleSave();
    this.emit('log', entry);
    return entry;
  }

  listLogs(limit = 200) {
    return this.data.logs.slice(-limit);
  }

  addCommentRecord(input) {
    const record = {
      id: `cmt_${crypto.randomUUID().slice(0, 8)}`,
      type: input.type || 'reply', // 'reply' | 'bump' | 'cross'
      accountId: input.accountId || '',
      postOwnerAccountId: input.postOwnerAccountId || '',
      postId: input.postId || '',
      postUrl: input.postUrl || '',
      groupId: input.groupId || '',
      groupUrl: input.groupUrl || '',
      groupName: input.groupName || '',
      targetAuthor: input.targetAuthor || '',
      commentText: String(input.commentText || '').slice(0, 300),
      hasImage: Boolean(input.hasImage),
      createdAt: input.createdAt || Date.now(),
    };
    if (!Array.isArray(this.data.commentLogs)) this.data.commentLogs = [];
    this.data.commentLogs.unshift(record);
    if (this.data.commentLogs.length > 2000) {
      this.data.commentLogs = this.data.commentLogs.slice(0, 2000);
    }
    this._emitState();
    return { ...record };
  }

  listCommentRecords(limit = 500) {
    return (this.data.commentLogs || []).slice(0, limit).map((c) => ({ ...c }));
  }

  deleteCommentRecord(id) {
    if (!Array.isArray(this.data.commentLogs)) return false;
    const before = this.data.commentLogs.length;
    this.data.commentLogs = this.data.commentLogs.filter((c) => c.id !== id);
    if (this.data.commentLogs.length !== before) {
      this._emitState();
      return true;
    }
    return false;
  }
}
