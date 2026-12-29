import test from 'node:test';
import assert from 'node:assert/strict';
import {
  isOwnComment,
  shouldReplyToComment,
  selectDueGroupsForSlot,
  selectBumpCandidateForGroup,
  selectFallbackSweepPosts,
  hasQuota,
} from '../src/core/rules.js';

test('Numeric Facebook identity takes precedence over display names', () => {
  const owner = [{ fbProfileUrl: '/profile.php?id=1234', fbProfileName: 'Shop' }];
  assert.equal(isOwnComment({ authorUrl: '/groups/g/user/9876/', authorName: 'Shop' }, owner), false);
  assert.equal(isOwnComment({ authorUrl: '/people/New-name/1234/', authorName: 'New name' }, owner), true);
  assert.equal(isOwnComment({ authorUrl: '/1234' }, owner), true);
});

test('isOwnComment matches both accounts across URL query noise and fallback name', () => {
  const own = [
    { fbProfileUrl: 'https://www.facebook.com/shop.nick1', fbProfileName: 'Shop A' },
    { fbProfileUrl: 'https://www.facebook.com/profile.php?id=1000999', fbProfileName: 'Shop B' },
  ];
  assert.equal(
    isOwnComment({ authorUrl: 'https://m.facebook.com/shop.nick1/?comment_id=12', authorName: 'Other' }, own),
    true
  );
  assert.equal(
    isOwnComment({ authorUrl: 'https://www.facebook.com/profile.php?id=1000999&__tn__=R', authorName: 'X' }, own),
    true
  );
  assert.equal(isOwnComment({ authorUrl: '', authorName: '  shop b ' }, own), true);
  assert.equal(
    isOwnComment({ authorUrl: 'https://www.facebook.com/khach1', authorName: 'Khách Hàng' }, own),
    false
  );
});

test('shouldReplyToComment blocks own accounts, replied keys, and DOM-replied comments', () => {
  const own = [{ fbProfileUrl: 'https://www.facebook.com/me', fbProfileName: 'Me' }];
  const replied = new Set(['c-done']);
  assert.equal(
    shouldReplyToComment({ commentId: 'c1', authorUrl: 'https://www.facebook.com/me', text: 'up' }, 'p1', own, replied)
      .reply,
    false
  );
  assert.equal(
    shouldReplyToComment(
      { commentId: 'c-done', authorUrl: 'https://www.facebook.com/k1', text: 'ib' },
      'p1',
      own,
      replied
    ).reply,
    false
  );
  assert.equal(
    shouldReplyToComment(
      { commentId: 'c2', authorUrl: 'https://www.facebook.com/k1', text: 'ib', alreadyRepliedInDom: true },
      'p1',
      own,
      replied
    ).reply,
    false
  );
  assert.equal(
    shouldReplyToComment(
      { commentId: 'c3', authorUrl: 'https://www.facebook.com/k1', text: 'giá sao' },
      'p1',
      own,
      replied
    ).reply,
    true
  );
});

test('selectDueGroupsForSlot skips disabled, other accounts, and already-completed slot keys', () => {
  const groups = [
    { id: 'g1', accountId: 'a1', enabled: true },
    { id: 'g2', accountId: 'a1', enabled: true },
    { id: 'g3', accountId: 'a1', enabled: false },
    { id: 'g4', accountId: 'a2', enabled: true },
  ];
  const done = new Set(['g1:2026-12-16:08:30']);
  const due = selectDueGroupsForSlot(groups, 'a1', '2026-12-16', '08:30', done, () => 0.5);
  assert.deepEqual(
    due.map((g) => g.id),
    ['g2']
  );
});

test('selectBumpCandidateForGroup enforces 1/group/day, 24h window, 6h idle, maxBumpsPerPost=1, picks oldest idle', () => {
  const now = Date.parse('2026-12-16T18:00:00Z');
  const h = 3600_000;
  const settings = { bumpWindowHours: 24, bumpIdleHours: 6, maxBumpsPerPost: 1 };
  const posts = [
    { id: 'too-old', groupId: 'g1', status: 'TRACKED', bumpEnabled: true, createdAt: now - 25 * h, bumpCount: 0 },
    { id: 'too-fresh', groupId: 'g1', status: 'TRACKED', bumpEnabled: true, createdAt: now - 3 * h, bumpCount: 0 },
    {
      id: 'recent-comment',
      groupId: 'g1',
      status: 'TRACKED',
      bumpEnabled: true,
      createdAt: now - 15 * h,
      lastCustomerCommentAt: now - 2 * h,
      bumpCount: 0,
    },
    { id: 'already-bumped', groupId: 'g1', status: 'TRACKED', bumpEnabled: true, createdAt: now - 18 * h, bumpCount: 1 },
    { id: 'eligible-older', groupId: 'g1', status: 'TRACKED', bumpEnabled: true, createdAt: now - 16 * h, bumpCount: 0 },
    { id: 'eligible-newer', groupId: 'g1', status: 'TRACKED', bumpEnabled: true, createdAt: now - 10 * h, bumpCount: 0 },
  ];
  assert.equal(selectBumpCandidateForGroup(posts, 'g1', '2026-12-16', new Set(), now, settings)?.id, 'eligible-older');
  assert.equal(selectBumpCandidateForGroup(posts, 'g1', '2026-12-16', new Set(['g1:2026-12-16']), now, settings), null);
});

test('selectFallbackSweepPosts caps at 2 newest per group within 7 days and respects tiered intervals', () => {
  const now = Date.parse('2026-12-16T18:00:00Z');
  const h = 3600_000;
  const cfg = { trackWindowDays: 7, fallbackRecentIntervalMinutes: 60, fallbackOlderIntervalMinutes: 240 };
  const posts = [
    { id: 'p1', groupId: 'g1', status: 'TRACKED', createdAt: now - 2 * h, lastScannedAt: now - 2 * h },
    { id: 'p2', groupId: 'g1', status: 'TRACKED', createdAt: now - 50 * h, lastScannedAt: now - 5 * h },
    { id: 'p3', groupId: 'g1', status: 'TRACKED', createdAt: now - 60 * h, lastScannedAt: 0 },
    { id: 'p4', groupId: 'g2', status: 'TRACKED', createdAt: now - 8 * 24 * h, lastScannedAt: 0 },
  ];
  assert.deepEqual(
    selectFallbackSweepPosts(posts, now, cfg).map((p) => p.id),
    ['p1', 'p2']
  );
});

test('hasQuota checks separate quotas (30 posts, 50 replies, 15 bumps)', () => {
  const limits = { maxPostsPerDay: 30, maxRepliesPerDay: 50, maxBumpsPerDay: 15 };
  assert.equal(hasQuota({ posts: 30, replies: 0, bumps: 0 }, 'post', limits), false);
  assert.equal(hasQuota({ posts: 30, replies: 0, bumps: 15 }, 'reply', limits), true);
  assert.equal(hasQuota({ posts: 0, replies: 0, bumps: 15 }, 'bump', limits), false);
});
