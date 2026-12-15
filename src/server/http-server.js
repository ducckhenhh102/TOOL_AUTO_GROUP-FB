import fs from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { getLocalDateKey, normalizeGroupUrl, parseBulkGroupUrls } from '../core/normalize.js';
import { renderSpintax } from '../core/spintax.js';

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
};

function sendJson(res, status, data) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(data));
}

async function readBody(req) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > 1_048_576) throw new Error('Payload quá lớn (> 1MB)');
    chunks.push(chunk);
  }
  const text = Buffer.concat(chunks).toString('utf8').trim();
  return text ? JSON.parse(text) : {};
}

/**
 * Creates the local REST + SSE + static dashboard HTTP server.
 */
export function createHttpServer({ store, browserManager, adapter, queue, workflows, realtimeWatcher, publicDir }) {
  const sseClients = new Set();

  const broadcast = (event, payload) => {
    const data = `event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`;
    for (const res of sseClients) {
      res.write(data);
    }
  };

  store.on('log', (entry) => broadcast('log', entry));
  store.on('state', () => broadcast('state', buildStatePayload()));

  function buildStatePayload() {
    const snap = store.getSnapshot();
    const today = getLocalDateKey();
    return {
      ...snap,
      today,
      accounts: snap.accounts.map((a) => ({
        ...a,
        busy: queue.isBusy(a.id),
        manualLogin: browserManager.isManualLoginActive(a.id),
        realtimeListening: realtimeWatcher ? realtimeWatcher.isListening(a.id) : false,
        todayStats: store.getDailyStats(a.id, today),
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
        const acc = store.upsertAccount({ name: body.name || 'Tài khoản Facebook' });
        return sendJson(res, 201, acc);
      }

      const accMatch = pathname.match(/^\/api\/accounts\/([^/]+)(?:\/(.+))?$/);
      if (accMatch) {
        const [, id, sub] = accMatch;
        if (!sub && method === 'PUT') {
          const body = await readBody(req);
          return sendJson(res, 200, store.upsertAccount({ id, ...body }));
        }
        if (!sub && method === 'DELETE') {
          queue.clearAccount(id);
          return sendJson(res, 200, { ok: store.deleteAccount(id) });
        }
        if (sub === 'login/open' && method === 'POST') {
          queue.clearAccount(id);
          await browserManager.openManualLogin(id, () => broadcast('state', buildStatePayload()));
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
            return sendJson(res, 200, { ok: true, account: updated });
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
            return sendJson(res, 200, { ok: true, account: updated });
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
            const existingUrls = new Set(
              store
                .listGroups()
                .filter((g) => g.accountId === id)
                .map((g) => g.url)
            );
            const groups = scanned.map((g) => ({ ...g, alreadyAdded: existingUrls.has(g.url) }));
            store.addLog({ level: 'info', accountId: id, message: `Đã quét được ${groups.length} nhóm Facebook đã tham gia.` });
            return sendJson(res, 200, { ok: true, groups });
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
        const created = store.addGroup(body);
        if (!created) return sendJson(res, 400, { error: 'Link nhóm Facebook không hợp lệ' });
        return sendJson(res, 201, created);
      }
      if (method === 'POST' && pathname === '/api/groups/bulk') {
        const body = await readBody(req);
        const entries = Array.isArray(body.items) && body.items.length > 0 ? body.items : parseBulkGroupUrls(body.rawText || '');
        const added = store.addGroupsBulk(entries, body.accountId || '');
        return sendJson(res, 201, { added, totalParsed: entries.length });
      }
      const grpMatch = pathname.match(/^\/api\/groups\/([^/]+)$/);
      if (grpMatch) {
        const id = grpMatch[1];
        if (method === 'PUT') return sendJson(res, 200, store.updateGroup(id, await readBody(req)));
        if (method === 'DELETE') return sendJson(res, 200, { ok: store.deleteGroup(id) });
      }

      // Templates
      if (method === 'POST' && pathname === '/api/templates/preview') {
        const body = await readBody(req);
        return sendJson(res, 200, { rendered: renderSpintax(body.text || '') });
      }
      if (method === 'POST' && pathname === '/api/templates') {
        const body = await readBody(req);
        if (!body.text || !body.type) return sendJson(res, 400, { error: 'Thiếu loại mẫu hoặc nội dung' });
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
        workflows.runDailyPostSlot(slot, { manual: true }).catch(() => {});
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
