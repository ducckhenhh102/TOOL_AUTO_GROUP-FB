# Multi-Account (3 Accounts) & Per-Account IP/Proxy Isolation Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Upgrade the Facebook Group automation tool so 3 accounts (1 on home IP + 2 on dedicated static HTTP/SOCKS5 proxies) run safely with strict two-layer IP isolation, fail-closed proxy enforcement, staggered scheduling, and account-aware dashboard controls while keeping shared content templates.

**Architecture:** Introduce a pure-Node `src/core/network.js` module (proxy parser, conflict rules, direct/HTTP/SOCKS5 exit-IP checker, and a local HTTP-CONNECT-to-SOCKS5-auth bridge), persist per-account `network` and distinct `viewport` configs in `Store` (masking passwords from snapshots), enforce two-gate fail-closed network checks and WebRTC leak flags inside `BrowserManager`, isolate `ProxyError` and stagger multi-account runs in the engine, and expose proxy configuration, IP check, conflict warnings, and account filters in the Vietnamese web dashboard.

**Tech Stack:** Node.js v22.24.0 (`d:\Tool\fb\runtime\node\node.exe`, ESM), `playwright-core ^1.50.0`, built-in `node:net`, `node:tls`, `node:http`, `node:https`, `node:test`, vanilla HTML/CSS/JS dashboard.

**Spec:** [docs/superpowers/specs/2026-12-17-multi-account-proxy-isolation-design.md](../specs/2026-12-17-multi-account-proxy-isolation-design.md)

## Global Constraints

- Zero new external npm packages; use only Node.js v22 built-in modules and existing `playwright-core ^1.50.0`.
- Run tests using `"d:\Tool\fb\runtime\node\node.exe" --test ...` (Windows PowerShell 5.1; no `&&` chaining).
- Keep all existing 47 tests passing without breaking callers that instantiate `BrowserManager({ profilesDir, launchPersistentContext })` without `store`.
- Never write proxy passwords into logs, error messages, or client-facing API/SSE snapshots.
- Keep all user-facing labels, log messages, and error messages in natural Vietnamese.
- Keep content templates (`post`, `reply`, `bump`) shared globally across all accounts.

## Review Focus

1. **Proxy password with `:` or `@` characters** (`ip:port:user:p@ss:123`) — must parse cleanly, authenticate upstream, and never leak into error messages, logs, or `/api/state` (pinned in Tasks 1, 2, 5).
2. **Legacy `db.json` with 2+ existing accounts missing `network`/`viewport`** — must migrate without crashing, assign distinct viewports, surface `DUPLICATE_DIRECT` conflicts, and block launch until resolved (pinned in Tasks 2, 3).
3. **Swapping `direct` / `proxy` roles between two enabled accounts** — `PUT /api/accounts/:id` must allow saving a temporary conflicting state (returning `conflicts`) so the user is never deadlocked, while `BrowserManager` blocks launching Chrome until resolved (pinned in Tasks 3, 5).
4. **Mid-day proxy death or exit-IP collision during a long `RealtimeWatcher` session (after 15m TTL)** — `withAccountPage` must re-verify on TTL expiry, tear down the persistent context + SOCKS5 bridge, mark only that account `NEEDS_ATTENTION`, and never fall back to host IP (pinned in Tasks 3, 4).
5. **External IP-check endpoint failure on `direct` vs `proxy` accounts** — `proxy` accounts MUST fail-closed with `ProxyError` even if `strictIpIsolation` is off, while `direct` accounts log a warning and continue without false lockout (pinned in Task 3).

---

### Task 1: Core Network, Proxy Parser, Conflict Rules, Exit-IP Checker & SOCKS5-Auth Bridge

**Files:**
- Create: `src/core/network.js`
- Test: `tests/network.test.js`

**Interfaces:**
- Consumes: Node.js built-ins (`node:net`, `node:tls`, `node:http`, `node:https`)
- Produces:
  - `DEFAULT_ACCOUNT_NETWORK` (frozen template object)
  - `parseProxyInput(rawInput, defaultProtocol = 'http') -> { ok: true, proxy: { protocol, host, port, username, password } } | { ok: false, error: string }`
  - `normalizeNetworkConfig(input, existing = null) -> AccountNetwork`
  - `getProxyEndpointKey(network) -> string` (`'direct'` or `'http://host:port'` / `'socks5://host:port'`)
  - `findNetworkConflicts(accounts, targetAccountId, { includeTargetIfDisabled = false } = {}) -> Array<{ code: 'INVALID_PROXY'|'DUPLICATE_DIRECT'|'DUPLICATE_PROXY'|'DUPLICATE_EXIT_IP', message: string, conflictAccountId?: string, conflictAccountName?: string }>`
  - `checkAccountIp(network, { timeoutMs = 10000, endpoints } = {}) -> Promise<{ ok: true, ip: string, latencyMs: number } | { ok: false, errorCode: 'INVALID_PROXY'|'PROXY_AUTH_FAILED'|'PROXY_UNREACHABLE'|'PROXY_TIMEOUT'|'IP_CHECK_FAILED', message: string }>`
  - `class Socks5BridgeManager { ensureBridge(accountId, proxyConfig) -> Promise<{ server: string, port: number }>, closeBridge(accountId) -> Promise<void>, closeAll() -> Promise<void> }`

- [ ] **Step 1: Write failing tests in `tests/network.test.js`**

Write tests asserting:
1. `parseProxyInput` parses `103.1.2.3:8080`, `103.1.2.3:8080:u1:p@ss:123` (preserving `:` and `@` in password), `http://u1:p1@103.1.2.3:8080`, `socks5://u1:p1@103.1.2.3:1080`, `u1:p1@103.1.2.3:8080`, and rejects empty host, port `0`, port `70000`, or unknown protocol.
2. `findNetworkConflicts` detects `DUPLICATE_DIRECT`, `DUPLICATE_PROXY` (case-insensitive host), `DUPLICATE_EXIT_IP` (when both have `lastCheckOk === true` and same `lastCheckedIp`), `INVALID_PROXY` (proxy mode with missing host/port), and ignores disabled sibling accounts.
3. `checkAccountIp` succeeds against a local mock HTTP endpoint via:
   - `direct` mode (using injectable `endpoints: [{ url: 'http://127.0.0.1:<port>/ip', mode: 'plain' }]` or HTTP/HTTPS support)
   - local mock HTTP proxy requiring `Basic` auth (valid credentials -> returns `{ ok: true, ip }`; wrong password -> returns `{ ok: false, errorCode: 'PROXY_AUTH_FAILED' }` and `message` does NOT contain the password)
   - local mock SOCKS5 server with RFC 1929 username/password auth (valid credentials -> returns `{ ok: true, ip }`; wrong password -> returns `{ ok: false, errorCode: 'PROXY_AUTH_FAILED' }` and `message` does NOT contain the password)
   - unreachable closed port -> returns `{ ok: false, errorCode: 'PROXY_UNREACHABLE' }`.
4. `Socks5BridgeManager.ensureBridge` opens a `127.0.0.1:<port>` HTTP proxy that tunnels both plain HTTP requests and `CONNECT` tunnels through the local mock authenticated SOCKS5 server, reuses the bridge for identical config, replaces it when config changes, and cleanly shuts down on `closeBridge` / `closeAll`.

- [ ] **Step 2: Run test to verify it fails**

Run: `& "d:\Tool\fb\runtime\node\node.exe" --test tests/network.test.js`
Expected: FAIL with `ERR_MODULE_NOT_FOUND` for `../src/core/network.js`.

- [ ] **Step 3: Implement `src/core/network.js`**

Implement all exported symbols using pure Node.js built-ins:
- `parseProxyInput`: handle URL syntax (`http://`, `https://` -> `'http'`, `socks5://`), `user:pass@host:port`, `host:port:user:pass` (splitting on `:` with `password = parts.slice(3).join(':')`), and `host:port`. Reject whitespace in host or non-integer port outside `1..65535`.
- `normalizeNetworkConfig`: merge onto `DEFAULT_ACCOUNT_NETWORK`; clear proxy fields when `mode === 'direct'`; preserve `existing.password` if `input.keepPassword === true` or `input.password === undefined` on same endpoint; reset `lastCheckedIp/At/Ok/Error` whenever connection tuple (`mode`, `protocol`, `host`, `port`, `username`, `password`) changes.
- `findNetworkConflicts`: enforce the 4 rules (`INVALID_PROXY`, `DUPLICATE_DIRECT`, `DUPLICATE_PROXY`, `DUPLICATE_EXIT_IP`) with clear Vietnamese messages.
- `checkAccountIp`: support both `https://` (default fallback list: `https://api.ipify.org?format=json`, `https://ipv4.icanhazip.com`, `https://ifconfig.me/ip`) and `http://` (for local test endpoints). Implement direct request, HTTP proxy (`CONNECT` for https, absolute-URI GET for http, with `Proxy-Authorization`), and SOCKS5 client (RFC 1928 greeting + RFC 1929 auth + `ATYP=0x03` remote domain resolution, plus TLS upgrade for https). Parse JSON `{ ip }` or plain text IPv4/IPv6. Sanitize all error messages so passwords never appear.
- `Socks5BridgeManager`: per-account `http.createServer` bound to `127.0.0.1:0` handling `connect` (TCP tunnel via SOCKS5) and `request` (HTTP request over SOCKS5 socket), tracking open sockets for deterministic teardown in `closeBridge` and `closeAll`.

- [ ] **Step 4: Run test to verify it passes**

Run: `& "d:\Tool\fb\runtime\node\node.exe" --test tests/network.test.js`
Expected: All tests in `tests/network.test.js` PASS.

- [ ] **Step 5: Commit**

```powershell
git add src/core/network.js tests/network.test.js
git commit -m "feat: add proxy parser, IP conflict rules, exit-IP checker, and SOCKS5 auth bridge"
```

---

### Task 2: Store Multi-Account Network, Distinct Viewports & Password Sanitization

**Files:**
- Modify: `src/storage/store.js:7-232`
- Test: `tests/store.test.js`

**Interfaces:**
- Consumes: `DEFAULT_ACCOUNT_NETWORK`, `normalizeNetworkConfig` from `src/core/network.js`
- Produces:
  - `DEFAULT_SETTINGS` additions: `accountStaggerMinSec: 30`, `accountStaggerMaxSec: 90`, `ipCheckTtlMinutes: 15`, `strictIpIsolation: true`
  - `VIEWPORT_PRESETS`: `[{ width: 1366, height: 768 }, { width: 1440, height: 900 }, { width: 1280, height: 800 }, { width: 1536, height: 864 }, { width: 1600, height: 900 }]`
  - `sanitizeAccountForClient(account) -> AccountSnapshot` (removes `network.password`, adds `network.hasPassword`)
  - `Store.updateAccountNetwork(id, networkPatch) -> { account, changed: boolean } | null`
  - `Store.updateAccountIpCheck(id, { ok, ip, error, checkedAt }) -> Account | null`

- [ ] **Step 1: Write failing tests in `tests/store.test.js`**

Add tests asserting:
1. `DEFAULT_SETTINGS` includes `accountStaggerMinSec: 30`, `accountStaggerMaxSec: 90`, `ipCheckTtlMinutes: 15`, `strictIpIsolation: true`.
2. Creating 3 accounts assigns 3 distinct `viewport` objects from `VIEWPORT_PRESETS` and initializes valid `network` objects; `getSnapshot().accounts` omits `network.password` and sets `network.hasPassword === true` while `getAccount(id).network.password` retains the raw password.
3. Legacy `db.json` containing 2 accounts without `network` or `viewport` migrates cleanly in `Store.init()` with `mode: 'direct'` and distinct viewports.
4. `updateAccountNetwork(id, { mode: 'proxy', protocol: 'http', host: '1.2.3.4', port: 8080, username: 'u', keepPassword: true })` preserves the existing password on the same endpoint and returns `changed: false` when identical, whereas changing `host` or `port` returns `changed: true` and clears `lastCheckedIp`, `lastCheckedAt`, `lastCheckOk`, `lastCheckError`.
5. `updateAccountIpCheck(id, { ok: true, ip: '113.1.2.3' })` updates IP check fields without erasing `password`.

- [ ] **Step 2: Run test to verify it fails**

Run: `& "d:\Tool\fb\runtime\node\node.exe" --test tests/store.test.js`
Expected: FAIL on missing new settings/methods/sanitization.

- [ ] **Step 3: Implement Store extensions in `src/storage/store.js`**

- Export `VIEWPORT_PRESETS` and `sanitizeAccountForClient`.
- Extend `DEFAULT_SETTINGS` with the 4 new fields.
- Add `_pickViewport(existingAccounts)` selecting the first unused preset (or cycling by length).
- In `Store.init()`, normalize every loaded account so missing `network` defaults via `normalizeNetworkConfig` and missing `viewport` receives a distinct preset.
- In `upsertAccount(input)`: normalize `network` and assign `viewport` on creation; when updating an existing account, preserve existing `network`/`viewport` unless explicitly supplied (normalizing `network` cleanly).
- Implement `updateAccountNetwork(id, networkPatch)` and `updateAccountIpCheck(id, result)`.
- In `getSnapshot()`, map `accounts` through `sanitizeAccountForClient`.

- [ ] **Step 4: Run test to verify it passes**

Run: `& "d:\Tool\fb\runtime\node\node.exe" --test tests/store.test.js`
Expected: All tests in `tests/store.test.js` PASS.

- [ ] **Step 5: Commit**

```powershell
git add src/storage/store.js tests/store.test.js
git commit -m "feat: persist per-account network config and distinct viewports with password sanitization"
```

---

### Task 3: BrowserManager Proxy Attachment, Two-Gate IP Guard & WebRTC Leak Protection

**Files:**
- Modify: `src/browser/browser-manager.js`
- Modify: `src/index.js:20-29`
- Test: `tests/multi-account-proxy.test.js`

**Interfaces:**
- Consumes: `findNetworkConflicts`, `checkAccountIp`, `Socks5BridgeManager` from `src/core/network.js`; `Store` (`getAccount`, `listAccounts`, `getSettings`, `updateAccountIpCheck`, `addLog`) from Task 2
- Produces:
  - `export class ProxyError extends Error` (`name = 'ProxyError'`, `code = 'PROXY_ERROR' | 'IP_CONFLICT' | 'INVALID_PROXY'`)
  - `BrowserManager` constructor options: `{ profilesDir, chromeExecutablePath, launchPersistentContext, store, checkIpFn, bridgeManager, now }`
  - `BrowserManager.resetAccountNetwork(accountId) -> Promise<void>` (closes manual/persistent contexts + SOCKS5 bridge for that account)

- [ ] **Step 1: Write failing tests in `tests/multi-account-proxy.test.js`**

Write tests using mock `launchPersistentContext` (recording launch options) and injectable `checkIpFn`:
1. **3-account isolated launch:** Account 1 (`direct`), Account 2 (`http` proxy with `u2:p2`), Account 3 (`socks5` proxy with `u3:p3` backed by a real local mock SOCKS5 server or stub `bridgeManager`). Assert each receives its distinct `viewport`, Account 1 has `proxy === undefined` and no forced proxy WebRTC override, Account 2 has `proxy: { server: 'http://...', username: 'u2', password: 'p2' }` + `--force-webrtc-ip-handling-policy=disable_non_proxied_udp` + `--enforce-webrtc-ip-permission-check`, Account 3 has `proxy: { server: 'http://127.0.0.1:<port>' }` + WebRTC flags.
2. **Gate 1 fail-closed (even when `strictIpIsolation: false`):** Account with `mode: 'proxy'` whose `checkIpFn` returns `{ ok: false, errorCode: 'PROXY_UNREACHABLE', message: '...' }` throws `ProxyError` (`code === 'PROXY_ERROR'`) on `ensurePersistentContext`, `withAccountPage`, and `openManualLogin` — and `launchPersistentContext` is called 0 times!
3. **Gate 2 conflict enforcement & `direct` check-ip resilience:**
   - Two enabled `direct` accounts -> throws `ProxyError` (`code === 'IP_CONFLICT'`).
   - Two enabled `proxy` accounts with identical exit IP -> throws `ProxyError` (`code === 'IP_CONFLICT'`).
   - With `strictIpIsolation: false`, duplicate IP conflict does NOT block launch, while Gate 1 dead proxy STILL blocks.
   - When `direct` account's `checkIpFn` returns `{ ok: false }`, logs a warning and STILL launches (no false lockout).
4. **Mid-day TTL re-verification on persistent context reuse:** Account 2 starts with valid proxy and open persistent context; advance `now` by 16 minutes (> `ipCheckTtlMinutes = 15`); `checkIpFn` now fails (proxy died) -> calling `withAccountPage` closes the existing persistent context, closes bridge, and throws `ProxyError('PROXY_ERROR')`.
5. **`resetAccountNetwork`:** closes persistent/manual contexts and calls `bridgeManager.closeBridge(accountId)`.

- [ ] **Step 2: Run test to verify it fails**

Run: `& "d:\Tool\fb\runtime\node\node.exe" --test tests/multi-account-proxy.test.js`
Expected: FAIL because `ProxyError`, `resetAccountNetwork`, and proxy launch handling do not exist yet.

- [ ] **Step 3: Implement proxy isolation & two-gate guard in `src/browser/browser-manager.js` and wire `store` in `src/index.js`**

- Export `ProxyError` in `src/browser/browser-manager.js`.
- Accept optional `{ store, checkIpFn, bridgeManager, now }` in `BrowserManager` constructor (defaulting `checkIpFn = checkAccountIp`, `bridgeManager = new Socks5BridgeManager()`, `now = Date.now`). Track `_inFlightIpChecks = new Map()` to deduplicate concurrent checks per account.
- Implement `_verifyAccountNetwork(accountId, { forceCheck = false } = {})`:
  - No-op returning `{ network: { mode: 'direct' }, viewport: { width: 1366, height: 768 } }` if `!this.store`.
  - **Gate 1 (always-on for `mode === 'proxy'`):** validate `host`/`port` (`INVALID_PROXY`); if `!network.lastCheckedAt || !network.lastCheckOk || forceCheck || (now - lastCheckedAt >= ttlMs)`, run deduplicated `checkIpFn(network)` and persist via `store.updateAccountIpCheck`; if `!res.ok`, throw `new ProxyError(res.message, 'PROXY_ERROR')`.
  - **Gate 2 (when `settings.strictIpIsolation !== false`):** check config conflicts (`DUPLICATE_DIRECT`, `DUPLICATE_PROXY`) via `findNetworkConflicts(..., { includeTargetIfDisabled: true })` -> throw `new ProxyError(..., 'IP_CONFLICT')`; for `mode === 'direct'`, refresh IP if TTL expired (on failure log a `warn` and continue); re-check `DUPLICATE_EXIT_IP` across enabled accounts -> throw `new ProxyError(..., 'IP_CONFLICT')`.
- Implement `_resolvePlaywrightProxy(accountId, network)`:
  - `direct` -> `undefined`
  - `http` -> `{ server: 'http://host:port', ...(username ? { username, password } : {}) }`
  - `socks5` without `username` -> `{ server: 'socks5://host:port' }`
  - `socks5` with `username` -> `{ server: (await this.bridgeManager.ensureBridge(accountId, network)).server }`
- Update `_launchContext(accountId, headless)`: run `_verifyAccountNetwork(accountId)`, resolve proxy, apply account's `viewport`, and append `'--force-webrtc-ip-handling-policy=disable_non_proxied_udp'` and `'--enforce-webrtc-ip-permission-check'` to `args` when `network.mode === 'proxy'`.
- Update `withAccountPage`: when reusing an existing `persistent` context, run `_verifyAccountNetwork(accountId)` before `newPage()`; if it throws `ProxyError`, call `await this.closePersistentContext(accountId)` and `await this.bridgeManager.closeBridge(accountId)` before rethrowing.
- Update `closePersistentContext`, `closeManualLogin`, `resetAccountNetwork(accountId)`, and `closeAll()` to clean up SOCKS5 bridges cleanly.
- Update `src/index.js`: pass `store` into `new BrowserManager({ profilesDir: store.profilesDir, store })`.

- [ ] **Step 4: Run tests to verify they pass**

Run: `& "d:\Tool\fb\runtime\node\node.exe" --test tests/multi-account-proxy.test.js tests/facebook-adapter.test.js`
Expected: All tests PASS.

- [ ] **Step 5: Commit**

```powershell
git add src/browser/browser-manager.js src/index.js tests/multi-account-proxy.test.js
git commit -m "feat: enforce two-gate fail-closed proxy and WebRTC isolation in BrowserManager"
```

---

### Task 4: Multi-Account Engine Isolation, Staggering & RealtimeWatcher Cross-Scan Fix

**Files:**
- Modify: `src/engine/account-queue.js:1,121-141`
- Modify: `src/engine/workflows.js:86-125,229-275,549-595`
- Modify: `src/engine/realtime-watcher.js:1-44,146-168,268-347`
- Test: `tests/multi-account-proxy.test.js`

**Interfaces:**
- Consumes: `ProxyError` from `src/browser/browser-manager.js`
- Produces:
  - `AccountQueueManager._drain` catches `ProxyError` -> `NEEDS_ATTENTION`, clears only that account's queue
  - `WorkflowRunner.runNotificationAndReplyScan({ manual = false, includeFallback = true, accountId = null } = {})`
  - `WorkflowRunner` staggers multi-account starts in scheduled (`!manual`) `runDailyPostSlot` and `runAutoBump` using `settings.accountStaggerMinSec`/`accountStaggerMaxSec`
  - `RealtimeWatcher` constructor accepts optional `startupStaggerMs = 2000`; `_triggerBellCheck` calls `runNotificationAndReplyScan({ accountId, includeFallback: false })`; `_watchAccount` catches `ProxyError`

- [ ] **Step 1: Add failing engine tests to `tests/multi-account-proxy.test.js`**

Add tests asserting:
1. `AccountQueueManager`: when Account 2 throws `ProxyError('IP_CONFLICT')`, Account 2 becomes `NEEDS_ATTENTION` and its remaining queued jobs are cleared, while Account 1 and Account 3 finish their jobs normally.
2. `WorkflowRunner.runDailyPostSlot` (scheduled, `manual: false`) with 3 active accounts records staggered sleep delays (`>= accountStaggerMinSec * 1000` cumulative for 2nd and 3rd accounts) before opening their pages, whereas `manual: true` runs with 0 stagger.
3. `WorkflowRunner.runNotificationAndReplyScan({ accountId: acc1.id, includeFallback: false })` scans ONLY `acc1` and does not touch `acc2` or `acc3`.
4. `RealtimeWatcher._triggerBellCheck` forwards `{ accountId, includeFallback: false }` to `workflows.runNotificationAndReplyScan`.
5. `RealtimeWatcher._watchAccount` catches `ProxyError`, closes persistent context for that account, sets `NEEDS_ATTENTION`, and continues watching other accounts.

- [ ] **Step 2: Run test to verify it fails**

Run: `& "d:\Tool\fb\runtime\node\node.exe" --test tests/multi-account-proxy.test.js`
Expected: FAIL on new engine tests.

- [ ] **Step 3: Implement engine updates**

- `src/engine/account-queue.js`: import `ProxyError`; handle `err instanceof ProxyError` in `_drain` by setting `NEEDS_ATTENTION`, logging Vietnamese proxy/IP error message, clearing that account's queue, and breaking loop.
- `src/engine/workflows.js`:
  - Add helper `_orderAndStaggerAccounts(accounts, settings, manual)`: when `!manual && accounts.length > 1`, shuffle a copy using `this.rng` and compute cumulative stagger delays `[0, d1, d1+d2, ...]` where each `di = randomBetweenMs(settings.accountStaggerMinSec ?? 30, settings.accountStaggerMaxSec ?? 90, this.rng)`. Inside each account's enqueued job, if `staggerMs > 0`, log stagger wait and call `await this._interruptibleSleep(acc.id, staggerMs)` before opening `withAccountPage`.
  - Apply `_orderAndStaggerAccounts` in `runDailyPostSlot` and `runAutoBump`.
  - Add `accountId = null` parameter to `runNotificationAndReplyScan` and filter `activeAccounts` to `[acc]` when provided.
- `src/engine/realtime-watcher.js`:
  - Import `ProxyError`.
  - Accept `startupStaggerMs = 2000` in constructor; in `syncOnce()`, if opening a new persistent context when another new context was already opened in the same tick and `startupStaggerMs > 0`, sleep `startupStaggerMs`.
  - In `_triggerBellCheck`, pass `{ accountId, includeFallback: false }` to `this.workflows.runNotificationAndReplyScan`.
  - In `_watchAccount`, catch `ProxyError` alongside `CheckpointError`, closing persistent context, removing from `_initializedAccounts`, setting `NEEDS_ATTENTION`, and logging clearly.

- [ ] **Step 4: Run tests to verify they pass**

Run: `& "d:\Tool\fb\runtime\node\node.exe" --test tests/multi-account-proxy.test.js tests/account-queue.test.js tests/workflows.test.js tests/realtime-watcher.test.js`
Expected: All tests PASS.

- [ ] **Step 5: Commit**

```powershell
git add src/engine/account-queue.js src/engine/workflows.js src/engine/realtime-watcher.js tests/multi-account-proxy.test.js
git commit -m "feat: isolate ProxyError, stagger multi-account schedules, and scope realtime bell checks"
```

---

### Task 5: HTTP Server Proxy API, IP Check Endpoint, Conflict State & Duplicate Group Warnings

**Files:**
- Modify: `src/server/http-server.js`
- Test: `tests/http-server.test.js`

**Interfaces:**
- Consumes: `parseProxyInput`, `findNetworkConflicts`, `checkAccountIp` from `src/core/network.js`; `Store.updateAccountNetwork`, `Store.updateAccountIpCheck`, `sanitizeAccountForClient`; `BrowserManager.resetAccountNetwork`
- Produces:
  - `createHttpServer({ store, browserManager, adapter, queue, workflows, realtimeWatcher, publicDir, checkIpFn })`
  - `POST /api/accounts` (optional `rawProxy`/`network`/`enabled`; smart default: `'direct'` if no existing account uses `'direct'`, otherwise `'proxy'`)
  - `PUT /api/accounts/:id` (accepts `name`, `enabled`, `network`, `rawProxy`; validates proxy syntax -> 400 on bad format; resets browser network on network change; returns `{ ...sanitizedAccount, conflicts }`)
  - `POST /api/accounts/:id/check-ip` (runs `checkIpFn`, persists check result, returns `{ ok, ip, latencyMs, error, conflicts, account }`)
  - `DELETE /api/accounts/:id` (clears queue + `await browserManager.resetAccountNetwork?.(id)` + deletes account)
  - `GET /api/state` & SSE `state`: each account includes sanitized `network` (`hasPassword`, no `password`) and `networkConflicts`; top-level includes `duplicateGroupUrls` (normalized URLs enabled on >= 2 accounts)

- [ ] **Step 1: Add failing HTTP API tests to `tests/http-server.test.js`**

Add tests asserting:
1. Creating 3 accounts: 1st defaults to `network.mode === 'direct'`, 2nd & 3rd default to `network.mode === 'proxy'`.
2. `PUT /api/accounts/:id` with `rawProxy: '103.1.2.3:8080:u1:p@ss:123'` saves proxy, calls `browserManager.resetAccountNetwork`, returns sanitized account (`hasPassword: true`, `password === undefined`), and `/api/state` never contains `'p@ss:123'`.
3. `PUT /api/accounts/:id` with malformed `rawProxy: 'bad-proxy'` returns HTTP `400`.
4. `PUT /api/accounts/:id` setting a 2nd enabled account to `mode: 'direct'` succeeds (allowing role swaps) AND returns `conflicts` containing `DUPLICATE_DIRECT` (and `/api/state` surfaces `networkConflicts` on both accounts).
5. `POST /api/accounts/:id/check-ip` runs `checkIpFn`, updates `lastCheckedIp` & `lastCheckOk`, and flags `DUPLICATE_EXIT_IP` when two accounts resolve to the same IP.
6. Adding the same enabled group URL to 2 accounts populates `duplicateGroupUrls` in `/api/state`.
7. `POST /api/accounts/:id/login/open` returns HTTP `400` with Vietnamese error message when `browserManager.openManualLogin` throws `ProxyError`.

- [ ] **Step 2: Run test to verify it fails**

Run: `& "d:\Tool\fb\runtime\node\node.exe" --test tests/http-server.test.js`
Expected: FAIL on new endpoints and state fields.

- [ ] **Step 3: Implement HTTP server endpoints and payload updates in `src/server/http-server.js`**

- Accept optional `checkIpFn = checkAccountIp` in `createHttpServer`.
- Update `buildStatePayload()`:
  - Compute `networkConflicts` per account via `findNetworkConflicts(rawAccounts, a.id, { includeTargetIfDisabled: true })`.
  - Compute `duplicateGroupUrls`: count distinct `accountId`s per `normalizeGroupUrl(g.url)` among enabled groups; include URLs with count >= 2.
  - Ensure `snap.accounts` uses sanitized network (no raw `password`).
- Update `POST /api/accounts`, `PUT /api/accounts/:id`, `DELETE /api/accounts/:id`, `POST /api/accounts/:id/login/open` (catch `ProxyError` -> 400 with clean message), and add `POST /api/accounts/:id/check-ip`.
- When `PUT /api/accounts/:id` toggles `enabled: false`, also call `queue.clearAccount(id)` and `await browserManager.closePersistentContext?.(id)`.

- [ ] **Step 4: Run test to verify it passes**

Run: `& "d:\Tool\fb\runtime\node\node.exe" --test tests/http-server.test.js`
Expected: All tests in `tests/http-server.test.js` PASS.

- [ ] **Step 5: Commit**

```powershell
git add src/server/http-server.js tests/http-server.test.js
git commit -m "feat: add proxy config, IP check, conflict detection, and duplicate group APIs"
```

---

### Task 6: Vietnamese 3-Account Dashboard UI & Full Verification

**Files:**
- Modify: `src/server/public/index.html`
- Modify: `src/server/public/app.js`
- Modify: `src/server/public/styles.css`

**Interfaces:**
- Consumes: Task 5 API (`GET /api/state`, `PUT /api/accounts/:id`, `POST /api/accounts/:id/check-ip`, `PUT /api/settings`, `networkConflicts`, `duplicateGroupUrls`)
- Produces: Complete Vietnamese UI for 3-account proxy management, IP verification, conflict warnings, account filters, and stagger/strict-isolation settings.

- [ ] **Step 1: Update `src/server/public/index.html`**

- **Tab Tổng quan**: add account filter `<select id="log-filter-account">` in the Live Logs card header.
- **Tab Tài khoản**: update subtitle to mention 1 IP nhà + 2 Proxy riêng; keep add-account form clean with optional quick-paste proxy input or clear hint.
- **Tab Nhóm**: add account filter `<select id="groups-filter-account">` above the groups table.
- **Tab Bài đã đăng**: add account filter `<select id="posts-filter-account">` above the posts table and add `<th>Tài khoản</th>` column.
- **Tab Cài đặt**:
  - Update preset button text `An toàn cao (1 nick)` -> `An toàn cao`.
  - In Card 3 (`Khoảng nghỉ & Giới hạn an toàn`), add inputs for **Lệch pha giữa các nick khi đăng/đẩy bài** (`set-stagger-min`, `set-stagger-max`) and toggle switch **Khóa nghiêm ngặt chống trùng IP** (`set-strict-ip`).

- [ ] **Step 2: Update `src/server/public/app.js` and `src/server/public/styles.css`**

- Track open proxy editors (`openProxyEditors = new Set()`) and active filter selections (`groupFilterAccount`, `postFilterAccount`, `logFilterAccount`) across SSE re-renders so live SSE updates never wipe out an open proxy form the user is typing in!
- **Account cards (`renderAccounts` & `renderOverview`)**:
  - Show network badge (`IP mạng nhà` or `Proxy HTTP/SOCKS5 • host:port`) + exit IP badge (`IP: x.x.x.x` or error badge).
  - Show red conflict alert box when `a.networkConflicts?.length > 0`.
  - Add **Bật / Tắt nick** button (`toggleAccountEnabled`), **Kiểm tra IP** button (`checkAccountIpUi`), and collapsible **Cấu hình Proxy / IP** panel with:
    - Mode radio/select (`direct` vs `proxy`), protocol select (`http` vs `socks5`), quick-paste field (`ip:port` / `ip:port:user:pass` / `socks5://user:pass@ip:port`) that auto-populates fields or submits `rawProxy`, plus individual host/port/username/password inputs (showing placeholder `"Đã lưu mật khẩu (để trống nếu giữ nguyên)"` when `hasPassword` is true).
    - **Lưu cấu hình mạng** button.
- **Groups / Posts / Logs filtering**:
  - Populate filter `<select>`s while preserving selected values across `renderAll()`.
  - In `renderGroups`: filter by selected account; display warning badge `⚠ Trùng nhóm với nick khác` when `g.enabled` and `state.duplicateGroupUrls` contains `g.url`.
  - In `renderPosts`: filter by selected account; render owning account name pill.
  - In `renderLogs`: filter by selected account; prefix `[Tên nick]` when `l.accountId` maps to an account.
- **Settings (`renderSettings`, presets, `form-settings` submit)**:
  - Load and submit `accountStaggerMinSec`, `accountStaggerMaxSec`, and `strictIpIsolation`.
- Add clean, compact CSS styles in `src/server/public/styles.css` for network badges, conflict banners, proxy config panel, and filter bars matching existing theme tokens.

- [ ] **Step 3: Run syntax check and full test suite**

Run:
1. `& "d:\Tool\fb\runtime\node\node.exe" --check src/server/public/app.js`
2. `& "d:\Tool\fb\runtime\node\node.exe" --test tests/*.test.js`
Expected: Syntax check exits 0; ALL tests (47 existing + all new network/store/proxy/engine/http tests) PASS with 0 failures.

- [ ] **Step 4: Commit**

```powershell
git add src/server/public/index.html src/server/public/app.js src/server/public/styles.css
git commit -m "feat: add 3-account proxy controls, IP status, conflict alerts, and account filters to dashboard"
```
