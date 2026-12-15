import test from 'node:test';
import assert from 'node:assert/strict';
import {
  normalizeGroupUrl,
  parseBulkGroupUrls,
  normalizeProfileUrl,
  buildCommentFingerprint,
  isWithinActiveHours,
} from '../src/core/normalize.js';

test('normalizeGroupUrl canonicalizes mobile, query params, and trailing slashes', () => {
  assert.equal(
    normalizeGroupUrl('https://m.facebook.com/groups/chotot123/?ref=share'),
    'https://www.facebook.com/groups/chotot123'
  );
  assert.equal(
    normalizeGroupUrl('facebook.com/groups/987654321/posts/111'),
    'https://www.facebook.com/groups/987654321'
  );
  assert.equal(normalizeGroupUrl('https://google.com/groups/abc'), null);
});

test('parseBulkGroupUrls splits lines, ignores blanks/invalid, and deduplicates', () => {
  const input =
    '\nhttps://fb.com/groups/a/\nhttps://www.facebook.com/groups/a?ref=1\ninvalid\nhttps://m.facebook.com/groups/b\n';
  assert.deepEqual(parseBulkGroupUrls(input), [
    'https://www.facebook.com/groups/a',
    'https://www.facebook.com/groups/b',
  ]);
});

test('normalizeProfileUrl strips tracking query params while preserving profile.php?id', () => {
  assert.equal(
    normalizeProfileUrl('https://www.facebook.com/profile.php?id=1000123&comment_id=99'),
    'https://www.facebook.com/profile.php?id=1000123'
  );
  assert.equal(
    normalizeProfileUrl('https://m.facebook.com/nguyenvana/?__tn__=R'),
    'https://www.facebook.com/nguyenvana'
  );
});

test('buildCommentFingerprint is stable across whitespace and case differences', () => {
  assert.equal(
    buildCommentFingerprint('p1', 'https://www.facebook.com/u1', '  Giá   Sao Ạ? '),
    buildCommentFingerprint('p1', 'https://www.facebook.com/u1', 'giá sao ạ?')
  );
});

test('isWithinActiveHours enforces 07:00-22:00 window', () => {
  assert.equal(isWithinActiveHours(new Date('2026-12-16T07:00:00'), '07:00', '22:00'), true);
  assert.equal(isWithinActiveHours(new Date('2026-12-16T06:59:00'), '07:00', '22:00'), false);
  assert.equal(isWithinActiveHours(new Date('2026-12-16T22:01:00'), '07:00', '22:00'), false);
});
