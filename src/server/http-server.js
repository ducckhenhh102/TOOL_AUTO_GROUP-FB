import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { ProxyError } from '../browser/browser-manager.js';
import { checkAccountIp, findNetworkConflicts, parseProxyInput } from '../core/network.js';
import { getLocalDateKey, normalizeGroupUrl, parseBulkGroupUrls } from '../core/normalize.js';
import { renderSpintax } from '../core/spintax.js';
import { sanitizeAccountForClient } from '../storage/store.js';

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
};

const DATA_URL_IMAGE_RE = /^data:image\/(png|jpeg|jpg|webp|gif);base64,([A-Za-z0-9+/=\s]+)$/i;

const SAFE_ACCOUNT_FIELDS = ['name', 'enabled', 'fbProfileName', 'fbProfileUrl', 'status', 'statusNote'];

function scrubSecrets(message, account) {
  let out = String(message || '');
  const password = account?.network?.password;
  if (!password) return out;
  const secrets = [password];
  try {
    secrets.push(encodeURIComponent(password));
  } catch {
    // ignore malformed URI sequence
  }
  if (account.network?.username !== undefined) {
    secrets.push(Buffer.from(`${account.network.username || ''}:${password}`, 'utf8').toString('base64'));
  }
  for (const secret of secrets) {
    if (secret && secret.length >= 4) {
      out = out.split(secret).join('***');
    }
  }
  return out;
}

function validateNetworkInput(network, { requirePairWhenProxy = false } = {}) {
  if (!network || typeof network !== 'object' || Array.isArray(network)) {
    return { ok: false, error: 'Cấu hình mạng không hợp lệ.' };
  }
  if (network.mode !== undefined && network.mode !== 'direct' && network.mode !== 'proxy') {
    return { ok: false, error: 'Chế độ mạng không hợp lệ (chỉ hỗ trợ direct hoặc proxy).' };
  }
  if (network.mode === 'direct') {
    return { ok: true };
  }
  if (network.protocol !== undefined && network.protocol !== '') {
    const lower = String(network.protocol).trim().toLowerCase();
    if (lower !== 'http' && lower !== 'https' && lower !== 'socks5') {
      return { ok: false, error: 'Giao thức proxy không được hỗ trợ (chỉ hỗ trợ HTTP hoặc SOCKS5).' };
    }
  }
  if (network.host !== undefined && network.host !== null && typeof network.host !== 'string') {
    return { ok: false, error: 'Địa chỉ host proxy không hợp lệ.' };
  }
  const host = typeof network.host === 'string' ? network.host.trim() : '';
  if (host && (/\s/.test(host) || /[/?#@]/.test(host) || (host.includes(':') && net.isIP(host) !== 6))) {
    return { ok: false, error: 'Địa chỉ host proxy không hợp lệ.' };
  }

  const rawPort = network.port;
  const isBlankPort = rawPort === undefined || rawPort === null || String(rawPort).trim() === '' || Number(rawPort) === 0;
  if (!isBlankPort) {
    const portStr = String(rawPort).trim();
    const portNum = /^\d+$/.test(portStr) ? Number(portStr) : NaN;
    if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) {
      return { ok: false, error: 'Cổng proxy không hợp lệ (cổng phải từ 1 đến 65535).' };
    }
  }

  if (requirePairWhenProxy && network.mode === 'proxy') {
    if ((host && isBlankPort) || (!host && !isBlankPort)) {
      return { ok: false, error: 'Vui lòng nhập đầy đủ địa chỉ host và cổng proxy (1-65535).' };
    }
  }

  return { ok: true };
}

function computeDuplicateGroupUrls(groups) {
  const accountsByUrl = new Map();
  for (const g of groups) {
    if (!g || g.enabled === false || !g.accountId) continue;
    const normUrl = normalizeGroupUrl(g.url);
    if (!normUrl) continue;
    let set = accountsByUrl.get(normUrl);
    if (!set) {
      set = new Set();
      accountsByUrl.set(normUrl, set);
    }
    set.add(g.accountId);
  }
  const duplicates = [];
  for (const [normUrl, set] of accountsByUrl.entries()) {
    if (set.size >= 2) duplicates.push(normUrl);
  }
  return duplicates;
}

function sendJson(res, status, data) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(data));
}

async function readBody(req, maxBytes = 1_048_576) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > maxBytes) throw new Error(`Payload quá lớn (> ${Math.round(maxBytes / 1_048_576)}MB)`);
    chunks.push(chunk);
  }
  const text = Buffer.concat(chunks).toString('utf8').trim();
  return text ? JSON.parse(text) : {};
}

/**
 * Creates the local REST + SSE + static dashboard HTTP server.
 */
export function createHttpServer({
  store,
  browserManager,
  adapter,
  queue,
  workflows,
  realtimeWatcher,
  publicDir,
  checkIpFn = checkAccountIp,
  getLanUrls = () => [],
}) {
  const sseClients = new Set();

  const broadcast = (event, payload) => {
    const data = `event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`;
    for (const res of sseClients) {
      res.write(data);
    }
  };

  store.on('log', (entry) => broadcast('log', entry));
  store.on('state', () => broadcast('state', buildStatePayload()));

  function getVisibleNetworkConflicts(accounts, accountId) {
    const all = findNetworkConflicts(accounts, accountId, { includeTargetIfDisabled: true });
    if (store.getSettings()?.strictIpIsolation === true) return all;
    return all.filter((c) => c.code === 'INVALID_PROXY');
  }

  function buildStatePayload() {
    const snap = store.getSnapshot();
    const rawAccounts = store.listAccounts();
    const today = getLocalDateKey();
    const duplicateGroupUrls = computeDuplicateGroupUrls(snap.groups);
    return {
      ...snap,
      today,
      duplicateGroupUrls,
      lanUrls: typeof getLanUrls === 'function' ? getLanUrls() : [],
      accounts: snap.accounts.map((a) => ({
        ...a,
        busy: queue.isBusy(a.id),
        manualLogin: browserManager.isManualLoginActive(a.id),
        realtimeListening: realtimeWatcher ? realtimeWatcher.isListening(a.id) : false,
        todayStats: store.getDailyStats(a.id, today),
        networkConflicts: getVisibleNetworkConflicts(rawAccounts, a.id),
      })),
    };
  }

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url || '/', 'http://127.0.0.1');
      const pathname = url.pathname;
      const method = req.method || 'GET';

      if (method === 'GET' && pathname === '/api/events') {
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache',
          Connection: 'keep-alive',
        });
        res.write(`event: state\ndata: ${JSON.stringify(buildStatePayload())}\n\n`);
        sseClients.add(res);
        req.on('close', () => sseClients.delete(res));
        return;
      }

      if (method === 'GET' && pathname === '/api/state') {
        return sendJson(res, 200, buildStatePayload());
      }

      // Accounts
      if (method === 'POST' && pathname === '/api/accounts') {
        const body = await readBody(req);
        const hasRawProxy = typeof body.rawProxy === 'string' && body.rawProxy.trim().length > 0;
        let network;

        if (hasRawProxy) {
          const parsed = parseProxyInput(body.rawProxy, body.defaultProtocol || body.network?.protocol || 'http');
          if (!parsed.ok) {
            return sendJson(res, 400, { error: parsed.error });
          }
          network = { mode: 'proxy', ...parsed.proxy };
        } else if (body.network !== undefined) {
          const check = validateNetworkInput(body.network, { requirePairWhenProxy: true });
          if (!check.ok) {
            return sendJson(res, 400, { error: check.error });
          }
          network = body.network;
        } else {
          network = { mode: 'direct' };
        }

        const acc = store.upsertAccount({
          name: body.name || 'Tài khoản Facebook',
          ...(body.enabled !== undefined ? { enabled: Boolean(body.enabled) } : {}),
          network,
        });
        const conflicts = getVisibleNetworkConflicts(store.listAccounts(), acc.id);
        return sendJson(res, 201, { ...sanitizeAccountForClient(acc), conflicts });
      }

      const accMatch = pathname.match(/^\/api\/accounts\/([^/]+)(?:\/(.+))?$/);
      if (accMatch) {
        const [, id, sub] = accMatch;
        if (!sub && method === 'PUT') {
          const existing = store.getAccount(id);
          if (!existing) {
            return sendJson(res, 404, { error: 'Không tìm thấy tài khoản' });
          }
          const body = await readBody(req);
          const hasRawProxy = typeof body.rawProxy === 'string' && body.rawProxy.trim().length > 0;
          const hasNetwork = body.network !== undefined;
          let nextNetworkPatch = null;

          if (hasRawProxy) {
            const parsed = parseProxyInput(body.rawProxy, body.defaultProtocol || body.network?.protocol || 'http');
            if (!parsed.ok) {
              return sendJson(res, 400, { error: parsed.error });
            }
            nextNetworkPatch = { mode: 'proxy', ...parsed.proxy };
          } else if (hasNetwork) {
            const check = validateNetworkInput(body.network, { requirePairWhenProxy: false });
            if (!check.ok) {
              return sendJson(res, 400, { error: check.error });
            }
            nextNetworkPatch = body.network;
          }

          const safePatch = { id };
          let hasSafeField = false;
          for (const key of SAFE_ACCOUNT_FIELDS) {
            if (body[key] !== undefined) {
              safePatch[key] = key === 'enabled' ? Boolean(body[key]) : body[key];
              hasSafeField = true;
            }
          }
          if (hasSafeField) {
            store.upsertAccount(safePatch);
          }

          if (nextNetworkPatch) {
            const netResult = store.updateAccountNetwork(id, nextNetworkPatch);
            if (netResult?.changed) {
              await browserManager.resetAccountNetwork?.(id);
              const accName = netResult.account.name || id;
              const net = netResult.account.network;
              const desc =
                net.mode === 'direct'
                  ? 'IP mạng nhà (trực tiếp)'
                  : net.host && net.port
                    ? `${net.protocol}://${net.host}:${net.port}`
                    : 'proxy chưa đầy đủ';
              store.addLog({
                level: 'info',
                accountId: id,
                flow: 'network',
                message: `Đã cập nhật cấu hình mạng cho "${accName}": ${desc}.`,
              });
            }
          }

          if (body.enabled === false) {
            queue.clearAccount(id);
            await browserManager.closePersistentContext?.(id);
          }

          const updatedAccount = store.getAccount(id);
          const conflicts = getVisibleNetworkConflicts(store.listAccounts(), id);
          return sendJson(res, 200, { ...sanitizeAccountForClient(updatedAccount), conflicts });
        }
        if (!sub && method === 'DELETE') {
          queue.clearAccount(id);
          await browserManager.resetAccountNetwork?.(id);
          return sendJson(res, 200, { ok: store.deleteAccount(id) });
        }
        if (sub === 'check-ip' && method === 'POST') {
          const acc = store.getAccount(id);
          if (!acc) {
            return sendJson(res, 404, { error: 'Không tìm thấy tài khoản' });
          }
          const ipResult = await checkIpFn(acc.network);
          const safeError = ipResult.ok ? '' : scrubSecrets(ipResult.message || 'Không thể kiểm tra IP', acc);
          const updated = store.updateAccountIpCheck(id, {
            ok: Boolean(ipResult.ok),
            ip: ipResult.ip || '',
            error: safeError,
          });
          const conflicts = getVisibleNetworkConflicts(store.listAccounts(), id);
          if (ipResult.ok) {
            store.addLog({
              level: 'info',
              accountId: id,
              flow: 'network',
              message: `Kiểm tra IP "${acc.name}": ${ipResult.ip}`,
            });
          } else {
            store.addLog({
              level: 'warn',
              accountId: id,
              flow: 'network',
              message: `Kiểm tra IP "${acc.name}" thất bại: ${safeError}`,
            });
          }
          return sendJson(res, 200, {
            ok: Boolean(ipResult.ok),
            ip: ipResult.ip || '',
            latencyMs: ipResult.latencyMs ?? 0,
            error: safeError,
            errorCode: ipResult.errorCode || '',
            conflicts,
            account: sanitizeAccountForClient(updated),
          });
        }
        if (sub === 'browser/open' && method === 'POST') {
          const acc = store.getAccount(id);
          if (!acc) return sendJson(res, 404, { ok: false, error: 'Không tìm thấy tài khoản.' });
          queue.clearAccount(id);
          try {
            await browserManager.openManualLogin(id, () => broadcast('state', buildStatePayload()));
          } catch (err) {
            if (
              err instanceof ProxyError ||
              err?.code === 'PROXY_ERROR' ||
              err?.code === 'IP_CONFLICT' ||
              err?.code === 'INVALID_PROXY'
            ) {
              return sendJson(res, 400, {
                ok: false,
                error: scrubSecrets(err.message, acc),
                code: err.code,
              });
            }
            throw err;
          }
          broadcast('state', buildStatePayload());
          store.addLog({
            level: 'info',
            accountId: id,
            message: `Đã mở trình duyệt Facebook cho "${acc.name}" (đóng cửa sổ Chrome khi dùng xong để tool tự chạy tiếp).`,
          });
          return sendJson(res, 200, { ok: true });
        }
        if (sub === 'browser/close' && method === 'POST') {
          const acc = store.getAccount(id);
          await browserManager.closeManualLogin(id);
          broadcast('state', buildStatePayload());
          if (acc) {
            store.addLog({
              level: 'info',
              accountId: id,
              message: `Đã đóng trình duyệt Facebook của "${acc.name}" — tool sẵn sàng chạy tiếp.`,
            });
          }
          return sendJson(res, 200, { ok: true });
        }
        if (sub === 'login/open' && method === 'POST') {
          queue.clearAccount(id);
          try {
            await browserManager.openManualLogin(id, () => broadcast('state', buildStatePayload()));
          } catch (err) {
            if (
              err instanceof ProxyError ||
              err?.code === 'PROXY_ERROR' ||
              err?.code === 'IP_CONFLICT' ||
              err?.code === 'INVALID_PROXY'
            ) {
              const acc = store.getAccount(id);
              return sendJson(res, 400, {
                ok: false,
                error: scrubSecrets(err.message, acc),
                code: err.code,
              });
            }
            throw err;
          }
          store.addLog({ level: 'info', accountId: id, message: 'Đã mở Chrome để đăng nhập / xử lý xác minh thủ công.' });
          return sendJson(res, 200, { ok: true });
        }
        if (sub === 'login/finish' && method === 'POST') {
          await browserManager.closeManualLogin(id);
          const check = await adapter.checkSession(id, store.getSettings().headless);
          if (check.ok) {
            const updated = store.upsertAccount({
              id,
              status: 'READY',
              statusNote: '',
              fbProfileName: check.fbProfileName || '',
              fbProfileUrl: check.fbProfileUrl || '',
            });
            store.addLog({ level: 'info', accountId: id, message: `Xác nhận đăng nhập thành công (${check.fbProfileName || 'OK'}).` });
            return sendJson(res, 200, { ok: true, account: sanitizeAccountForClient(updated) });
          }
          store.setAccountStatus(id, check.errorCode === 'CHECKPOINT' ? 'NEEDS_ATTENTION' : 'NOT_LOGGED_IN', check.message || '');
          return sendJson(res, 200, { ok: false, error: check.message });
        }
        if (sub === 'check' && method === 'POST') {
          const check = await adapter.checkSession(id, store.getSettings().headless);
          if (check.ok) {
            const updated = store.upsertAccount({
              id,
              status: 'READY',
              statusNote: '',
              fbProfileName: check.fbProfileName || '',
              fbProfileUrl: check.fbProfileUrl || '',
            });
            return sendJson(res, 200, { ok: true, account: sanitizeAccountForClient(updated) });
          }
          if (check.errorCode === 'PROFILE_LOCKED') {
            return sendJson(res, 200, { ok: false, error: check.message });
          }
          store.setAccountStatus(id, 'NEEDS_ATTENTION', check.message || 'Cần kiểm tra lại');
          return sendJson(res, 200, { ok: false, error: check.message });
        }
        if (sub === 'resume' && method === 'POST') {
          queue.resumeAccount(id);
          return sendJson(res, 200, { ok: true });
        }
        if (sub === 'scan-groups' && method === 'POST') {
          if (browserManager.isManualLoginActive(id)) {
            return sendJson(res, 409, { ok: false, error: 'Chrome đang mở để đăng nhập thủ công. Hãy bấm "Xác nhận đã đăng nhập" trước.' });
          }
          try {
            const scanned = await browserManager.withAccountPage(
              id,
              { headless: store.getSettings().headless },
              (page) => adapter.scanJoinedGroups(page)
            );
            const allAccountsMap = new Map(store.listAccounts().map((a) => [a.id, a.name]));
            const allGroups = store.listGroups();
            const existingUrls = new Set(
              allGroups
                .filter((g) => g.accountId === id)
                .map((g) => g.url)
            );
            const otherAccByUrl = new Map();
            for (const g of allGroups) {
              if (g.accountId === id || g.enabled === false) continue;
              const ownerName = allAccountsMap.get(g.accountId) || g.accountId;
              const list = otherAccByUrl.get(g.url) || [];
              if (!list.includes(ownerName)) list.push(ownerName);
              otherAccByUrl.set(g.url, list);
            }
            const groups = scanned.map((g) => ({
              ...g,
              alreadyAdded: existingUrls.has(g.url),
              usedByOtherAccounts: otherAccByUrl.get(g.url) || [],
            }));
            store.addLog({ level: 'info', accountId: id, message: `Đã quét được ${groups.length} nhóm Facebook đã tham gia.` });
            return sendJson(res, 200, { ok: true, accountId: id, groups });
          } catch (err) {
            if (err.code === 'CHECKPOINT' || err.code === 'LOGGED_OUT') {
              store.setAccountStatus(id, 'NEEDS_ATTENTION', err.message);
            }
            return sendJson(res, 400, { ok: false, error: err.message || 'Không thể quét danh sách nhóm' });
          }
        }
      }

      // Groups
      if (method === 'POST' && pathname === '/api/groups') {
        const body = await readBody(req);
        if (!body.accountId || !store.getAccount(body.accountId)) {
          return sendJson(res, 400, { error: 'Vui lòng chọn tài khoản hợp lệ cho nhóm này' });
        }
        const created = store.addGroup(body);
        if (!created) return sendJson(res, 400, { error: 'Link nhóm Facebook không hợp lệ' });
        return sendJson(res, 201, created);
      }
      if (method === 'POST' && pathname === '/api/groups/bulk') {
        const body = await readBody(req);
        if (!body.accountId || !store.getAccount(body.accountId)) {
          return sendJson(res, 400, { error: 'Vui lòng chọn tài khoản hợp lệ trước khi thêm nhóm' });
        }
        const entries = Array.isArray(body.items) && body.items.length > 0 ? body.items : parseBulkGroupUrls(body.rawText || '');
        const added = store.addGroupsBulk(entries, body.accountId);
        return sendJson(res, 201, { added, totalParsed: entries.length });
      }
      const grpMatch = pathname.match(/^\/api\/groups\/([^/]+)$/);
      if (grpMatch) {
        const id = grpMatch[1];
        if (method === 'PUT') return sendJson(res, 200, store.updateGroup(id, await readBody(req)));
        if (method === 'DELETE') return sendJson(res, 200, { ok: store.deleteGroup(id) });
      }

      // Media upload & serving
      if (method === 'POST' && pathname === '/api/media/upload') {
        const body = await readBody(req, 15 * 1_048_576);
        const match = String(body.dataUrl || '').match(DATA_URL_IMAGE_RE);
        if (!match) {
          return sendJson(res, 400, { error: 'Chỉ hỗ trợ file ảnh PNG, JPG, WEBP hoặc GIF.' });
        }
        const rawExt = match[1].toLowerCase();
        const ext = rawExt === 'jpeg' ? 'jpg' : rawExt;
        const buf = Buffer.from(match[2].replace(/\s+/g, ''), 'base64');
        if (buf.length === 0 || buf.length > 10 * 1_048_576) {
          return sendJson(res, 400, { error: 'Ảnh vượt quá giới hạn 10MB hoặc file rỗng.' });
        }
        const filename = `img_${crypto.randomUUID().slice(0, 12)}.${ext}`;
        await fs.mkdir(store.mediaDir, { recursive: true });
        await fs.writeFile(path.join(store.mediaDir, filename), buf);
        return sendJson(res, 201, { filename, url: `/api/media/${filename}` });
      }
      const mediaMatch = pathname.match(/^\/api\/media\/([^/]+)$/);
      if (mediaMatch) {
        const rawName = decodeURIComponent(mediaMatch[1]);
        if (!/^[a-zA-Z0-9._-]+$/.test(rawName) || rawName.includes('..') || rawName.includes('/') || rawName.includes('\\')) {
          return sendJson(res, 400, { error: 'Tên file không hợp lệ' });
        }
        const filePath = path.resolve(store.mediaDir, rawName);
        if (!filePath.startsWith(path.resolve(store.mediaDir))) {
          return sendJson(res, 400, { error: 'Đường dẫn không hợp lệ' });
        }
        if (method === 'GET') {
          try {
            const content = await fs.readFile(filePath);
            const ext = path.extname(filePath).toLowerCase();
            res.writeHead(200, {
              'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
              'Cache-Control': 'public, max-age=3600',
            });
            return res.end(content);
          } catch {
            return sendJson(res, 404, { error: 'Không tìm thấy ảnh' });
          }
        }
        if (method === 'DELETE') {
          await fs.unlink(filePath).catch(() => {});
          return sendJson(res, 200, { ok: true });
        }
      }

      // Templates
      if (method === 'POST' && pathname === '/api/templates/preview') {
        const body = await readBody(req);
        return sendJson(res, 200, { rendered: renderSpintax(body.text || '') });
      }
      if (method === 'POST' && pathname === '/api/templates') {
        const body = await readBody(req);
        const hasText = Boolean(String(body.text || '').trim());
        const hasImages = Array.isArray(body.images) && body.images.length > 0;
        if (!body.type || (!hasText && !hasImages)) {
          return sendJson(res, 400, { error: 'Vui lòng nhập nội dung chữ hoặc chọn ít nhất 1 ảnh' });
        }
        return sendJson(res, 201, store.addTemplate(body));
      }
      const tplMatch = pathname.match(/^\/api\/templates\/([^/]+)$/);
      if (tplMatch) {
        const id = tplMatch[1];
        if (method === 'PUT') return sendJson(res, 200, store.updateTemplate(id, await readBody(req)));
        if (method === 'DELETE') return sendJson(res, 200, { ok: store.deleteTemplate(id) });
      }

      // Posts
      if (method === 'POST' && pathname === '/api/posts') {
        const body = await readBody(req);
        if (!body.postUrl || !body.accountId) return sendJson(res, 400, { error: 'Thiếu tài khoản hoặc link bài viết' });
        const groupUrl = normalizeGroupUrl(body.postUrl) || '';
        const matchedGroup = store.listGroups().find((g) => g.url === groupUrl && g.accountId === body.accountId);
        const created = store.addPost({
          accountId: body.accountId,
          groupId: matchedGroup?.id || body.groupId || '',
          groupUrl,
          groupName: matchedGroup?.name || body.groupName || groupUrl.split('/groups/')[1] || 'Bài thêm tay',
          postUrl: body.postUrl.trim(),
          contentSnippet: body.contentSnippet || 'Bài viết thêm thủ công',
          status: 'TRACKED',
        });
        return sendJson(res, 201, created);
      }
      const postMatch = pathname.match(/^\/api\/posts\/([^/]+)$/);
      if (postMatch) {
        const id = postMatch[1];
        if (method === 'PUT') return sendJson(res, 200, store.updatePost(id, await readBody(req)));
        if (method === 'DELETE') return sendJson(res, 200, { ok: store.deletePost(id) });
      }

      // Comment history
      if (method === 'GET' && pathname === '/api/comments') {
        return sendJson(res, 200, { comments: store.listCommentRecords(500) });
      }
      const cmtMatch = pathname.match(/^\/api\/comments\/([^/]+)$/);
      if (cmtMatch && method === 'DELETE') {
        return sendJson(res, 200, { ok: store.deleteCommentRecord(cmtMatch[1]) });
      }

      // Settings & manual actions
      if (method === 'PUT' && pathname === '/api/settings') {
        return sendJson(res, 200, store.updateSettings(await readBody(req)));
      }
      if (method === 'POST' && pathname === '/api/actions/toggle-pause') {
        const next = !store.getSettings().masterPaused;
        queue.setMasterPaused(next);
        store.addLog({ level: 'info', message: next ? 'Đã tạm dừng toàn bộ hệ thống.' : 'Đã tiếp tục chạy tự động.' });
        return sendJson(res, 200, { masterPaused: next });
      }
      if (method === 'POST' && pathname === '/api/actions/post-now') {
        const body = await readBody(req).catch(() => ({}));
        const slot = body.slot || `manual-${Date.now()}`;
        workflows.runDailyPostSlot(slot, { manual: true, accountId: body.accountId || null }).catch(() => {});
        return sendJson(res, 202, { ok: true });
      }
      if (method === 'POST' && pathname === '/api/actions/scan-comments') {
        workflows.runNotificationAndReplyScan({ manual: true, includeFallback: true }).catch(() => {});
        return sendJson(res, 202, { ok: true });
      }
      if (method === 'POST' && pathname === '/api/actions/bump-now') {
        workflows.runAutoBump({ manual: true }).catch(() => {});
        return sendJson(res, 202, { ok: true });
      }
      if (method === 'POST' && pathname === '/api/actions/cross-comment-now') {
        const body = await readBody(req).catch(() => ({}));
        workflows.runCrossComment({ manual: true, targetDate: body.targetDate || '' }).catch(() => {});
        return sendJson(res, 202, { ok: true });
      }

      // Static files
      if (method === 'GET' && !pathname.startsWith('/api/')) {
        const rel = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
        const safePath = path.resolve(publicDir, rel);
        if (!safePath.startsWith(path.resolve(publicDir))) {
          res.writeHead(403);
          return res.end('Forbidden');
        }
        try {
          const content = await fs.readFile(safePath);
          const ext = path.extname(safePath);
          res.writeHead(200, { 'Content-Type': MIME_TYPES[ext] || 'application/octet-stream' });
          return res.end(content);
        } catch {
          res.writeHead(404);
          return res.end('Not found');
        }
      }

      sendJson(res, 404, { error: 'Không tìm thấy endpoint' });
    } catch (err) {
      sendJson(res, 500, { error: err.message || 'Lỗi máy chủ' });
    }
  });

  server.on('close', () => {
    for (const res of sseClients) res.end();
    sseClients.clear();
  });

  return server;
}
