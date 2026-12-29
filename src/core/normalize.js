import crypto from 'node:crypto';

const FB_HOSTS = new Set(['facebook.com', 'www.facebook.com', 'm.facebook.com', 'web.facebook.com', 'mbasic.facebook.com', 'fb.com', 'www.fb.com']);

function parseUrlSafe(rawUrl) {
  if (typeof rawUrl !== 'string') return null;
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith('/')) {
    try {
      return new URL(trimmed, 'https://www.facebook.com');
    } catch {
      return null;
    }
  }
  const withProto = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
  try {
    return new URL(withProto);
  } catch {
    return null;
  }
}

/**
 * Canonicalizes a Facebook group URL to `https://www.facebook.com/groups/<slug>`.
 * @param {string} rawUrl
 * @returns {string | null}
 */
export function normalizeGroupUrl(rawUrl) {
  const url = parseUrlSafe(rawUrl);
  if (!url || !FB_HOSTS.has(url.hostname.toLowerCase())) return null;
  const match = url.pathname.match(/^\/groups\/([^/?#]+)/i);
  if (!match || !match[1]) return null;
  return `https://www.facebook.com/groups/${match[1]}`;
}

// Keep IDs as strings. A notification may carry the same ID in both the
// path and query, but must never select two different posts.
export function groupPostKey(rawUrl) {
  let url;
  try {
    url = new URL(rawUrl);
  } catch {
    return null;
  }
  if (!/^https?:$/.test(url.protocol) || url.username || url.password) return null;
  const path = url.pathname.match(/^\/groups\/([^/]+)(?:\/(?:posts|permalink)\/(\d+))?\/?$/i);
  if (!path) return null;
  const local = ['localhost', '127.0.0.1'].includes(url.hostname);
  if (!local && (!FB_HOSTS.has(url.hostname) || url.port)) return null;
  const ids = path[2] ? [path[2]] : [];
  for (const name of ['post_id', 'multi_permalinks', 'story_fbid']) {
    ids.push(...url.searchParams.getAll(name));
  }
  if (!ids.length || !/^\d+$/.test(ids[0]) || ids.some(id => id !== ids[0])) return null;
  const origin = local ? url.origin : 'https://www.facebook.com';
  return `${origin}/groups/${path[1]}/posts/${ids[0]}`;
}

/**
 * Parses newline/comma separated group URLs, canonicalizing and deduplicating them.
 * @param {string} rawText
 * @returns {string[]}
 */
export function parseBulkGroupUrls(rawText) {
  if (typeof rawText !== 'string') return [];
  const seen = new Set();
  const out = [];
  for (const line of rawText.split(/[\r\n,;]+/)) {
    const normalized = normalizeGroupUrl(line);
    if (normalized && !seen.has(normalized)) {
      seen.add(normalized);
      out.push(normalized);
    }
  }
  return out;
}

/**
 * Canonicalizes a Facebook profile URL while preserving `profile.php?id=...`.
 * @param {string} rawUrl
 * @returns {string | null}
 */
export function normalizeProfileUrl(rawUrl) {
  const url = parseUrlSafe(rawUrl);
  if (!url || !FB_HOSTS.has(url.hostname.toLowerCase())) return null;
  const cleanPath = url.pathname.replace(/\/+$/, '') || '/';
  if (cleanPath.toLowerCase() === '/profile.php') {
    const id = url.searchParams.get('id');
    return id ? `https://www.facebook.com/profile.php?id=${id}` : null;
  }
  const numericProfile = cleanPath.match(/^\/(?:(?:groups\/[^/]+\/)?user\/|people\/[^/]+\/)?(\d+)$/i);
  if (numericProfile) {
    return `https://www.facebook.com/profile.php?id=${numericProfile[1]}`;
  }
  if (cleanPath === '/') return null;
  return `https://www.facebook.com${cleanPath}`;
}

/**
 * Normalizes text for stable comparison (lowercase, collapsed whitespace).
 * @param {string} text
 * @returns {string}
 */
export function normalizeText(text) {
  return String(text || '')
    .trim()
    .replace(/\s+/g, ' ')
    .toLowerCase();
}

/**
 * Builds a deterministic deduplication key for a comment without a Facebook ID.
 * @param {string} postId
 * @param {string} authorKey
 * @param {string} text
 * @returns {string}
 */
export function buildCommentFingerprint(postId, authorKey, text) {
  const normalizedAuthor = normalizeProfileUrl(authorKey) || normalizeText(authorKey);
  const payload = `${postId}::${normalizedAuthor}::${normalizeText(text)}`;
  return crypto.createHash('sha256').update(payload).digest('hex').slice(0, 24);
}

/**
 * Returns local calendar date `YYYY-MM-DD`.
 * @param {Date} [date]
 * @returns {string}
 */
export function getLocalDateKey(date = new Date()) {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function toMinutes(hhmm) {
  const [h, m] = String(hhmm || '00:00').split(':').map(Number);
  return (Number.isFinite(h) ? h : 0) * 60 + (Number.isFinite(m) ? m : 0);
}

/**
 * Checks whether `date` falls within `[startHHMM, endHHMM]` local time.
 * @param {Date} date
 * @param {string} startHHMM
 * @param {string} endHHMM
 * @returns {boolean}
 */
export function isWithinActiveHours(date, startHHMM, endHHMM) {
  const nowMin = date.getHours() * 60 + date.getMinutes();
  const startMin = toMinutes(startHHMM);
  const endMin = toMinutes(endHHMM);
  if (startMin <= endMin) {
    return nowMin >= startMin && nowMin <= endMin;
  }
  return nowMin >= startMin || nowMin <= endMin;
}

function isValidHHMM(hh, mm) {
  return Number.isInteger(hh) && Number.isInteger(mm) && hh >= 0 && hh <= 23 && mm >= 0 && mm <= 59;
}

/**
 * Parses either a time range (`HH:MM-HH:MM`, also accepting `–`, `—`, `→`) or a legacy single time (`HH:MM`).
 * Returns `null` if invalid or if range end <= start.
 * @param {string} raw
 * @returns {{ start: string, end: string, startMin: number, endMin: number, isRange: boolean, canonical: string } | null}
 */
export function parseTimeRangeSlot(raw) {
  const text = String(raw || '').trim();
  if (!text) return null;

  const rangeMatch = text.match(/^(\d{2}):(\d{2})\s*(?:-|–|—|→|to)\s*(\d{2}):(\d{2})$/i);
  if (rangeMatch) {
    const sh = Number(rangeMatch[1]);
    const sm = Number(rangeMatch[2]);
    const eh = Number(rangeMatch[3]);
    const em = Number(rangeMatch[4]);
    if (!isValidHHMM(sh, sm) || !isValidHHMM(eh, em)) return null;
    const startMin = sh * 60 + sm;
    const endMin = eh * 60 + em;
    if (endMin <= startMin) return null;
    const start = `${rangeMatch[1]}:${rangeMatch[2]}`;
    const end = `${rangeMatch[3]}:${rangeMatch[4]}`;
    return { start, end, startMin, endMin, isRange: true, canonical: `${start}-${end}` };
  }

  const singleMatch = text.match(/^(\d{2}):(\d{2})$/);
  if (singleMatch) {
    const h = Number(singleMatch[1]);
    const m = Number(singleMatch[2]);
    if (!isValidHHMM(h, m)) return null;
    const min = h * 60 + m;
    const canonical = `${singleMatch[1]}:${singleMatch[2]}`;
    return { start: canonical, end: canonical, startMin: min, endMin: min, isRange: false, canonical };
  }

  return null;
}

/**
 * Normalizes, deduplicates, and sorts an array of time-range or legacy single-time slots.
 * @param {string[]} slots
 * @returns {string[]}
 */
export function normalizeTimeRangeSlots(slots) {
  if (!Array.isArray(slots)) return [];
  const byKey = new Map();
  for (const raw of slots) {
    const parsed = parseTimeRangeSlot(raw);
    if (parsed && !byKey.has(parsed.canonical)) {
      byKey.set(parsed.canonical, parsed);
    }
  }
  return [...byKey.values()]
    .sort((a, b) => a.startMin - b.startMin || a.endMin - b.endMin)
    .map((p) => p.canonical);
}
