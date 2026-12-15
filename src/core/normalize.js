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
  const groupUserMatch = cleanPath.match(/^\/groups\/[^/]+\/user\/(\d+)$/i);
  if (groupUserMatch) {
    return `https://www.facebook.com/profile.php?id=${groupUserMatch[1]}`;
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
