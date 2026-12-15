# Facebook Group Automation Tool Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build a self-hosted Windows automation tool with a Vietnamese local web dashboard that manages 2 Facebook accounts across 10–15 groups to post text-only discussions 2–3 times/day per group, auto-reply to customer comments with phone contact templates, and auto-bump 1 old post per group per day within the last 24 hours.

**Architecture:** A single Node.js 22 LTS (portable Windows binary) service runs locally on `http://127.0.0.1:3456`, persists state atomically to `data/db.json`, and controls the machine's installed Google Chrome via `playwright-core` using isolated persistent user-data profiles (`data/profiles/<accountId>`). A per-account serialized priority queue (`reply > post > bump`) and active-hours scheduler orchestrate three workflows while isolating all Facebook DOM selectors in one adapter module and halting cleanly on checkpoints or manual login.

**Tech Stack:** Portable Node.js 22 LTS (ESM, built-in `node:http` & `node:test`), `playwright-core` (`channel: 'chrome'`), atomic JSON file storage, vanilla HTML/CSS/JS Vietnamese SPA with Server-Sent Events (SSE), Windows PowerShell / `.bat` launchers.

**Spec:** `docs/superpowers/specs/2026-12-16-facebook-group-automation-design.md`

## Global Constraints

- Platform: Windows with PowerShell 5.1; machine has Google Chrome (`C:\Program Files\Google\Chrome\Application\chrome.exe`) and Git, with no pre-installed Node.js, Python, or C++ build tools.
- Zero native C++ npm addons (no `better-sqlite3` compilation); install only pure-JS/prebuilt `playwright-core` and bootstrap portable Node.js 22 LTS into `runtime/node/`.
- Launch the user's installed Google Chrome (`channel: 'chrome'`), never download bundled Chromium.
- Posts are text-only Discussion posts ("Thảo luận"); switch to "Bắt đầu thảo luận" / "Start a discussion" on Buy & Sell groups and log + skip groups that forbid text discussions.
- Global shared pools for `post`, `reply`, and `bump` templates (shared across both accounts and all groups) with `{a|b}` spintax and non-repeating random selection.
- Default schedule & limits (all configurable in Settings): active hours `07:00–22:00`; daily post slots `["08:30", "14:00", "19:30"]` (±10m jitter); post delay `90–240s`; comment/reply delay `15–45s`; notification scan every `15m` (`5–60m`); tiered fallback sweep max `2` newest posts/group (`<48h` every `60m`, `2–7d` every `240m`); post tracking window `7` days; pending approval expiry `7` days.
- Default bump rule: max `1` bump/group/day, only posts created within `24` hours (`bumpWindowHours: 24`), idle at least `6` hours since `max(createdAt, lastBumpedAt, lastCustomerCommentAt)`, max `1` bump/post (`maxBumpsPerPost: 1`).
- Separate daily quotas per account: max `30` posts/day, max `50` replies/day (highest priority), max `15` bumps/day.
- Never solve or bypass CAPTCHA/2FA/checkpoints: detect `/checkpoint`, `/login`, or CAPTCHA prompts, immediately pause only the affected account (`NEEDS_ATTENTION`), log in Vietnamese, and wait for manual resolution.
- All UI copy and activity logs are in clear Vietnamese; web server binds strictly to `127.0.0.1:3456`.

## Review Focus

- **Manual login vs. automation profile lock:** Opening headed Chrome for manual login while a queued job runs for the same account must pause/defer automation for that account without crashing Chrome on profile lock (pinned in Task 5).
- **Messy bulk-pasted group URLs:** Pasting `m.facebook.com`, trailing slashes, `?ref=share`, blank lines, or duplicates must canonicalize to `https://www.facebook.com/groups/<slug>` and deduplicate cleanly per account (pinned in Task 2 & Task 7).
- **Cross-account reply loops & self-bump echo:** Comments authored by Account 1 or Account 2 (matched via normalized profile URL/ID or fallback display name) must never trigger auto-replies even across different URL query parameters (pinned in Task 2 & Task 6).
- **Mid-day Windows restart without double-posting:** Restarting after posting to 4 of 7 groups in slot `08:30` must post only to the remaining 3 groups for `08:30`, never duplicate the 4 done groups or trigger `14:00` early (pinned in Task 6).
- **Corrupted write recovery & isolated checkpoint halt:** Interrupted `db.json` write recovers cleanly from `.bak`, and a checkpoint midway through Account 1's batch halts Account 1 (`NEEDS_ATTENTION`) while Account 2 continues uninterrupted (pinned in Task 3 & Task 6).

---

## File Structure

- `scripts/bootstrap-node.ps1`, `setup.bat`, `start.bat`, `package.json`, `.gitignore`: Windows portable Node 22 bootstrapper, dependency setup, and one-click launcher.
- `src/core/spintax.js`: `{a|b}` spintax expansion and non-repeating template selection.
- `src/core/normalize.js`: Group/profile URL canonicalization, comment deduplication fingerprint, Vietnamese/English text normalization, local date/time helpers.
- `src/core/rules.js`: Pure business rules for slot eligibility, comment reply filtering, per-group bump candidate selection, tiered sweep eligibility, and daily quota checks.
- `src/storage/store.js`: Atomic JSON database (`data/db.json` + `.bak`), typed collection helpers, default settings, daily stats counters, and event emitter for live UI updates.
- `src/browser/selectors.js`: Isolated Vietnamese & English semantic Facebook selectors.
- `src/browser/browser-manager.js`: Playwright persistent Chrome context lifecycle, per-account manual-login lock, checkpoint/login URL & DOM detector.
- `src/browser/facebook-adapter.js`: Facebook automation actions (session check, profile identity detection, group discussion posting + permalink/pending capture, notifications scan, comment listing & reply, post bump).
- `src/engine/account-queue.js`: Per-account serialized priority queue (`reply > post > bump`), pause/resume, manual-login lock deferrals, checkpoint halt.
- `src/engine/workflows.js`: Orchestration of Flow 1 (posting), Flow 2 (2-tier notifications + fallback reply scan + approval promotion), and Flow 3 (1/group/day bump).
- `src/engine/scheduler.js`: Active-hours timer loop for multi-slot daily posting, 15m notification scan, tiered fallback sweep, and 60m bump scan.
- `src/server/http-server.js` & `src/index.js`: Local REST API (`127.0.0.1:3456`), SSE live event stream, static asset serving, and application wiring.
- `src/server/public/index.html`, `styles.css`, `app.js`: 6-tab Vietnamese management dashboard.

---

### Task 1: Project Scaffolding & Portable Node.js Bootstrap

**Files:**
- Create: `.gitignore`
- Create: `package.json`
- Create: `scripts/bootstrap-node.ps1`
- Create: `setup.bat`
- Create: `start.bat`

**Interfaces:**
- Produces: Working portable Node.js 22 LTS at `runtime/node/node.exe`, installed `playwright-core` in `node_modules/`, and runnable `npm test` (`node --test tests/*.test.js`).

- [ ] **Step 1: Initialize git repo and create `.gitignore` & `package.json`**

Create `.gitignore` excluding `node_modules/`, `runtime/`, `data/`, and `*.log`.
Create `package.json` with `"name": "fb-group-auto-tool"`, `"version": "1.0.0"`, `"type": "module"`, `"scripts": { "start": "node src/index.js", "test": "node --test tests/*.test.js" }`, and `"dependencies": { "playwright-core": "^1.50.0" }`.

- [ ] **Step 2: Create `scripts/bootstrap-node.ps1`, `setup.bat`, and `start.bat`**

`scripts/bootstrap-node.ps1`: Checks if `runtime\node\node.exe` exists; if not, queries `https://nodejs.org/dist/index.json` (fallback pinned `v22.14.0`) for latest Node 22 LTS `win-x64.zip`, downloads to `runtime\node.zip`, extracts into `runtime\node\`, removes zip, and verifies `runtime\node\node.exe -v`.
`setup.bat`: Runs `bootstrap-node.ps1`, prepends `runtime\node` to `PATH`, runs `npm install --no-audit --no-fund`, and prints clear Vietnamese completion/error instructions.
`start.bat`: Ensures `runtime\node\node.exe` and `node_modules` exist (invoking `setup.bat` if missing), opens `http://127.0.0.1:3456` after short delay, and launches `runtime\node\node.exe src\index.js`.

- [ ] **Step 3: Run `setup.bat` and verify Node 22 & `playwright-core`**

Run: `.\setup.bat; .\runtime\node\node.exe -v; .\runtime\node\node.exe -e "import('playwright-core').then(m => console.log('playwright-core ok:', typeof m.chromium.launchPersistentContext))"`
Expected: `v22.x.x` and `playwright-core ok: function`.

- [ ] **Step 4: Commit**

```powershell
git init
git add .gitignore package.json scripts/bootstrap-node.ps1 setup.bat start.bat docs/superpowers/specs/2026-12-16-facebook-group-automation-design.md docs/superpowers/plans/2026-12-16-facebook-group-automation.md
git commit -m "chore: scaffold project with portable Node 22 and playwright-core"
```

---

### Task 2: Pure Core Logic — Spintax, Normalization & Business Rules

**Files:**
- Create: `src/core/spintax.js`
- Create: `src/core/normalize.js`
- Create: `src/core/rules.js`
- Test: `tests/spintax.test.js`
- Test: `tests/normalize.test.js`
- Test: `tests/rules.test.js`

**Interfaces:**
- Produces in `src/core/spintax.js`:
  - `renderSpintax(template: string, rng?: () => number): string`
  - `pickTemplate(templates: Array<{ id: string, text: string, enabled?: boolean }>, lastUsedId?: string | null, rng?: () => number): { id: string, renderedText: string } | null`
- Produces in `src/core/normalize.js`:
  - `normalizeGroupUrl(rawUrl: string): string | null`
  - `parseBulkGroupUrls(rawText: string): string[]`
  - `normalizeProfileUrl(rawUrl: string): string | null`
  - `normalizeText(text: string): string`
  - `buildCommentFingerprint(postId: string, authorKey: string, text: string): string`
  - `getLocalDateKey(date?: Date): string` (`YYYY-MM-DD`)
  - `isWithinActiveHours(date: Date, startHHMM: string, endHHMM: string): boolean`
- Produces in `src/core/rules.js`:
  - `isOwnComment(comment: { authorUrl?: string, authorName?: string }, ownAccounts: Array<{ fbProfileUrl?: string, fbProfileName?: string }>): boolean`
  - `shouldReplyToComment(comment: { commentId?: string, authorUrl?: string, authorName?: string, text: string, alreadyRepliedInDom?: boolean }, postId: string, ownAccounts: Array<object>, repliedKeys: Set<string>): { reply: boolean, key: string, reason: string }`
  - `selectDueGroupsForSlot(groups: Array<object>, accountId: string, dateKey: string, slot: string, completedKeys: Set<string>, rng?: () => number): Array<object>`
  - `selectBumpCandidateForGroup(posts: Array<object>, groupId: string, dateKey: string, bumpedGroupDateKeys: Set<string>, nowMs: number, settings: { bumpWindowHours: number, bumpIdleHours: number, maxBumpsPerPost: number }): object | null`
  - `selectFallbackSweepPosts(posts: Array<object>, nowMs: number, settings: { trackWindowDays: number, fallbackRecentIntervalMinutes: number, fallbackOlderIntervalMinutes: number }): Array<object>`
  - `hasQuota(dailyStats: { posts: number, replies: number, bumps: number }, kind: 'post' | 'reply' | 'bump', limits: { maxPostsPerDay: number, maxRepliesPerDay: number, maxBumpsPerDay: number }): boolean`

- [ ] **Step 1: Write failing tests for spintax, normalize, and rules**

Create `tests/spintax.test.js`:
```js
import test from 'node:test';
import assert from 'node:assert/strict';
import { renderSpintax, pickTemplate } from '../src/core/spintax.js';

test('renderSpintax expands nested and sequential choices deterministically', () => {
  assert.equal(renderSpintax('{Chào|Xin chào} {bạn|{anh|chị}}', () => 0.99), 'Xin chào chị');
  assert.equal(renderSpintax('Không có spintax'), 'Không có spintax');
});

test('pickTemplate avoids repeating lastUsedId when multiple enabled templates exist', () => {
  const list = [
    { id: 't1', text: 'A', enabled: true },
    { id: 't2', text: 'B', enabled: true },
    { id: 't3', text: 'C', enabled: false },
  ];
  const picked = pickTemplate(list, 't1', () => 0);
  assert.deepEqual(picked, { id: 't2', renderedText: 'B' });
  assert.equal(pickTemplate([{ id: 't1', text: 'A', enabled: true }], 't1').id, 't1');
  assert.equal(pickTemplate([{ id: 't1', text: 'A', enabled: false }], null), null);
});
```

Create `tests/normalize.test.js` (pins Review Focus #2 — messy bulk group URLs):
```js
import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeGroupUrl, parseBulkGroupUrls, normalizeProfileUrl, buildCommentFingerprint, isWithinActiveHours } from '../src/core/normalize.js';

test('normalizeGroupUrl canonicalizes mobile, query params, and trailing slashes', () => {
  assert.equal(normalizeGroupUrl('https://m.facebook.com/groups/chotot123/?ref=share'), 'https://www.facebook.com/groups/chotot123');
  assert.equal(normalizeGroupUrl('facebook.com/groups/987654321/posts/111'), 'https://www.facebook.com/groups/987654321');
  assert.equal(normalizeGroupUrl('https://google.com/groups/abc'), null);
});

test('parseBulkGroupUrls splits lines, ignores blanks/invalid, and deduplicates', () => {
  const input = '\nhttps://fb.com/groups/a/\nhttps://www.facebook.com/groups/a?ref=1\ninvalid\nhttps://m.facebook.com/groups/b\n';
  assert.deepEqual(parseBulkGroupUrls(input), [
    'https://www.facebook.com/groups/a',
    'https://www.facebook.com/groups/b',
  ]);
});

test('normalizeProfileUrl strips tracking query params while preserving profile.php?id', () => {
  assert.equal(normalizeProfileUrl('https://www.facebook.com/profile.php?id=1000123&comment_id=99'), 'https://www.facebook.com/profile.php?id=1000123');
  assert.equal(normalizeProfileUrl('https://m.facebook.com/nguyenvana/?__tn__=R'), 'https://www.facebook.com/nguyenvana');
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
```

Create `tests/rules.test.js` (pins Review Focus #3 — cross-account reply loop & self-bump echo, plus exact spec limits):
```js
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

test('isOwnComment matches both accounts across URL query noise and fallback name', () => {
  const own = [
    { fbProfileUrl: 'https://www.facebook.com/shop.nick1', fbProfileName: 'Shop A' },
    { fbProfileUrl: 'https://www.facebook.com/profile.php?id=1000999', fbProfileName: 'Shop B' },
  ];
  assert.equal(isOwnComment({ authorUrl: 'https://m.facebook.com/shop.nick1/?comment_id=12', authorName: 'Other' }, own), true);
  assert.equal(isOwnComment({ authorUrl: 'https://www.facebook.com/profile.php?id=1000999&__tn__=R', authorName: 'X' }, own), true);
  assert.equal(isOwnComment({ authorUrl: '', authorName: '  shop b ' }, own), true);
  assert.equal(isOwnComment({ authorUrl: 'https://www.facebook.com/khach1', authorName: 'Khách Hàng' }, own), false);
});

test('shouldReplyToComment blocks own accounts, replied keys, and DOM-replied comments', () => {
  const own = [{ fbProfileUrl: 'https://www.facebook.com/me', fbProfileName: 'Me' }];
  const replied = new Set(['c-done']);
  assert.equal(shouldReplyToComment({ commentId: 'c1', authorUrl: 'https://www.facebook.com/me', text: 'up' }, 'p1', own, replied).reply, false);
  assert.equal(shouldReplyToComment({ commentId: 'c-done', authorUrl: 'https://www.facebook.com/k1', text: 'ib' }, 'p1', own, replied).reply, false);
  assert.equal(shouldReplyToComment({ commentId: 'c2', authorUrl: 'https://www.facebook.com/k1', text: 'ib', alreadyRepliedInDom: true }, 'p1', own, replied).reply, false);
  assert.equal(shouldReplyToComment({ commentId: 'c3', authorUrl: 'https://www.facebook.com/k1', text: 'giá sao' }, 'p1', own, replied).reply, true);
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
  assert.deepEqual(due.map((g) => g.id), ['g2']);
});

test('selectBumpCandidateForGroup enforces 1/group/day, 24h window, 6h idle, maxBumpsPerPost=1, picks oldest idle', () => {
  const now = Date.parse('2026-12-16T18:00:00Z');
  const h = 3600_000;
  const settings = { bumpWindowHours: 24, bumpIdleHours: 6, maxBumpsPerPost: 1 };
  const posts = [
    { id: 'too-old', groupId: 'g1', status: 'TRACKED', bumpEnabled: true, createdAt: now - 25 * h, bumpCount: 0 },
    { id: 'too-fresh', groupId: 'g1', status: 'TRACKED', bumpEnabled: true, createdAt: now - 3 * h, bumpCount: 0 },
    { id: 'recent-comment', groupId: 'g1', status: 'TRACKED', bumpEnabled: true, createdAt: now - 15 * h, lastCustomerCommentAt: now - 2 * h, bumpCount: 0 },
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
    { id: 'p3', groupId: 'g1', status: 'TRACKED', createdAt: now - 60 * h, lastScannedAt: 0 }, // 3rd newest -> excluded
    { id: 'p4', groupId: 'g2', status: 'TRACKED', createdAt: now - 8 * 24 * h, lastScannedAt: 0 }, // >7 days -> excluded
  ];
  assert.deepEqual(selectFallbackSweepPosts(posts, now, cfg).map((p) => p.id), ['p1', 'p2']);
});

test('hasQuota checks separate quotas (30 posts, 50 replies, 15 bumps)', () => {
  const limits = { maxPostsPerDay: 30, maxRepliesPerDay: 50, maxBumpsPerDay: 15 };
  assert.equal(hasQuota({ posts: 30, replies: 0, bumps: 0 }, 'post', limits), false);
  assert.equal(hasQuota({ posts: 30, replies: 0, bumps: 15 }, 'reply', limits), true);
  assert.equal(hasQuota({ posts: 0, replies: 0, bumps: 15 }, 'bump', limits), false);
});
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `.\runtime\node\node.exe --test tests/spintax.test.js tests/normalize.test.js tests/rules.test.js`
Expected: FAIL with module not found errors.

- [ ] **Step 3: Implement `src/core/spintax.js`, `src/core/normalize.js`, and `src/core/rules.js`**

- `src/core/spintax.js`: Repeatedly replace innermost `{[^{}]+}` blocks splitting on `|` using `rng`; `pickTemplate` filters enabled templates, excludes `lastUsedId` when `candidates.length > 1`, picks by `Math.floor(rng() * pool.length)`, and renders spintax.
- `src/core/normalize.js`: Parse Facebook group URLs (`facebook.com`, `m.facebook.com`, `web.facebook.com`, `fb.com`) extracting `/groups/<slug>` into `https://www.facebook.com/groups/<slug>`; normalize profile URLs preserving `?id=` on `profile.php` and stripping other query params; build SHA-256 fingerprint via `node:crypto`.
- `src/core/rules.js`: Implement all six pure exported functions matching exact signatures and spec constraints (1 bump/group/day, 24h window, 6h idle against `max(createdAt, lastBumpedAt, lastCustomerCommentAt)`, max 2 newest posts/group fallback sweep within 7 days, separate daily quotas).

- [ ] **Step 4: Run tests to verify they pass**

Run: `.\runtime\node\node.exe --test tests/spintax.test.js tests/normalize.test.js tests/rules.test.js`
Expected: All tests PASS.

- [ ] **Step 5: Commit**

```powershell
git add src/core tests/spintax.test.js tests/normalize.test.js tests/rules.test.js
git commit -m "feat: add core spintax, normalization, and automation business rules"
```

---

### Task 3: Atomic Local JSON Data Store

**Files:**
- Create: `src/storage/store.js`
- Test: `tests/store.test.js`

**Interfaces:**
- Consumes: `getLocalDateKey` from `src/core/normalize.js`.
- Produces in `src/storage/store.js`:
  - `DEFAULT_SETTINGS`: object containing all spec defaults (`activeHoursStart: '07:00'`, `activeHoursEnd: '22:00'`, `dailyPostSlots: ['08:30', '14:00', '19:30']`, `slotJitterMinutes: 10`, `postDelayMinSec: 90`, `postDelayMaxSec: 240`, `commentDelayMinSec: 15`, `commentDelayMaxSec: 45`, `notificationScanIntervalMinutes: 15`, `fallbackRecentIntervalMinutes: 60`, `fallbackOlderIntervalMinutes: 240`, `trackWindowDays: 7`, `pendingExpireDays: 7`, `bumpWindowHours: 24`, `bumpIdleHours: 6`, `maxBumpsPerPost: 1`, `maxBumpsPerGroupPerDay: 1`, `maxPostsPerDay: 30`, `maxRepliesPerDay: 50`, `maxBumpsPerDay: 15`, `headless: false`, `masterPaused: false`).
  - `class Store extends EventEmitter`:
    - `constructor(dataDir: string)`
    - `init(): Promise<void>` (creates `dataDir` & `profilesDir`, loads `db.json` with `.bak` fallback if corrupted, merges default settings)
    - `getSnapshot(): object`
    - `getSettings(): object` / `updateSettings(patch: object): object`
    - `listAccounts()` / `getAccount(id)` / `upsertAccount(account)` / `deleteAccount(id)` / `setAccountStatus(id, status, note?)`
    - `listGroups()` / `addGroup(group)` / `addGroupsBulk(urls, accountId)` / `updateGroup(id, patch)` / `deleteGroup(id)`
    - `listTemplates(type?)` / `addTemplate({ type, text, enabled? })` / `updateTemplate(id, patch)` / `deleteTemplate(id)` / `markTemplateUsed(type, id)` / `getLastUsedTemplateId(type)`
    - `listPosts()` / `addPost(post)` / `updatePost(id, patch)` / `deletePost(id)` / `findPendingPostMatch(accountId, groupNameOrUrl, snippet?)`
    - `hasReplied(key)` / `recordReply(key, meta)` / `getRepliedKeySet(): Set<string>`
    - `markSlotDone(groupId, dateKey, slot)` / `getCompletedSlotKeys(): Set<string>`
    - `markGroupBumped(groupId, dateKey)` / `getBumpedGroupDateKeys(): Set<string>`
    - `getDailyStats(accountId, dateKey?)` / `incrementDailyStat(accountId, kind, dateKey?)`
    - `addLog(entry: { level: 'info'|'warn'|'error', accountId?: string, flow?: string, message: string })` / `listLogs(limit?: number)` (caps in-memory/persisted logs at 500 entries and emits `'log'` + `'state'` events)

- [ ] **Step 1: Write failing tests in `tests/store.test.js` (pins Review Focus #5 — corrupt `db.json` `.bak` recovery)**

```js
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Store, DEFAULT_SETTINGS } from '../src/storage/store.js';

test('Store persists atomically and recovers from .bak when db.json is corrupted', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'fb-store-'));
  const store1 = new Store(dir);
  await store1.init();
  const acc = store1.upsertAccount({ name: 'Nick 1' });
  store1.upsertAccount({ id: acc.id, name: 'Nick 1 Updated' });
  await store1.flush();

  // Corrupt primary db.json
  await fs.writeFile(path.join(dir, 'db.json'), '{broken json', 'utf8');

  const store2 = new Store(dir);
  await store2.init();
  assert.equal(store2.listAccounts().length, 1);
  assert.equal(store2.getSettings().maxPostsPerDay, DEFAULT_SETTINGS.maxPostsPerDay);
  assert.equal(store2.getSettings().bumpWindowHours, 24);
  assert.deepEqual(store2.getSettings().dailyPostSlots, ['08:30', '14:00', '19:30']);
});

test('Store tracks daily stats, slot completions, replied keys, and caps logs at 500', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'fb-store-2-'));
  const store = new Store(dir);
  await store.init();

  store.incrementDailyStat('a1', 'post', '2026-12-16');
  store.incrementDailyStat('a1', 'reply', '2026-12-16');
  assert.deepEqual(store.getDailyStats('a1', '2026-12-16'), { posts: 1, replies: 1, bumps: 0 });

  store.markSlotDone('g1', '2026-12-16', '08:30');
  assert.equal(store.getCompletedSlotKeys().has('g1:2026-12-16:08:30'), true);

  store.recordReply('c-123', { postId: 'p1' });
  assert.equal(store.hasReplied('c-123'), true);

  for (let i = 0; i < 520; i++) store.addLog({ level: 'info', message: `log ${i}` });
  assert.equal(store.listLogs(600).length, 500);
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `.\runtime\node\node.exe --test tests/store.test.js`
Expected: FAIL with module not found.

- [ ] **Step 3: Implement `src/storage/store.js`**

Implement serialized async write queue (`db.json.tmp` -> copy existing `db.json` to `db.json.bak` -> atomic `fs.rename` `db.json.tmp` to `db.json`), `flush()` method for deterministic tests & graceful shutdown, and full CRUD + event emission (`'log'`, `'state'`).

- [ ] **Step 4: Run test to verify it passes**

Run: `.\runtime\node\node.exe --test tests/store.test.js`
Expected: PASS.

- [ ] **Step 5: Commit**

```powershell
git add src/storage/store.js tests/store.test.js
git commit -m "feat: add atomic JSON data store with backup recovery"
```

---

### Task 4: Browser Manager, Facebook Selectors & Adapter

**Files:**
- Create: `src/browser/selectors.js`
- Create: `src/browser/browser-manager.js`
- Create: `src/browser/facebook-adapter.js`
- Test: `tests/facebook-adapter.test.js`

**Interfaces:**
- Consumes: `normalizeProfileUrl`, `normalizeGroupUrl` from `src/core/normalize.js`.
- Produces in `src/browser/selectors.js`:
  - `FB_SELECTORS`: semantic selector arrays covering Vietnamese & English UI for `loginForm`, `checkpointIndicators`, `startDiscussionTab`, `composerTrigger`, `composerTextbox`, `postSubmitButton`, `pendingApprovalTexts`, `commentFilterButton`, `allCommentsOption`, `commentArticle`, `replyButton`, `commentInputBox`, `notificationItems`.
- Produces in `src/browser/browser-manager.js`:
  - `class CheckpointError extends Error` (`code: 'CHECKPOINT' | 'LOGGED_OUT'`)
  - `class ProfileLockedError extends Error` (`code: 'PROFILE_LOCKED'`)
  - `class BrowserManager`:
    - `constructor({ profilesDir, chromeExecutablePath?, launchPersistentContext? })`
    - `isManualLoginActive(accountId: string): boolean`
    - `openManualLogin(accountId: string, onClose?: () => void): Promise<void>` (launches headed Chrome with `channel: 'chrome'`, sets manual lock, clears lock on browser close)
    - `closeManualLogin(accountId: string): Promise<void>`
    - `withAccountPage(accountId: string, { headless: boolean }, fn: (page, context) => Promise<T>): Promise<T>` (throws `ProfileLockedError` if manual login active; serializes context usage; closes context cleanly when finished)
    - `closeAll(): Promise<void>`
- Produces in `src/browser/facebook-adapter.js`:
  - `assertAuthenticated(page): Promise<void>` (throws `CheckpointError` on `/checkpoint`, `/login`, CAPTCHA/two-factor text)
  - `class FacebookAdapter`:
    - `constructor(browserManager: BrowserManager)`
    - `detectProfileIdentity(page): Promise<{ fbProfileName: string, fbProfileUrl: string }>`
    - `checkSession(accountId: string, headless: boolean): Promise<{ ok: boolean, fbProfileName?: string, fbProfileUrl?: string, errorCode?: string }>`
    - `postDiscussionToGroup(page, groupUrl: string, text: string): Promise<{ status: 'TRACKED' | 'PENDING_APPROVAL' | 'SKIPPED_NO_DISCUSSION', postUrl?: string, reason?: string }>`
    - `scanNotifications(page): Promise<{ commentNotifications: Array<{ href: string, text: string }>, approvalNotifications: Array<{ href: string, text: string }> }>`
    - `extractPostComments(page, postUrl: string): Promise<Array<{ commentId: string, authorName: string, authorUrl: string, text: string, alreadyRepliedInDom: boolean }>>`
    - `replyToComment(page, postUrl: string, targetComment: { commentId?: string, authorName: string, text: string }, replyText: string): Promise<boolean>`
    - `bumpPost(page, postUrl: string, bumpText: string): Promise<boolean>`

- [ ] **Step 1: Write failing tests in `tests/facebook-adapter.test.js`**

Test using a local `node:http` fixture server serving realistic Vietnamese Facebook DOM HTML (checkpoint redirect page, Buy & Sell group switching to "Bắt đầu thảo luận" -> submitting text -> capturing permalink, pending-approval banner page, notifications list with comment + admin approval items, post page with customer comment -> reply, and bump comment submission) + `BrowserManager` manual-login lock test:
```js
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { chromium } from 'playwright-core';
import { BrowserManager, CheckpointError, ProfileLockedError } from '../src/browser/browser-manager.js';
import { FacebookAdapter, assertAuthenticated } from '../src/browser/facebook-adapter.js';

// Fixture HTTP server + Playwright headless Chrome tests verifying:
// 1. assertAuthenticated throws CheckpointError on /checkpoint and /login URLs
// 2. BrowserManager.withAccountPage throws ProfileLockedError while manual login is active
// 3. postDiscussionToGroup switches from Buy & Sell to "Bắt đầu thảo luận", posts text, and returns status 'TRACKED' + postUrl
// 4. postDiscussionToGroup returns 'PENDING_APPROVAL' when pending approval banner appears
// 5. scanNotifications separates commentNotifications vs approvalNotifications
// 6. extractPostComments + replyToComment + bumpPost interact correctly with Vietnamese fixture DOM
```

- [ ] **Step 2: Run test to verify it fails**

Run: `.\runtime\node\node.exe --test tests/facebook-adapter.test.js`
Expected: FAIL with module not found.

- [ ] **Step 3: Implement `src/browser/selectors.js`, `src/browser/browser-manager.js`, and `src/browser/facebook-adapter.js`**

- `selectors.js`: Semantic Playwright locators (`getByRole`, `aria-label`, text regex matching both Vietnamese & English Facebook UI).
- `browser-manager.js`: Uses `playwright-core` `chromium.launchPersistentContext(profileDir, { channel: 'chrome', headless, viewport: { width: 1280, height: 860 }, args: ['--disable-notifications'] })` with fallback `executablePath` to `C:\Program Files\Google\Chrome\Application\chrome.exe`. Enforces per-account `manualLocks` Set so background jobs never collide with an open manual login browser.
- `facebook-adapter.js`: Implements `assertAuthenticated`, human-paced typing/clicking helper, network response listener for GraphQL `story_fbid`/`permalink_url` during posting (with DOM permalink fallback), pending-approval text detection, Buy & Sell "Bắt đầu thảo luận" tab switch + clean `SKIPPED_NO_DISCUSSION` handling, notifications classification (Vietnamese + English approval & comment phrases), comment extraction, targeted reply, and main-box bump comment.

- [ ] **Step 4: Run test to verify it passes**

Run: `.\runtime\node\node.exe --test tests/facebook-adapter.test.js`
Expected: All Playwright fixture tests PASS using local Chrome.

- [ ] **Step 5: Commit**

```powershell
git add src/browser tests/facebook-adapter.test.js
git commit -m "feat: add Chrome browser manager, selectors, and Facebook DOM adapter"
```

---

### Task 5: Per-Account Serialized Priority Queue

**Files:**
- Create: `src/engine/account-queue.js`
- Test: `tests/account-queue.test.js`

**Interfaces:**
- Consumes: `CheckpointError`, `ProfileLockedError` from `src/browser/browser-manager.js`.
- Produces in `src/engine/account-queue.js`:
  - `PRIORITY = { REPLY: 100, POST: 50, BUMP: 10 }`
  - `class AccountQueueManager`:
    - `constructor({ store, browserManager })`
    - `enqueue(accountId: string, job: { id?: string, kind: 'reply'|'post'|'bump', priority?: number, label: string, run: () => Promise<any> }): Promise<any>`
    - `isBusy(accountId: string): boolean`
    - `getQueueDepth(accountId: string): number`
    - `pauseAccount(accountId: string, reason?: string): void`
    - `resumeAccount(accountId: string): void`
    - `setMasterPaused(paused: boolean): void`
    - `clearAccount(accountId: string): void`

- [ ] **Step 1: Write failing tests in `tests/account-queue.test.js` (pins Review Focus #1 — manual login lock & priority ordering)**

```js
import test from 'node:test';
import assert from 'node:assert/strict';
import { AccountQueueManager, PRIORITY } from '../src/engine/account-queue.js';
import { CheckpointError, ProfileLockedError } from '../src/browser/browser-manager.js';

test('executes higher-priority reply before post and bump sequentially per account', async () => {
  // Enqueue blocking job, then BUMP, POST, REPLY -> asserts execution order: first, REPLY, POST, BUMP
});

test('defers execution when browserManager reports manual login active without crashing', async () => {
  // browserManager.isManualLoginActive('a1') returns true -> job is skipped/deferred cleanly, not thrown as crash
});

test('CheckpointError halts only affected account and marks NEEDS_ATTENTION while account 2 keeps running', async () => {
  // a1 throws CheckpointError -> a1 queue cleared & status NEEDS_ATTENTION; a2 job still finishes
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `.\runtime\node\node.exe --test tests/account-queue.test.js`
Expected: FAIL with module not found.

- [ ] **Step 3: Implement `src/engine/account-queue.js`**

Implement per-account FIFO-within-priority queue (`REPLY=100 > POST=50 > BUMP=10`), master pause & per-account pause checks, manual-login lock check before running each job, and `CheckpointError` catch handler that clears queued jobs for that account, sets `NEEDS_ATTENTION`, and logs a clear Vietnamese warning without touching other accounts.

- [ ] **Step 4: Run test to verify it passes**

Run: `.\runtime\node\node.exe --test tests/account-queue.test.js`
Expected: PASS.

- [ ] **Step 5: Commit**

```powershell
git add src/engine/account-queue.js tests/account-queue.test.js
git commit -m "feat: add per-account priority queue with checkpoint isolation"
```

---

### Task 6: Automation Workflows & Multi-Slot Scheduler

**Files:**
- Create: `src/engine/workflows.js`
- Create: `src/engine/scheduler.js`
- Test: `tests/workflows.test.js`
- Test: `tests/scheduler.test.js`

**Interfaces:**
- Consumes: `spintax`, `normalize`, `rules`, `Store`, `BrowserManager`, `FacebookAdapter`, `AccountQueueManager`.
- Produces in `src/engine/workflows.js`:
  - `class WorkflowRunner`:
    - `constructor({ store, browserManager, adapter, queue, sleep?, rng?, now? })`
    - `runDailyPostSlot(slot: string, options?: { manual?: boolean }): Promise<{ posted: number, pending: number, skipped: number }>`
    - `runNotificationAndReplyScan(options?: { manual?: boolean, includeFallback?: boolean }): Promise<{ replied: number, promoted: number }>`
    - `runAutoBump(options?: { manual?: boolean }): Promise<{ bumped: number }>`
- Produces in `src/engine/scheduler.js`:
  - `class Scheduler`:
    - `constructor({ store, workflows, now?, rng?, tickIntervalMs? })`
    - `start(): void`
    - `stop(): void`
    - `tick(): Promise<void>` (exported for deterministic unit testing: checks active hours, master pause, due daily post slots with ±10m daily jitter, 15m notification scan, tiered fallback sweep, and 60m bump check)

- [ ] **Step 1: Write failing tests in `tests/workflows.test.js` & `tests/scheduler.test.js`**

Pin Review Focus #3 (own-account skip across both accounts), #4 (mid-day restart completing remaining groups of `08:30` without duplicating done groups or firing `14:00`), and #5 (checkpoint mid-batch halts Account 1 while Account 2 finishes):
- `tests/workflows.test.js`:
  - `runDailyPostSlot` posts to assigned groups, records `TRACKED` vs `PENDING_APPROVAL`, marks slot done, respects 30/day cap, and halts Account 1 cleanly on `CheckpointError` while Account 2 succeeds.
  - `runNotificationAndReplyScan` promotes a `PENDING_APPROVAL` post when an approval notification matches, opens only notified tracked posts + tiered fallback posts, replies to customer comments with rendered `reply` template, ignores own accounts & already-replied comments, and updates `lastCustomerCommentAt`.
  - `runAutoBump` bumps at most 1 post/group/day within 24h & 6h idle, updates `bumpCount` + `lastBumpedAt`, respects 15/day cap, and never touches reply quota.
- `tests/scheduler.test.js`:
  - `tick()` outside `07:00–22:00` or when `masterPaused: true` triggers nothing.
  - Mid-day restart at `10:00` after 4 of 7 groups finished `08:30` runs `08:30` slot (only 3 remaining groups posted) and does not run `14:00` slot.
  - Triggers notification scan every 15m and bump check every 60m.

- [ ] **Step 2: Run tests to verify they fail**

Run: `.\runtime\node\node.exe --test tests/workflows.test.js tests/scheduler.test.js`
Expected: FAIL with module not found.

- [ ] **Step 3: Implement `src/engine/workflows.js` and `src/engine/scheduler.js`**

- `workflows.js`: Inject `sleep` (default randomized jitter between `postDelayMinSec..postDelayMaxSec` and `commentDelayMinSec..commentDelayMaxSec`), `rng`, and `now` for deterministic tests. Always open a single Chrome session per queued batch per account when processing consecutive jobs to reduce launch overhead, while enforcing quotas and logging every action in Vietnamese.
- `scheduler.js`: Compute deterministic per-day per-slot jitter (`-slotJitterMinutes..+slotJitterMinutes`), track last notification scan / fallback sweep / bump timestamps, and guard against overlapping ticks.

- [ ] **Step 4: Run tests to verify they pass**

Run: `.\runtime\node\node.exe --test tests/workflows.test.js tests/scheduler.test.js`
Expected: All workflow and scheduler tests PASS.

- [ ] **Step 5: Commit**

```powershell
git add src/engine/workflows.js src/engine/scheduler.js tests/workflows.test.js tests/scheduler.test.js
git commit -m "feat: implement posting, 2-tier reply, bump workflows and scheduler"
```

---

### Task 7: Local HTTP API, SSE Stream & Entry Point

**Files:**
- Create: `src/server/http-server.js`
- Create: `src/index.js`
- Test: `tests/http-server.test.js`

**Interfaces:**
- Consumes: `Store`, `BrowserManager`, `FacebookAdapter`, `AccountQueueManager`, `WorkflowRunner`, `Scheduler`, `renderSpintax`, `parseBulkGroupUrls`.
- Produces in `src/server/http-server.js`:
  - `createHttpServer({ store, browserManager, adapter, queue, workflows, publicDir }): http.Server`
  - REST API routes:
    - `GET /api/state` (full snapshot + queue busy status + today's stats)
    - `GET /api/events` (SSE stream pushing `log` and `state` updates)
    - `POST /api/accounts`, `PUT /api/accounts/:id`, `DELETE /api/accounts/:id`
    - `POST /api/accounts/:id/login/open`, `POST /api/accounts/:id/login/finish`, `POST /api/accounts/:id/check`, `POST /api/accounts/:id/resume`
    - `POST /api/groups`, `POST /api/groups/bulk`, `PUT /api/groups/:id`, `DELETE /api/groups/:id`
    - `POST /api/templates`, `PUT /api/templates/:id`, `DELETE /api/templates/:id`, `POST /api/templates/preview`
    - `POST /api/posts`, `PUT /api/posts/:id`, `DELETE /api/posts/:id` (supports adding an existing post URL manually, toggling `bumpEnabled`, or updating a `PENDING_APPROVAL` post URL)
    - `PUT /api/settings`
    - `POST /api/actions/post-now`, `POST /api/actions/scan-comments`, `POST /api/actions/bump-now`, `POST /api/actions/toggle-pause`

- [ ] **Step 1: Write failing tests in `tests/http-server.test.js` (pins Review Focus #2 bulk group paste via API)**

Test starting the server on an ephemeral port (`127.0.0.1:0`), creating an account, bulk-pasting messy/duplicate group URLs (`POST /api/groups/bulk`), creating templates & previewing spintax (`POST /api/templates/preview`), updating settings (`PUT /api/settings`), manually adding a tracked post (`POST /api/posts`), and triggering `POST /api/actions/toggle-pause`.

- [ ] **Step 2: Run test to verify it fails**

Run: `.\runtime\node\node.exe --test tests/http-server.test.js`
Expected: FAIL with module not found.

- [ ] **Step 3: Implement `src/server/http-server.js` and `src/index.js`**

- `http-server.js`: Pure `node:http` router + static file server for `src/server/public/`, JSON body parsing with 1 MB limit, strict `127.0.0.1` binding, SSE heartbeat & client cleanup on disconnect.
- `index.js`: Wires `Store`, `BrowserManager`, `FacebookAdapter`, `AccountQueueManager`, `WorkflowRunner`, `Scheduler`, and `createHttpServer`, listens on `127.0.0.1:3456`, starts scheduler, and handles `SIGINT`/`SIGTERM` by stopping scheduler, closing browsers, and flushing store.

- [ ] **Step 4: Run test to verify it passes**

Run: `.\runtime\node\node.exe --test tests/http-server.test.js`
Expected: PASS.

- [ ] **Step 5: Commit**

```powershell
git add src/server/http-server.js src/index.js tests/http-server.test.js
git commit -m "feat: add local HTTP API, SSE event stream, and app entry point"
```

---

### Task 8: Vietnamese Web Dashboard UI & End-to-End Verification

**Files:**
- Create: `src/server/public/index.html`
- Create: `src/server/public/styles.css`
- Create: `src/server/public/app.js`

**Interfaces:**
- Consumes: All REST endpoints and SSE `/api/events` from `src/server/http-server.js`.
- Produces: Complete 6-tab Vietnamese dashboard:
  1. **Tổng quan**: Account status cards (with checkpoint alert banners), today's counters (Bài đã đăng / Đã trả lời / Đã đẩy), master Tạm dừng/Tiếp tục button, manual run buttons (Đăng bài ngay / Quét bình luận ngay / Đẩy bài cũ ngay), live activity log stream.
  2. **Tài khoản**: Add/edit/delete 2 accounts, "Mở Chrome đăng nhập / xử lý xác minh", "Xác nhận đã đăng nhập", "Kiểm tra kết nối", "Tiếp tục chạy".
  3. **Nhóm**: Single add & bulk-paste group URLs assigned to an account, enable/disable toggle, last posted timestamp, delete.
  4. **Mẫu nội dung**: 3 sections (`Bài đăng chữ`, `Trả lời khách (SĐT)`, `Bình luận đẩy bài`), enable/disable/edit/delete, spintax help hint `{Chào|Xin chào}` + live "Xem thử trộn câu" button.
  5. **Bài đã đăng**: Table of tracked & pending posts with clickable Facebook link, status badge (`Đang theo dõi`, `Chờ duyệt`, `Ngừng theo dõi`), reply count, bump count, toggle bump/tracking, manual "Thêm link bài có sẵn" / "Cập nhật link đã duyệt".
  6. **Cài đặt**: Daily post slots editor (default `08:30, 14:00, 19:30`), active hours (`07:00–22:00`), comment scan interval (`15` phút), bump rules (`24` giờ gần nhất, `1` bài/nhóm/ngày, chờ tối thiểu `6` giờ), random delays, separate daily quotas (`30` đăng / `50` trả lời / `15` đẩy), and "Hiện cửa sổ Chrome / Chạy ẩn (Headless)" toggle.

- [ ] **Step 1: Build `src/server/public/index.html`, `styles.css`, and `app.js`**

Clean, high-contrast Vietnamese dashboard with responsive sidebar/tabs, clear status badges (`Sẵn sàng`, `Đang chạy`, `Cần xử lý`, `Chưa đăng nhập`), toast feedback on saves/actions, and automatic SSE reconnection.

- [ ] **Step 2: Run the entire automated test suite**

Run: `.\runtime\node\node.exe --test tests/*.test.js`
Expected: Every test across all 9 test files passes with 0 failures.

- [ ] **Step 3: Live smoke test of server + UI rendering**

Start `src/index.js` briefly on a test port (using a temp data dir so `d:\Tool\fb\data` stays clean), verify `GET /` serves the Vietnamese dashboard HTML (`200 OK`) and `GET /api/state` returns valid default JSON with all spec defaults, and verify `start.bat` syntax.

- [ ] **Step 4: Commit**

```powershell
git add src/server/public
git commit -m "feat: add Vietnamese 6-tab web management dashboard"
```
