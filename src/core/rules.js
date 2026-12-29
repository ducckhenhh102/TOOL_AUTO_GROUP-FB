import { buildCommentFingerprint, getLocalDateKey, normalizeGroupUrl, normalizeProfileUrl, normalizeText } from './normalize.js';

const OTHER_POST_RE =
  /cũng đã bình luận|đã trả lời bình luận|đã nêu bật|đã nhắc đến bạn|thước phim|từ chối bài viết|also commented|replied to a comment|mentioned you|highlighted a comment/i;
const OWN_POST_PHRASE_RE = /bài viết của bạn|your post/i;
const POST_APPROVAL_TEXT_RE =
  /đã (?:phê )?duyệt bài viết|bài viết của bạn[\s\S]*đã được (?:phê )?duyệt|approved your post|your post[\s\S]*(?:was|has been) approved/i;
const NOT_POST_APPROVAL_RE =
  /yêu cầu tham gia|request to join|từ chối bài viết|declined your post|removed your post|đã gỡ bài viết/i;
const POST_APPROVAL_NOTIF_T_RE = /^(?:groups?_post_approved|group_post_approved|post_approved)$/i;

/**
 * Checks whether a Facebook notification represents a group admin/moderator
 * approving the user's pending post.
 * @param {string} href
 * @param {string} [text]
 * @returns {boolean}
 */
export function isPostApprovalNotification(href, text = '') {
  if (!href || typeof href !== 'string') return false;
  let url;
  try {
    url = new URL(href);
  } catch {
    return false;
  }
  if (!url.pathname.includes('/groups/')) return false;

  const trimmedText = String(text || '').trim();
  if (trimmedText && NOT_POST_APPROVAL_RE.test(trimmedText)) return false;

  const notifType = (url.searchParams.get('notif_t') || '').toLowerCase();
  if (notifType && POST_APPROVAL_NOTIF_T_RE.test(notifType)) return true;
  if (notifType && notifType !== 'group_post_approved' && notifType.includes('r2j')) return false;

  return Boolean(trimmedText && POST_APPROVAL_TEXT_RE.test(trimmedText));
}

/**
 * Normalizes a Facebook post URL extracted from an approval notification into
 * a clean permalink without noisy notification tracking parameters.
 * @param {string} rawHref
 * @returns {string}
 */
export function cleanApprovedPostUrl(rawHref) {
  if (!rawHref || typeof rawHref !== 'string') return '';
  let url;
  try {
    url = new URL(rawHref);
  } catch {
    return rawHref.trim();
  }
  const groupBase = normalizeGroupUrl(rawHref);
  const pathMatch = url.pathname.match(/\/(?:posts|permalink)\/(\d+)/i);
  const paramId =
    url.searchParams.get('multi_permalinks')?.split(',')[0]?.trim() ||
    url.searchParams.get('post_id') ||
    url.searchParams.get('story_fbid') ||
    '';
  const postId = pathMatch?.[1] || (/^\d+$/.test(paramId) ? paramId : '');
  if (groupBase && postId) {
    return `${groupBase}/posts/${postId}`;
  }
  for (const noisy of ['notif_id', 'notif_t', 'ref', '__tn__', '__cft__[0]']) {
    url.searchParams.delete(noisy);
  }
  return url.toString();
}

/**
 * Strictly checks whether a Facebook notification link/text represents a direct comment
 * on the user's OWN group post (rejecting follows, replies on other people's posts, mentions, etc.).
 * @param {string} href
 * @param {string} [text]
 * @returns {boolean}
 */
export function isOwnPostCommentNotification(href, text = '') {
  if (!href || typeof href !== 'string') return false;
  let url;
  try {
    url = new URL(href);
  } catch {
    return false;
  }

  if (!url.pathname.includes('/groups/')) return false;

  const notifType = (url.searchParams.get('notif_t') || '').toLowerCase();
  if (notifType) {
    if (notifType !== 'group_comment') return false;
  }

  const trimmedText = String(text || '').trim();
  if (trimmedText) {
    if (OTHER_POST_RE.test(trimmedText)) return false;
    // Reject "bình luận về bài viết của <Tên người khác>" or "bình luận về một bài viết" when not "của bạn"
    if (/(?:bình luận về bài viết của\s+|bình luận về một bài viết|đã bình luận trong\s+)/i.test(trimmedText) && !OWN_POST_PHRASE_RE.test(trimmedText)) {
      return false;
    }
    if (/(?:commented on\s+.+?'s post|commented on a post)/i.test(trimmedText) && !OWN_POST_PHRASE_RE.test(trimmedText)) {
      return false;
    }
  } else if (!notifType) {
    return false;
  }

  return Boolean(notifType === 'group_comment' || OWN_POST_PHRASE_RE.test(trimmedText));
}

/**
 * Checks whether a Facebook post's detected author matches the given account.
 * Returns 'match', 'mismatch', or 'unknown'.
 * @param {{ authorUrl?: string, authorName?: string }} postAuthor
 * @param {{ fbProfileUrl?: string, fbProfileName?: string }} account
 * @returns {'match' | 'mismatch' | 'unknown'}
 */
export function isPostAuthoredByAccount(postAuthor, account) {
  const postUrl = normalizeProfileUrl(postAuthor?.authorUrl || '');
  const postName = normalizeText(postAuthor?.authorName || '');
  const accUrl = normalizeProfileUrl(account?.fbProfileUrl || '');
  const accName = normalizeText(account?.fbProfileName || '');

  const hasPostIdentity = Boolean(postUrl || postName);
  const hasAccIdentity = Boolean(accUrl || accName);
  if (!hasPostIdentity || !hasAccIdentity) return 'unknown';

  if (postUrl && accUrl && postUrl.toLowerCase() === accUrl.toLowerCase()) {
    return 'match';
  }
  if (postName && accName && postName === accName) {
    return 'match';
  }
  // If both URLs are present and differ AND names don't match -> definitely another author
  return 'mismatch';
}

function profileName(name) {
  return normalizeText(String(name || '').normalize('NFC').replace(/[\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g, ''));
}

const numericProfile = /\/profile\.php\?id=\d+$/;

/**
 * Checks if a comment belongs to any of the user's configured Facebook accounts.
 * @param {{ authorUrl?: string, authorName?: string }} comment
 * @param {Array<{ fbProfileUrl?: string, fbProfileName?: string }>} ownAccounts
 * @returns {boolean}
 */
export function isOwnComment(comment, ownAccounts = [], postAuthor = comment?.postAuthor) {
  const commentUrl = normalizeProfileUrl(comment?.authorUrl || '');
  const commentName = profileName(comment?.authorName);
  if (commentUrl === 'https://www.facebook.com/me' || ['bạn', 'you'].includes(commentName)) return true;

  for (const acc of ownAccounts) {
    const accUrl = normalizeProfileUrl(acc?.fbProfileUrl || '');
    if (commentUrl && accUrl && commentUrl.toLowerCase() === accUrl.toLowerCase()) {
      return true;
    }
    // A vanity URL and a numeric group link can point to the same person.
    // Two distinct numeric IDs, however, identify different people even with the same name.
    if (numericProfile.test(commentUrl) && numericProfile.test(accUrl)) continue;
    const accName = profileName(acc?.fbProfileName);
    if (accName && numericProfile.test(commentUrl) && accName === profileName(postAuthor?.authorName)) {
      const headerUrl = normalizeProfileUrl(postAuthor.authorUrl);
      if (numericProfile.test(headerUrl)) {
        if (commentUrl === headerUrl) return true;
        continue;
      }
    }
    if (commentName && commentName === accName) return true;
  }
  return false;
}

/**
 * Decides whether a comment should receive an automated reply.
 * @param {{ commentId?: string, authorUrl?: string, authorName?: string, text: string, alreadyRepliedInDom?: boolean }} comment
 * @param {string} postId
 * @param {Array<{ fbProfileUrl?: string, fbProfileName?: string }>} ownAccounts
 * @param {Set<string>} repliedKeys
 * @returns {{ reply: boolean, key: string, reason: string }}
 */
export function shouldReplyToComment(comment, postId, ownAccounts = [], repliedKeys) {
  const key = comment?.commentId
    ? String(comment.commentId)
    : buildCommentFingerprint(postId, comment?.authorUrl || comment?.authorName || '', comment?.text || '');

  if (isOwnComment(comment, ownAccounts)) {
    return { reply: false, key, reason: 'own_account' };
  }
  if (!profileName(comment?.authorName)) {
    const url = normalizeProfileUrl(comment?.authorUrl);
    if (!url || ownAccounts.some(acc => numericProfile.test(url) !== numericProfile.test(normalizeProfileUrl(acc.fbProfileUrl)))) {
      return { reply: false, key, reason: 'unknown_author' };
    }
  }
  if (comment?.alreadyRepliedInDom || comment?.replyAuthors?.some(author => isOwnComment(author, ownAccounts, comment.postAuthor))) {
    return { reply: false, key, reason: 'replied_in_dom' };
  }
  if (repliedKeys && repliedKeys.has(key)) {
    return { reply: false, key, reason: 'already_replied' };
  }
  if (!normalizeText(comment?.text || '')) {
    return { reply: false, key, reason: 'empty_comment' };
  }
  return { reply: true, key, reason: 'eligible' };
}

/**
 * Selects enabled groups assigned to `accountId` not yet completed for `(dateKey, slot)`, shuffled.
 * @param {Array<object>} groups
 * @param {string} accountId
 * @param {string} dateKey
 * @param {string} slot
 * @param {Set<string>} completedKeys
 * @param {() => number} [rng]
 * @returns {Array<object>}
 */
export function selectDueGroupsForSlot(groups, accountId, dateKey, slot, completedKeys, rng = Math.random) {
  const due = (groups || []).filter((g) => {
    if (!g || g.enabled === false) return false;
    if (g.accountId !== accountId) return false;
    const key = `${g.id}:${dateKey}:${slot}`;
    return !(completedKeys && completedKeys.has(key));
  });

  const copy = [...due];
  for (let i = copy.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
}

/**
 * Selects at most 1 eligible post to bump for a group on `dateKey` (within 24h, idle >= 6h).
 * @param {Array<object>} posts
 * @param {string} groupId
 * @param {string} dateKey
 * @param {Set<string>} bumpedGroupDateKeys
 * @param {number} nowMs
 * @param {{ bumpWindowHours: number, bumpIdleHours: number, maxBumpsPerPost: number }} settings
 * @returns {object | null}
 */
export function selectBumpCandidateForGroup(posts, groupId, dateKey, bumpedGroupDateKeys, nowMs, settings) {
  if (bumpedGroupDateKeys && bumpedGroupDateKeys.has(`${groupId}:${dateKey}`)) {
    return null;
  }
  const windowMs = (settings?.bumpWindowHours ?? 24) * 3600_000;
  const idleMs = (settings?.bumpIdleHours ?? 6) * 3600_000;
  const maxBumps = settings?.maxBumpsPerPost ?? 1;

  const candidates = (posts || [])
    .filter((p) => {
      if (!p || p.groupId !== groupId) return false;
      if (p.status !== 'TRACKED' || p.bumpEnabled === false) return false;
      if ((p.bumpCount || 0) >= maxBumps) return false;
      const ageMs = nowMs - (p.createdAt || 0);
      if (ageMs < 0 || ageMs > windowMs) return false;
      const lastActivity = Math.max(p.createdAt || 0, p.lastBumpedAt || 0, p.lastCustomerCommentAt || 0);
      return nowMs - lastActivity >= idleMs;
    })
    .sort((a, b) => {
      const actA = Math.max(a.createdAt || 0, a.lastBumpedAt || 0, a.lastCustomerCommentAt || 0);
      const actB = Math.max(b.createdAt || 0, b.lastBumpedAt || 0, b.lastCustomerCommentAt || 0);
      return actA - actB;
    });

  return candidates[0] || null;
}

/**
 * Selects up to 2 newest tracked posts per group within `trackWindowDays` due for tiered fallback scan.
 * @param {Array<object>} posts
 * @param {number} nowMs
 * @param {{ trackWindowDays: number, fallbackRecentIntervalMinutes: number, fallbackOlderIntervalMinutes: number }} settings
 * @returns {Array<object>}
 */
export function selectFallbackSweepPosts(posts, nowMs, settings) {
  const trackWindowMs = (settings?.trackWindowDays ?? 7) * 24 * 3600_000;
  const recentCutoffMs = 48 * 3600_000;
  const recentIntervalMs = (settings?.fallbackRecentIntervalMinutes ?? 60) * 60_000;
  const olderIntervalMs = (settings?.fallbackOlderIntervalMinutes ?? 240) * 60_000;

  const byGroup = new Map();
  for (const post of posts || []) {
    if (!post || post.status !== 'TRACKED') continue;
    if (nowMs - (post.createdAt || 0) > trackWindowMs) continue;
    const list = byGroup.get(post.groupId) || [];
    list.push(post);
    byGroup.set(post.groupId, list);
  }

  const due = [];
  for (const list of byGroup.values()) {
    list.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
    for (const post of list.slice(0, 2)) {
      const ageMs = nowMs - (post.createdAt || 0);
      const requiredInterval = ageMs <= recentCutoffMs ? recentIntervalMs : olderIntervalMs;
      if (nowMs - (post.lastScannedAt || 0) >= requiredInterval) {
        due.push(post);
      }
    }
  }
  return due;
}

/**
 * Selects tracked posts authored by SIBLING accounts eligible for cross-commenting
 * by `commenterAccountId` on `dateKey`.
 * Prioritizes posts in groups where `commenterAccountId` is also a member, then quietest posts first.
 * @param {Array<object>} posts
 * @param {string} commenterAccountId
 * @param {Set<string>} commenterGroupUrls
 * @param {string} dateKey
 * @param {Set<string>} crossCommentKeys
 * @param {number} nowMs
 * @param {object} settings
 * @returns {Array<object>}
 */
export function selectCrossCommentCandidatesForAccount(
  posts,
  commenterAccountId,
  commenterGroupUrls,
  dateKey,
  crossCommentKeys,
  nowMs,
  settings,
  { targetDate = '' } = {}
) {
  const windowMs = (settings?.crossCommentWindowHours ?? 120) * 3600_000;
  const delayMs = Math.max(0, settings?.crossCommentDelayMinutes ?? 10) * 60_000;
  const maxPerPost = settings?.crossCommentMaxPerPost ?? 2;

  const eligible = (posts || []).filter((p) => {
    if (!p || !p.postUrl) return false;
    if (p.accountId === commenterAccountId) return false;
    if (p.status !== 'TRACKED' || p.bumpEnabled === false) return false;
    if ((p.crossCommentCount || 0) >= maxPerPost) return false;
    if (crossCommentKeys?.has(`${p.id}:${commenterAccountId}:${dateKey}`)) return false;
    if (crossCommentKeys?.has(`post:${p.id}:${dateKey}`)) return false;

    const normGrp = normalizeGroupUrl(p.groupUrl || p.postUrl);
    const isMemberOfGroup = Boolean(normGrp && commenterGroupUrls?.has(normGrp));
    if (!isMemberOfGroup) {
      if (normGrp && crossCommentKeys?.has(`private:${commenterAccountId}:${normGrp}`)) return false;
      if (crossCommentKeys?.has(`skip:${p.id}:${commenterAccountId}`)) return false;
    }

    if (targetDate) {
      const postDate = p.createdAt ? getLocalDateKey(new Date(p.createdAt)) : '';
      return postDate === targetDate;
    }

    const ageMs = nowMs - (p.createdAt || 0);
    if (ageMs < delayMs || ageMs > windowMs) return false;
    return true;
  });

  const isSharedGroup = (p) => {
    if (!commenterGroupUrls || commenterGroupUrls.size === 0) return false;
    const norm = normalizeGroupUrl(p.groupUrl || p.postUrl);
    return Boolean(norm && commenterGroupUrls.has(norm));
  };

  return eligible.sort((a, b) => {
    const sharedDiff = Number(isSharedGroup(b)) - Number(isSharedGroup(a));
    if (sharedDiff !== 0) return sharedDiff;
    const actA = Math.max(a.createdAt || 0, a.lastCrossCommentedAt || 0, a.lastBumpedAt || 0);
    const actB = Math.max(b.createdAt || 0, b.lastCrossCommentedAt || 0, b.lastBumpedAt || 0);
    return actA - actB;
  });
}

/**
 * Checks whether an account still has daily quota for `kind`.
 * @param {{ posts: number, replies: number, bumps: number, crossComments?: number }} dailyStats
 * @param {'post' | 'reply' | 'bump' | 'crossComment'} kind
 * @param {{ maxPostsPerDay: number, maxRepliesPerDay: number, maxBumpsPerDay: number, crossCommentMaxPerDay?: number }} limits
 * @returns {boolean}
 */
export function hasQuota(dailyStats, kind, limits) {
  const stats = dailyStats || { posts: 0, replies: 0, bumps: 0, crossComments: 0 };
  if (kind === 'post') return (stats.posts || 0) < (limits?.maxPostsPerDay ?? 30);
  if (kind === 'reply') return (stats.replies || 0) < (limits?.maxRepliesPerDay ?? 50);
  if (kind === 'bump') return (stats.bumps || 0) < (limits?.maxBumpsPerDay ?? 15);
  if (kind === 'crossComment') return (stats.crossComments || 0) < (limits?.crossCommentMaxPerDay ?? 25);
  return false;
}
