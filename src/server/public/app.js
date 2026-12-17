let state = null;
let currentSlots = ['08:30', '14:00', '19:30'];
let scannedGroups = [];
let scannedSelected = new Set();
let draftTemplateImages = [];
let addingImageTemplateId = null;
const openProxyEditors = new Set();
const proxyDrafts = new Map();
const checkingIpIds = new Set();
const filterState = { groups: '', posts: '', logs: '' };

const STATUS_LABELS = {
  NOT_LOGGED_IN: ['Chưa đăng nhập', 'badge-muted'],
  READY: ['Sẵn sàng', 'badge-ready'],
  RUNNING: ['Đang chạy', 'badge-running'],
  PAUSED: ['Tạm dừng', 'badge-muted'],
  NEEDS_ATTENTION: ['Cần xử lý', 'badge-warn'],
};

const POST_STATUS_LABELS = {
  TRACKED: ['Đang theo dõi', 'badge-ready'],
  PENDING_APPROVAL: ['Chờ duyệt', 'badge-warn'],
  STOPPED: ['Ngừng theo dõi', 'badge-muted'],
};

function esc(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function safeHref(url) {
  const s = String(url ?? '').trim();
  return /^https?:\/\//i.test(s) ? esc(s) : '#';
}

function normalizeGroupUrlClient(rawUrl) {
  if (typeof rawUrl !== 'string') return '';
  const trimmed = rawUrl.trim();
  if (!trimmed) return '';
  try {
    const withProto = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
    const u = new URL(withProto);
    const host = u.hostname.toLowerCase();
    if (!['facebook.com', 'www.facebook.com', 'm.facebook.com', 'web.facebook.com', 'mbasic.facebook.com', 'fb.com', 'www.fb.com'].includes(host)) {
      return '';
    }
    const m = u.pathname.match(/^\/groups\/([^/?#]+)/i);
    return m && m[1] ? `https://www.facebook.com/groups/${m[1]}` : '';
  } catch {
    return '';
  }
}

function parseStrictPortClient(rawPort) {
  const str = String(rawPort ?? '').trim();
  if (!/^\d+$/.test(str)) return null;
  const port = Number(str);
  return Number.isInteger(port) && port >= 1 && port <= 65535 ? port : null;
}

function isValidHostClient(host) {
  if (!host || typeof host !== 'string') return false;
  if (/\s/.test(host) || /[/?#@]/.test(host)) return false;
  return true;
}

function parseHostPortClient(part) {
  const cleaned = part.replace(/\/+$/, '');
  if (!cleaned || /\s/.test(cleaned) || /[/?#@]/.test(cleaned)) return null;
  if (cleaned.startsWith('[')) {
    const m = cleaned.match(/^\[([^\]]+)\]:(\d+)$/);
    if (!m) return null;
    const port = parseStrictPortClient(m[2]);
    return port ? { host: m[1], port } : null;
  }
  const parts = cleaned.split(':');
  if (parts.length !== 2) return null;
  const [host, portStr] = parts;
  const port = parseStrictPortClient(portStr);
  return isValidHostClient(host) && port ? { host, port } : null;
}

function parseProxyClient(rawInput, defaultProtocol = 'http') {
  if (typeof rawInput !== 'string' || !rawInput.trim()) {
    return { ok: false, error: 'Vui lòng nhập chuỗi proxy (ví dụ: ip:port hoặc ip:port:user:pass).' };
  }
  const trimmed = rawInput.trim();
  let protocol = defaultProtocol === 'socks5' ? 'socks5' : 'http';
  let rest = trimmed;

  const schemeMatch = trimmed.match(/^([a-zA-Z][a-zA-Z0-9+.-]*):\/\/(.*)$/s);
  if (schemeMatch) {
    const scheme = schemeMatch[1].toLowerCase();
    if (scheme === 'http' || scheme === 'https') protocol = 'http';
    else if (scheme === 'socks5') protocol = 'socks5';
    else return { ok: false, error: 'Giao thức không hợp lệ (chỉ hỗ trợ HTTP hoặc SOCKS5).' };
    rest = schemeMatch[2];
  }
  if (!rest) return { ok: false, error: 'Thiếu địa chỉ host và cổng proxy.' };

  const colonParts = rest.split(':');
  if (
    colonParts.length >= 4 &&
    isValidHostClient(colonParts[0]) &&
    !colonParts[0].includes(':') &&
    parseStrictPortClient(colonParts[1]) &&
    !colonParts[2].includes('@')
  ) {
    return {
      ok: true,
      proxy: {
        protocol,
        host: colonParts[0].trim(),
        port: parseStrictPortClient(colonParts[1]),
        username: colonParts[2].trim(),
        password: colonParts.slice(3).join(':'),
      },
    };
  }

  const atIndex = rest.lastIndexOf('@');
  if (atIndex !== -1) {
    const authPart = rest.slice(0, atIndex);
    const hostPort = parseHostPortClient(rest.slice(atIndex + 1));
    if (!hostPort) return { ok: false, error: 'Host hoặc cổng proxy không hợp lệ (cổng 1–65535).' };
    const colonIdx = authPart.indexOf(':');
    return {
      ok: true,
      proxy: {
        protocol,
        host: hostPort.host,
        port: hostPort.port,
        username: (colonIdx === -1 ? authPart : authPart.slice(0, colonIdx)).trim(),
        password: colonIdx === -1 ? '' : authPart.slice(colonIdx + 1),
      },
    };
  }

  const hostPort = parseHostPortClient(rest);
  if (!hostPort) return { ok: false, error: 'Định dạng proxy không hợp lệ hoặc cổng ngoài phạm vi 1–65535.' };
  return {
    ok: true,
    proxy: { protocol, host: hostPort.host, port: hostPort.port, username: '', password: '' },
  };
}

function formatAccountNetworkInfo(account) {
  const net = account?.network || {};
  const mode = net.mode === 'proxy' ? 'proxy' : 'direct';
  const protocol = (net.protocol || 'http').toUpperCase();
  const hasEndpoint = mode === 'proxy' && Boolean(net.host) && Number(net.port) > 0;

  let modeLabel = 'IP mạng nhà';
  let modeClass = 'net-pill net-pill-direct';
  if (mode === 'proxy') {
    if (hasEndpoint) {
      modeLabel = `Proxy ${protocol} • ${net.host}:${net.port}`;
      modeClass = 'net-pill net-pill-proxy';
    } else {
      modeLabel = 'Proxy (Chưa cấu hình)';
      modeClass = 'net-pill net-pill-err';
    }
  }

  let ipLabel = 'Chưa kiểm tra IP';
  let ipClass = 'net-pill net-pill-muted';
  let ipTitle = '';
  if (net.lastCheckOk === true && net.lastCheckedIp) {
    ipLabel = `IP: ${net.lastCheckedIp}`;
    ipClass = 'net-pill net-pill-ok';
    ipTitle = net.lastCheckedAt ? `Kiểm tra lúc ${fmtTime(net.lastCheckedAt)}` : 'Đã xác minh IP đầu ra';
  } else if (net.lastCheckOk === false) {
    ipLabel = net.lastCheckError ? `Lỗi IP: ${net.lastCheckError}` : 'Lỗi kiểm tra IP';
    ipClass = 'net-pill net-pill-err';
    ipTitle = net.lastCheckedAt ? `Kiểm tra lúc ${fmtTime(net.lastCheckedAt)}` : '';
  }

  const viewportText =
    account?.viewport?.width && account?.viewport?.height
      ? `${account.viewport.width}×${account.viewport.height}`
      : '';
  const conflicts = Array.isArray(account?.networkConflicts) ? account.networkConflicts : [];

  return { mode, protocol, hasEndpoint, modeLabel, modeClass, ipLabel, ipClass, ipTitle, viewportText, conflicts };
}

function renderNetworkPillsHtml(info, { showViewport = false, showConflictPill = false } = {}) {
  return `
    <div class="net-row">
      <span class="${info.modeClass}">${esc(info.modeLabel)}</span>
      <span class="${info.ipClass}" ${info.ipTitle ? `title="${esc(info.ipTitle)}"` : ''}>${esc(info.ipLabel)}</span>
      ${showViewport && info.viewportText ? `<span class="net-pill net-pill-muted" title="Kích thước cửa sổ Chrome riêng">${esc(info.viewportText)}</span>` : ''}
      ${showConflictPill && info.conflicts.length > 0 ? '<span class="net-pill net-pill-err">⚠ Trùng/Lỗi IP</span>' : ''}
    </div>
  `;
}

function populateAccountFilter(selectId, currentVal) {
  const select = document.getElementById(selectId);
  if (!select) return '';
  const accounts = state?.accounts || [];
  const exists = Boolean(currentVal) && accounts.some((a) => a.id === currentVal);
  const nextVal = exists ? currentVal : '';
  select.innerHTML = [
    '<option value="">Tất cả tài khoản</option>',
    ...accounts.map((a) => `<option value="${esc(a.id)}">${esc(a.name)}</option>`),
  ].join('');
  select.value = nextVal;
  return nextVal;
}

function populateAccountSelect(selectId, fallbackOpt) {
  const select = document.getElementById(selectId);
  if (!select) return;
  const accounts = state?.accounts || [];
  const prev = select.value;
  if (accounts.length === 0) {
    select.innerHTML = fallbackOpt;
    return;
  }
  select.innerHTML = accounts.map((a) => `<option value="${esc(a.id)}">${esc(a.name)}</option>`).join('');
  if (prev && accounts.some((a) => a.id === prev)) {
    select.value = prev;
  }
}

function fmtTime(ts) {
  if (!ts) return '—';
  return new Date(ts).toLocaleString('vi-VN');
}

function showToast(msg) {
  const el = document.getElementById('toast');
  el.textContent = msg;
  el.classList.remove('hidden');
  clearTimeout(showToast._t);
  showToast._t = setTimeout(() => el.classList.add('hidden'), 3000);
}

async function api(url, method = 'GET', body) {
  const res = await fetch(url, {
    method,
    headers: body ? { 'Content-Type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || 'Lỗi kết nối');
  return data;
}

window.switchTab = (tabName) => {
  document.querySelectorAll('.nav-btn').forEach((b) => b.classList.toggle('active', b.dataset.tab === tabName));
  document.querySelectorAll('.tab-panel').forEach((p) => p.classList.toggle('active', p.id === `tab-${tabName}`));
};

document.getElementById('nav-tabs').addEventListener('click', (e) => {
  const btn = e.target.closest('.nav-btn');
  if (!btn) return;
  window.switchTab(btn.dataset.tab);
});

function renderAll() {
  if (!state) return;

  const paused = Boolean(state.settings.masterPaused);
  const pauseBtn = document.getElementById('btn-master-pause');
  pauseBtn.textContent = paused ? 'Tiếp tục chạy' : 'Tạm dừng toàn bộ';
  pauseBtn.className = `btn full ${paused ? 'btn-ok' : 'btn-warn'}`;

  const sysPill = document.getElementById('sidebar-sys-status');
  sysPill.innerHTML = paused
    ? '<span class="dot dot-paused"></span><span>Đang tạm dừng</span>'
    : '<span class="dot dot-ok"></span><span>Tự động đang bật</span>';

  document.getElementById('nav-count-accounts').textContent = state.accounts.length;
  document.getElementById('nav-count-groups').textContent = state.groups.length;
  document.getElementById('nav-count-templates').textContent = state.templates.length;
  document.getElementById('nav-count-posts').textContent = state.posts.filter((p) => p.status === 'TRACKED').length;

  renderOverview();
  renderAccounts();
  renderGroups();
  renderTemplates();
  renderPosts();
  renderSettings();
  renderLogs(state.logs || []);
}

function renderOverview() {
  const hasReadyAcc = state.accounts.some((a) => a.status === 'READY' || a.status === 'RUNNING');
  const hasGroups = state.groups.length > 0;
  const hasPostTpl = state.templates.some((t) => t.type === 'post' && t.enabled !== false);
  const hasReplyTpl = state.templates.some((t) => t.type === 'reply' && t.enabled !== false);
  const onboarding = document.getElementById('onboarding-banner');

  if (!hasReadyAcc || !hasGroups || !hasPostTpl || !hasReplyTpl) {
    onboarding.classList.remove('hidden');
    onboarding.innerHTML = `
      <strong>Thiết lập nhanh để bắt đầu chạy tự động:</strong>
      <div class="onboarding-steps">
        <div class="step-pill ${hasReadyAcc ? 'done' : ''}" onclick="switchTab('accounts')">${hasReadyAcc ? '✓' : '1.'} Đăng nhập nick Facebook</div>
        <div class="step-pill ${hasGroups ? 'done' : ''}" onclick="switchTab('groups')">${hasGroups ? '✓' : '2.'} Thêm 10–15 link nhóm</div>
        <div class="step-pill ${hasPostTpl && hasReplyTpl ? 'done' : ''}" onclick="switchTab('templates')">${hasPostTpl && hasReplyTpl ? '✓' : '3.'} Thêm mẫu bài đăng &amp; trả lời SĐT</div>
      </div>
    `;
  } else {
    onboarding.classList.add('hidden');
  }

  const totals = state.accounts.reduce(
    (acc, a) => {
      acc.posts += a.todayStats?.posts || 0;
      acc.replies += a.todayStats?.replies || 0;
      acc.bumps += a.todayStats?.bumps || 0;
      return acc;
    },
    { posts: 0, replies: 0, bumps: 0 }
  );
  const trackedCount = state.posts.filter((p) => p.status === 'TRACKED').length;

  document.getElementById('overview-stats').innerHTML = `
    <div class="stat-card"><div class="stat-label">Bài đã đăng hôm nay</div><div class="stat-value">${totals.posts}</div><div class="stat-sub">Lịch: ${esc((state.settings.dailyPostSlots || []).join(', ') || 'Chưa đặt')}</div></div>
    <div class="stat-card"><div class="stat-label">Khách đã trả lời hôm nay</div><div class="stat-value">${totals.replies}</div><div class="stat-sub">${state.settings.realtimeComments ? 'Chế độ Real-time đang bật' : `Quét mỗi ${state.settings.notificationScanIntervalMinutes || 1} phút`}</div></div>
    <div class="stat-card"><div class="stat-label">Bài cũ đã đẩy hôm nay</div><div class="stat-value">${totals.bumps}</div><div class="stat-sub">Trong ${state.settings.bumpWindowHours || 24} giờ gần nhất</div></div>
    <div class="stat-card"><div class="stat-label">Bài đang theo dõi</div><div class="stat-value">${trackedCount}</div><div class="stat-sub">Trên ${state.groups.filter((g) => g.enabled).length} nhóm đang bật</div></div>
  `;

  const s = state.settings;
  document.getElementById('overview-accounts').innerHTML =
    state.accounts.length === 0
      ? '<div class="card muted">Chưa có tài khoản nào. Hãy sang mục <b>Tài khoản</b> để thêm nick Facebook của bạn.</div>'
      : state.accounts
          .map((a) => {
            const [label, cls] = STATUS_LABELS[a.status] || ['Không rõ', 'badge-muted'];
            const info = formatAccountNetworkInfo(a);
            const pPct = Math.min(100, Math.round(((a.todayStats?.posts || 0) / (s.maxPostsPerDay || 45)) * 100));
            const rPct = Math.min(100, Math.round(((a.todayStats?.replies || 0) / (s.maxRepliesPerDay || 50)) * 100));
            const bPct = Math.min(100, Math.round(((a.todayStats?.bumps || 0) / (s.maxBumpsPerDay || 15)) * 100));
            return `
            <div class="card ${a.enabled === false ? 'card-disabled' : ''}">
              <div class="card-head">
                <div>
                  <strong>${esc(a.name)}</strong>
                  <div class="muted">${esc(a.fbProfileName || 'Chưa liên kết tên Facebook')} ${a.realtimeListening ? '• <span style="color:var(--ok);font-weight:600;">Real-time đang lắng nghe</span>' : ''}</div>
                </div>
                <div class="actions-row">
                  ${a.enabled === false ? '<span class="badge badge-muted">Đã tắt</span>' : ''}
                  <span class="badge ${cls}">${label}</span>
                </div>
              </div>
              ${renderNetworkPillsHtml(info, { showConflictPill: true })}
              ${
                info.conflicts.length > 0
                  ? `<p class="net-warn-line">⚠ ${esc(info.conflicts[0].message)}${info.conflicts.length > 1 ? ` (+${info.conflicts.length - 1} cảnh báo)` : ''}</p>`
                  : ''
              }
              ${a.statusNote ? `<p class="muted" style="color:var(--danger);margin-bottom:8px;">${esc(a.statusNote)}</p>` : ''}
              <div class="quota-row">
                <div class="quota-item"><span class="quota-label">Đăng bài</span><div class="quota-bar"><div class="quota-fill" style="width:${pPct}%"></div></div><span class="quota-num">${a.todayStats?.posts || 0}/${s.maxPostsPerDay || 45}</span></div>
                <div class="quota-item"><span class="quota-label">Trả lời</span><div class="quota-bar"><div class="quota-fill ok" style="width:${rPct}%"></div></div><span class="quota-num">${a.todayStats?.replies || 0}/${s.maxRepliesPerDay || 50}</span></div>
                <div class="quota-item"><span class="quota-label">Đẩy bài</span><div class="quota-bar"><div class="quota-fill warn" style="width:${bPct}%"></div></div><span class="quota-num">${a.todayStats?.bumps || 0}/${s.maxBumpsPerDay || 15}</span></div>
              </div>
            </div>`;
          })
          .join('');
}

function getOrInitProxyDraft(account) {
  if (proxyDrafts.has(account.id)) return proxyDrafts.get(account.id);
  const net = account.network || {};
  const draft = {
    mode: net.mode === 'proxy' ? 'proxy' : 'direct',
    protocol: net.protocol === 'socks5' ? 'socks5' : 'http',
    rawProxy: '',
    host: net.host || '',
    port: net.port ? String(net.port) : '',
    username: net.username || '',
    password: '',
    keepPassword: Boolean(net.hasPassword),
    rawDirty: false,
    rawHint: '',
  };
  proxyDrafts.set(account.id, draft);
  return draft;
}

function renderProxyEditorHtml(account, draft) {
  const net = account.network || {};
  const id = account.id;
  const passPlaceholder = net.hasPassword
    ? 'Đã lưu mật khẩu (để trống nếu giữ nguyên)'
    : 'Mật khẩu (tùy chọn)';
  return `
    <div class="proxy-editor" data-proxy-editor="${esc(id)}">
      <div class="field">
        <label for="proxy-mode-${esc(id)}">Chế độ mạng</label>
        <select id="proxy-mode-${esc(id)}" data-acc-id="${esc(id)}" data-field="mode">
          <option value="direct" ${draft.mode === 'direct' ? 'selected' : ''}>IP mạng nhà (Trực tiếp)</option>
          <option value="proxy" ${draft.mode === 'proxy' ? 'selected' : ''}>Proxy riêng</option>
        </select>
      </div>
      <div id="proxy-fields-${esc(id)}" class="proxy-fields ${draft.mode === 'proxy' ? '' : 'hidden'}">
        <div class="field">
          <label for="proxy-raw-${esc(id)}">Dán nhanh chuỗi Proxy</label>
          <div class="inline-form">
            <input type="text" id="proxy-raw-${esc(id)}" data-acc-id="${esc(id)}" data-field="rawProxy" placeholder="Dán nhanh: ip:port hoặc ip:port:user:pass hoặc socks5://user:pass@ip:port" autocomplete="off" />
            <button type="button" class="btn btn-outline btn-sm" data-id="${esc(id)}" onclick="applyRawProxyDraft(this.dataset.id)">Tách vào các ô</button>
          </div>
          <span class="help-text" id="proxy-raw-hint-${esc(id)}">${esc(draft.rawHint || 'Tự động điền vào các ô bên dưới khi dán đúng định dạng.')}</span>
        </div>
        <div class="proxy-grid">
          <div class="field">
            <label for="proxy-protocol-${esc(id)}">Giao thức</label>
            <select id="proxy-protocol-${esc(id)}" data-acc-id="${esc(id)}" data-field="protocol">
              <option value="http" ${draft.protocol === 'http' ? 'selected' : ''}>HTTP</option>
              <option value="socks5" ${draft.protocol === 'socks5' ? 'selected' : ''}>SOCKS5</option>
            </select>
          </div>
          <div class="field">
            <label for="proxy-port-${esc(id)}">Cổng (Port)</label>
            <input type="number" id="proxy-port-${esc(id)}" data-acc-id="${esc(id)}" data-field="port" min="1" max="65535" placeholder="8080" />
          </div>
          <div class="field proxy-col-span">
            <label for="proxy-host-${esc(id)}">Địa chỉ máy chủ (Host / IP)</label>
            <input type="text" id="proxy-host-${esc(id)}" data-acc-id="${esc(id)}" data-field="host" placeholder="103.1.2.3 hoặc proxy.example.com" autocomplete="off" />
          </div>
          <div class="field">
            <label for="proxy-user-${esc(id)}">Tên đăng nhập</label>
            <input type="text" id="proxy-user-${esc(id)}" data-acc-id="${esc(id)}" data-field="username" placeholder="Tùy chọn" autocomplete="off" />
          </div>
          <div class="field">
            <label for="proxy-pass-${esc(id)}">Mật khẩu</label>
            <input type="password" id="proxy-pass-${esc(id)}" data-acc-id="${esc(id)}" data-field="password" placeholder="${esc(passPlaceholder)}" autocomplete="new-password" />
          </div>
        </div>
      </div>
      <div class="actions-row">
        <button type="button" class="btn btn-primary btn-sm" data-id="${esc(id)}" onclick="saveAccountNetwork(this.dataset.id)">Lưu cấu hình mạng</button>
        <button type="button" class="btn btn-outline btn-sm" data-id="${esc(id)}" onclick="closeProxyEditor(this.dataset.id)">Đóng</button>
      </div>
    </div>
  `;
}

function syncDraftDomFields(id, draft) {
  const map = [
    [`proxy-mode-${id}`, draft.mode],
    [`proxy-protocol-${id}`, draft.protocol],
    [`proxy-raw-${id}`, draft.rawProxy],
    [`proxy-host-${id}`, draft.host],
    [`proxy-port-${id}`, draft.port],
    [`proxy-user-${id}`, draft.username],
    [`proxy-pass-${id}`, draft.password],
  ];
  for (const [elId, val] of map) {
    const fieldEl = document.getElementById(elId);
    if (fieldEl && fieldEl.value !== String(val ?? '')) {
      fieldEl.value = String(val ?? '');
    }
  }
  const fieldsBox = document.getElementById(`proxy-fields-${id}`);
  if (fieldsBox) {
    fieldsBox.classList.toggle('hidden', draft.mode !== 'proxy');
  }
}

function renderAccounts() {
  const el = document.getElementById('accounts-list');
  const existingIds = new Set(state.accounts.map((a) => a.id));
  for (const id of [...openProxyEditors]) {
    if (!existingIds.has(id)) {
      openProxyEditors.delete(id);
      proxyDrafts.delete(id);
    }
  }

  const active = document.activeElement;
  let focusInfo = null;
  if (active && el.contains(active) && active.id) {
    focusInfo = { id: active.id };
    try {
      if (typeof active.selectionStart === 'number') {
        focusInfo.start = active.selectionStart;
        focusInfo.end = active.selectionEnd;
      }
    } catch {
      // ignore inputs without text selection
    }
  }

  if (state.accounts.length === 0) {
    el.innerHTML = '<div class="card muted">Chưa có tài khoản Facebook nào.</div>';
  } else {
    el.innerHTML = state.accounts
      .map((a) => {
        const [label, cls] = STATUS_LABELS[a.status] || ['Không rõ', 'badge-muted'];
        const info = formatAccountNetworkInfo(a);
        const isEditorOpen = openProxyEditors.has(a.id);
        const isCheckingIp = checkingIpIds.has(a.id);
        const draft = isEditorOpen ? getOrInitProxyDraft(a) : null;
        return `
        <div class="card ${a.enabled === false ? 'card-disabled' : ''}">
          <div class="card-head">
            <div>
              <strong>${esc(a.name)}</strong>
              <div class="muted">${esc(a.fbProfileName || '')} ${a.fbProfileUrl ? `• <a href="${safeHref(a.fbProfileUrl)}" target="_blank" rel="noopener noreferrer">Trang cá nhân</a>` : ''}</div>
            </div>
            <div class="actions-row">
              ${a.enabled === false ? '<span class="badge badge-muted">Đã tắt</span>' : ''}
              <span class="badge ${cls}">${label}</span>
            </div>
          </div>
          ${renderNetworkPillsHtml(info, { showViewport: true })}
          ${
            info.conflicts.length > 0
              ? `<div class="conflict-box">
                  <strong>Cảnh báo xung đột mạng / IP:</strong>
                  <ul>${info.conflicts.map((c) => `<li>${esc(c.message)}</li>`).join('')}</ul>
                </div>`
              : ''
          }
          ${a.statusNote ? `<p class="muted" style="color:var(--danger);margin-bottom:10px;">${esc(a.statusNote)}</p>` : ''}
          <div class="actions-row">
            <button class="btn btn-primary btn-sm" data-id="${esc(a.id)}" onclick="accAction(this.dataset.id, 'login/open')">Mở Chrome đăng nhập</button>
            <button class="btn btn-ok btn-sm" data-id="${esc(a.id)}" onclick="accAction(this.dataset.id, 'login/finish')">Xác nhận đã đăng nhập</button>
            <button class="btn btn-outline btn-sm" data-id="${esc(a.id)}" onclick="accAction(this.dataset.id, 'check')">Kiểm tra</button>
            ${a.status === 'NEEDS_ATTENTION' || a.status === 'PAUSED' ? `<button class="btn btn-warn btn-sm" data-id="${esc(a.id)}" onclick="accAction(this.dataset.id, 'resume')">Tiếp tục</button>` : ''}
            <button class="btn btn-outline btn-sm" data-id="${esc(a.id)}" onclick="checkAccountIpUi(this.dataset.id)" ${isCheckingIp ? 'disabled' : ''}>${isCheckingIp ? 'Đang kiểm tra IP...' : 'Kiểm tra IP'}</button>
            <button class="btn btn-outline btn-sm" data-id="${esc(a.id)}" onclick="toggleProxyEditor(this.dataset.id)">${isEditorOpen ? 'Ẩn cấu hình mạng' : 'Cấu hình Proxy / IP'}</button>
            <button class="btn btn-outline btn-sm" data-id="${esc(a.id)}" data-next="${a.enabled !== false ? '0' : '1'}" onclick="toggleAccountEnabled(this.dataset.id, this.dataset.next === '1')">${a.enabled !== false ? 'Tắt nick' : 'Bật nick'}</button>
            <button class="btn btn-danger btn-sm" data-id="${esc(a.id)}" onclick="deleteAccount(this.dataset.id)">Xóa</button>
          </div>
          ${isEditorOpen ? renderProxyEditorHtml(a, draft) : ''}
        </div>`;
      })
      .join('');

    for (const id of openProxyEditors) {
      const draft = proxyDrafts.get(id);
      if (draft) syncDraftDomFields(id, draft);
    }

    if (focusInfo) {
      const nextActive = document.getElementById(focusInfo.id);
      if (nextActive) {
        nextActive.focus();
        if (typeof focusInfo.start === 'number') {
          try {
            nextActive.setSelectionRange(focusInfo.start, focusInfo.end);
          } catch {
            // ignore
          }
        }
      }
    }
  }

  const fallbackOpt = '<option value="">-- Thêm tài khoản trước --</option>';
  populateAccountSelect('scan-group-account', fallbackOpt);
  populateAccountSelect('bulk-group-account', fallbackOpt);
  populateAccountSelect('manual-post-account', fallbackOpt);
}

function renderGroups() {
  filterState.groups = populateAccountFilter('groups-filter-account', filterState.groups);
  const accMap = new Map(state.accounts.map((a) => [a.id, a.name]));
  const dupSet = new Set(state.duplicateGroupUrls || []);
  const filtered = filterState.groups
    ? state.groups.filter((g) => g.accountId === filterState.groups)
    : state.groups;

  const countHint = document.getElementById('groups-count-hint');
  if (countHint) {
    countHint.textContent = state.groups.length
      ? `Hiển thị ${filtered.length}/${state.groups.length} nhóm`
      : '';
  }
  const dupHint = document.getElementById('groups-dup-hint');
  if (dupHint) {
    if (dupSet.size > 0) {
      dupHint.textContent = `⚠ Có ${dupSet.size} nhóm đang bật bị trùng ở nhiều tài khoản`;
      dupHint.classList.remove('hidden');
    } else {
      dupHint.textContent = '';
      dupHint.classList.add('hidden');
    }
  }

  const tbody = document.getElementById('groups-tbody');
  if (filtered.length === 0) {
    const emptyMsg =
      state.groups.length === 0
        ? 'Chưa có nhóm nào. Hãy dán link nhóm ở phía trên.'
        : 'Không có nhóm nào thuộc tài khoản đang chọn.';
    tbody.innerHTML = `<tr><td colspan="5" class="muted">${emptyMsg}</td></tr>`;
    return;
  }
  tbody.innerHTML = filtered
    .map((g) => {
      const normUrl = normalizeGroupUrlClient(g.url);
      const isDup = g.enabled !== false && (dupSet.has(g.url) || (normUrl && dupSet.has(normUrl)));
      return `
    <tr>
      <td>
        <a href="${safeHref(g.url)}" target="_blank" rel="noopener noreferrer"><strong>${esc(g.name || g.url)}</strong></a>
        <div class="muted">${esc(g.url)}</div>
        ${isDup ? '<span class="badge-dup">⚠ Trùng nhóm với nick khác</span>' : ''}
      </td>
      <td>${esc(accMap.get(g.accountId) || 'Chưa gán')}</td>
      <td>${fmtTime(g.lastPostedAt)}</td>
      <td><span class="badge ${g.enabled ? 'badge-ready' : 'badge-muted'}">${g.enabled ? 'Đang bật' : 'Đã tắt'}</span></td>
      <td>
        <div class="actions-row">
          <button class="btn btn-outline btn-sm" data-id="${esc(g.id)}" data-next="${!g.enabled ? '1' : '0'}" onclick="toggleGroup(this.dataset.id, this.dataset.next === '1')">${g.enabled ? 'Tắt' : 'Bật'}</button>
          <button class="btn btn-danger btn-sm" data-id="${esc(g.id)}" onclick="deleteGroup(this.dataset.id)">Xóa</button>
        </div>
      </td>
    </tr>`;
    })
    .join('');
}

function renderTemplates() {
  const sections = [
    ['post', 'Mẫu bài đăng (chữ / ảnh)'],
    ['reply', 'Mẫu trả lời bình luận khách (SĐT / ảnh)'],
    ['bump', 'Mẫu bình luận đẩy bài cũ (chữ / ảnh)'],
  ];
  document.getElementById('templates-sections').innerHTML = sections
    .map(([type, title]) => {
      const items = state.templates.filter((t) => t.type === type);
      return `
      <div class="card">
        <div class="card-head">
          <h2>${title}</h2>
          <span class="badge badge-muted">${items.length} mẫu</span>
        </div>
        ${
          items.length === 0
            ? '<p class="muted">Chưa có mẫu nào.</p>'
            : items
                .map((t) => {
                  const imgs = Array.isArray(t.images) ? t.images : [];
                  const thumbsHtml =
                    imgs.length > 0
                      ? `<div class="thumb-grid">${imgs
                          .map(
                            (img) => `
                          <div class="thumb-item">
                            <img src="/api/media/${encodeURIComponent(img)}" alt="Ảnh đính kèm" />
                            <button type="button" class="thumb-remove" data-id="${esc(t.id)}" data-img="${esc(img)}" onclick="removeTemplateImage(this.dataset.id, this.dataset.img)" title="Gỡ ảnh">×</button>
                          </div>`
                          )
                          .join('')}</div>`
                      : '';
                  return `
              <div style="border-top:1px solid var(--border); padding:12px 0; display:flex; justify-content:space-between; align-items:flex-start; gap:14px;">
                <div style="flex:1; min-width:0;">
                  <div style="white-space:pre-wrap;">${t.text ? esc(t.text) : '<span class="muted">(Chỉ gửi ảnh)</span>'}</div>
                  ${thumbsHtml}
                </div>
                <div class="actions-row">
                  <button class="btn btn-outline btn-sm" data-id="${esc(t.id)}" onclick="pickImageForExistingTemplate(this.dataset.id)">+ Thêm ảnh</button>
                  <button class="btn btn-outline btn-sm" data-id="${esc(t.id)}" data-next="${!t.enabled ? '1' : '0'}" onclick="toggleTemplate(this.dataset.id, this.dataset.next === '1')">${t.enabled ? 'Đang bật' : 'Đang tắt'}</button>
                  <button class="btn btn-danger btn-sm" data-id="${esc(t.id)}" onclick="deleteTemplate(this.dataset.id)">Xóa</button>
                </div>
              </div>`;
                })
                .join('')
        }
      </div>`;
    })
    .join('');
}

function renderPosts() {
  filterState.posts = populateAccountFilter('posts-filter-account', filterState.posts);
  const accMap = new Map(state.accounts.map((a) => [a.id, a.name]));
  const filtered = filterState.posts
    ? state.posts.filter((p) => p.accountId === filterState.posts)
    : state.posts;

  const countHint = document.getElementById('posts-count-hint');
  if (countHint) {
    countHint.textContent = state.posts.length
      ? `Hiển thị ${filtered.length}/${state.posts.length} bài viết`
      : '';
  }

  const tbody = document.getElementById('posts-tbody');
  if (filtered.length === 0) {
    const emptyMsg =
      state.posts.length === 0
        ? 'Chưa có bài viết nào được ghi nhận.'
        : 'Không có bài viết nào thuộc tài khoản đang chọn.';
    tbody.innerHTML = `<tr><td colspan="7" class="muted">${emptyMsg}</td></tr>`;
    return;
  }
  tbody.innerHTML = filtered
    .map((p) => {
      const [label, cls] = POST_STATUS_LABELS[p.status] || ['Không rõ', 'badge-muted'];
      const accName = accMap.get(p.accountId) || 'Không rõ';
      const nextStatus = p.status === 'STOPPED' ? 'TRACKED' : 'STOPPED';
      return `
      <tr>
        <td>
          <strong>${esc(p.groupName || 'Nhóm Facebook')}</strong>
          <div class="muted">${esc(p.contentSnippet || '')}</div>
          ${p.postUrl ? `<a href="${safeHref(p.postUrl)}" target="_blank" rel="noopener noreferrer">Mở bài viết ↗</a>` : '<span class="muted">Chưa có link công khai</span>'}
        </td>
        <td><span class="acc-pill">${esc(accName)}</span></td>
        <td><span class="badge ${cls}">${label}</span></td>
        <td><strong>${p.replyCount || 0}</strong></td>
        <td><strong>${p.bumpCount || 0}</strong> / ${state.settings.maxBumpsPerPost || 1}</td>
        <td>
          <button class="btn btn-outline btn-sm" data-id="${esc(p.id)}" data-next="${!p.bumpEnabled ? '1' : '0'}" onclick="togglePostBump(this.dataset.id, this.dataset.next === '1')">${p.bumpEnabled ? 'Đang bật' : 'Đã tắt'}</button>
        </td>
        <td>
          <div class="actions-row">
            ${p.status === 'PENDING_APPROVAL' ? `<button class="btn btn-primary btn-sm" data-id="${esc(p.id)}" onclick="promptApprovePost(this.dataset.id)">Nhập link</button>` : ''}
            <button class="btn btn-outline btn-sm" data-id="${esc(p.id)}" data-status="${esc(nextStatus)}" onclick="togglePostStatus(this.dataset.id, this.dataset.status)">${p.status === 'STOPPED' ? 'Theo dõi lại' : 'Ngừng'}</button>
            <button class="btn btn-danger btn-sm" data-id="${esc(p.id)}" onclick="deletePost(this.dataset.id)">Xóa</button>
          </div>
        </td>
      </tr>`;
    })
    .join('');
}

function renderSlotChips() {
  const container = document.getElementById('slot-chips');
  if (!currentSlots.length) {
    container.innerHTML = '<span class="muted">Chưa có khung giờ nào — hãy thêm khung giờ bên dưới.</span>';
  } else {
    container.innerHTML = currentSlots
      .map(
        (slot) =>
          `<span class="slot-chip">${esc(slot)}<button type="button" data-slot="${esc(slot)}" onclick="removeSlot(this.dataset.slot)" title="Xóa khung giờ">×</button></span>`
      )
      .join('');
  }
  document.getElementById('set-slots').value = currentSlots.join(', ');
}

window.removeSlot = (slot) => {
  currentSlots = currentSlots.filter((s) => s !== slot);
  renderSlotChips();
};

document.getElementById('btn-add-slot').onclick = () => {
  const val = document.getElementById('slot-new-time').value;
  if (!/^\d{2}:\d{2}$/.test(val)) return;
  if (!currentSlots.includes(val)) {
    currentSlots = [...currentSlots, val].sort();
    renderSlotChips();
  }
};

function renderSettings() {
  if (renderSettings._loaded) return;
  renderSettings._loaded = true;
  const s = state.settings;
  currentSlots = Array.isArray(s.dailyPostSlots) ? [...s.dailyPostSlots] : ['08:30', '14:00', '19:30'];
  renderSlotChips();
  document.getElementById('set-jitter').value = s.slotJitterMinutes ?? 10;
  document.getElementById('set-active-start').value = s.activeHoursStart || '07:00';
  document.getElementById('set-active-end').value = s.activeHoursEnd || '22:00';
  document.getElementById('set-realtime').checked = s.realtimeComments !== false;
  document.getElementById('set-scan-interval').value = s.notificationScanIntervalMinutes ?? 1;
  document.getElementById('set-bump-window').value = s.bumpWindowHours ?? 24;
  document.getElementById('set-bump-idle').value = s.bumpIdleHours ?? 6;
  document.getElementById('set-max-bumps-post').value = s.maxBumpsPerPost ?? 1;
  document.getElementById('set-post-min').value = s.postDelayMinSec ?? 90;
  document.getElementById('set-post-max').value = s.postDelayMaxSec ?? 240;
  document.getElementById('set-cmt-min').value = s.commentDelayMinSec ?? 15;
  document.getElementById('set-cmt-max').value = s.commentDelayMaxSec ?? 45;
  document.getElementById('set-stagger-min').value = s.accountStaggerMinSec ?? 30;
  document.getElementById('set-stagger-max').value = s.accountStaggerMaxSec ?? 90;
  document.getElementById('set-strict-ip').checked = s.strictIpIsolation !== false;
  document.getElementById('set-limit-posts').value = s.maxPostsPerDay ?? 45;
  document.getElementById('set-limit-replies').value = s.maxRepliesPerDay ?? 50;
  document.getElementById('set-limit-bumps').value = s.maxBumpsPerDay ?? 15;
  document.getElementById('set-headless').checked = Boolean(s.headless);
}

// Presets
document.getElementById('preset-safe').onclick = () => {
  currentSlots = ['08:30', '19:30'];
  renderSlotChips();
  document.getElementById('set-jitter').value = 12;
  document.getElementById('set-scan-interval').value = 15;
  document.getElementById('set-post-min').value = 120;
  document.getElementById('set-post-max').value = 260;
  document.getElementById('set-cmt-min').value = 20;
  document.getElementById('set-cmt-max').value = 50;
  document.getElementById('set-stagger-min').value = 45;
  document.getElementById('set-stagger-max').value = 120;
  document.getElementById('set-strict-ip').checked = true;
  document.getElementById('set-limit-posts').value = 30;
  document.getElementById('set-headless').checked = false;
  showToast('Đã điền cấu hình An toàn cao — bấm "Lưu cài đặt" để áp dụng');
};

document.getElementById('preset-balanced').onclick = () => {
  currentSlots = ['08:30', '14:00', '19:30'];
  renderSlotChips();
  document.getElementById('set-jitter').value = 10;
  document.getElementById('set-scan-interval').value = 15;
  document.getElementById('set-post-min').value = 90;
  document.getElementById('set-post-max').value = 240;
  document.getElementById('set-cmt-min').value = 15;
  document.getElementById('set-cmt-max').value = 45;
  document.getElementById('set-stagger-min').value = 30;
  document.getElementById('set-stagger-max').value = 90;
  document.getElementById('set-strict-ip').checked = true;
  document.getElementById('set-limit-posts').value = 45;
  document.getElementById('set-headless').checked = false;
  showToast('Đã điền cấu hình Cân bằng — bấm "Lưu cài đặt" để áp dụng');
};

document.getElementById('preset-fast').onclick = () => {
  document.getElementById('set-jitter').value = 2;
  document.getElementById('set-scan-interval').value = 5;
  document.getElementById('set-post-min').value = 30;
  document.getElementById('set-post-max').value = 60;
  document.getElementById('set-cmt-min').value = 10;
  document.getElementById('set-cmt-max').value = 20;
  document.getElementById('set-stagger-min').value = 5;
  document.getElementById('set-stagger-max').value = 15;
  showToast('Đã điền cấu hình Chạy thử nhanh — nhớ chỉnh lại chậm hơn khi chạy thật');
};

function renderLogs(logs) {
  filterState.logs = populateAccountFilter('log-filter-account', filterState.logs);
  const accMap = new Map((state?.accounts || []).map((a) => [a.id, a.name]));
  const filtered = filterState.logs ? logs.filter((l) => l.accountId === filterState.logs) : logs;
  const box = document.getElementById('log-list');
  if (!filtered.length) {
    const emptyText = logs.length
      ? 'Chưa có nhật ký nào cho tài khoản đang chọn.'
      : 'Chưa có nhật ký hoạt động nào.';
    box.innerHTML = `<div class="log-line">${emptyText}</div>`;
    return;
  }
  box.innerHTML = [...filtered]
    .reverse()
    .slice(0, 100)
    .map((l) => {
      const accName = l.accountId ? accMap.get(l.accountId) : '';
      const prefix = accName ? `[${accName}] ` : '';
      return `<div class="log-line log-${esc(l.level || 'info')}">[${new Date(l.ts).toLocaleTimeString('vi-VN')}] ${esc(prefix)}${esc(l.message)}</div>`;
    })
    .join('');
}

// Proxy Editor Drafts & Actions
function applyParsedProxyToFields(id, draft, proxy) {
  draft.protocol = proxy.protocol === 'socks5' ? 'socks5' : 'http';
  draft.host = proxy.host || '';
  draft.port = proxy.port ? String(proxy.port) : '';
  draft.username = proxy.username || '';
  draft.password = proxy.password || '';
  draft.keepPassword = false;
  draft.rawHint = `Đã nhận diện: ${draft.protocol.toUpperCase()} • ${draft.host}:${draft.port}${draft.username ? ' (có đăng nhập)' : ''}`;

  const hintEl = document.getElementById(`proxy-raw-hint-${id}`);
  if (hintEl) hintEl.textContent = draft.rawHint;
  syncDraftDomFields(id, draft);
}

function handleProxyDraftInput(e) {
  const target = e.target;
  const id = target?.dataset?.accId;
  const field = target?.dataset?.field;
  if (!id || !field) return;

  const acc = state?.accounts?.find((a) => a.id === id);
  if (!acc) return;
  const draft = getOrInitProxyDraft(acc);
  const val = target.value;

  if (field === 'mode') {
    draft.mode = val === 'proxy' ? 'proxy' : 'direct';
    const box = document.getElementById(`proxy-fields-${id}`);
    if (box) box.classList.toggle('hidden', draft.mode !== 'proxy');
    return;
  }

  if (field === 'rawProxy') {
    draft.rawProxy = val;
    const trimmed = val.trim();
    draft.rawDirty = Boolean(trimmed);
    const hintEl = document.getElementById(`proxy-raw-hint-${id}`);
    if (!trimmed) {
      draft.rawHint = '';
      if (hintEl) hintEl.textContent = 'Tự động điền vào các ô bên dưới khi dán đúng định dạng.';
      return;
    }
    const parsed = parseProxyClient(trimmed, draft.protocol);
    if (parsed.ok) {
      applyParsedProxyToFields(id, draft, parsed.proxy);
    } else {
      draft.rawHint = parsed.error || 'Chưa nhận diện được định dạng proxy.';
      if (hintEl) hintEl.textContent = draft.rawHint;
    }
    return;
  }

  draft[field] = val;
  draft.rawDirty = false;
  if (field === 'password' && val !== '') {
    draft.keepPassword = false;
  }
}

const accountsListEl = document.getElementById('accounts-list');
accountsListEl.addEventListener('input', handleProxyDraftInput);
accountsListEl.addEventListener('change', handleProxyDraftInput);

window.applyRawProxyDraft = (id) => {
  const rawEl = document.getElementById(`proxy-raw-${id}`);
  const draft = proxyDrafts.get(id);
  if (!rawEl || !draft) return;
  const val = rawEl.value.trim();
  if (!val) {
    showToast('Vui lòng dán chuỗi proxy trước khi tách');
    return;
  }
  const parsed = parseProxyClient(val, draft.protocol);
  if (!parsed.ok) {
    showToast(parsed.error || 'Định dạng proxy không hợp lệ');
    return;
  }
  draft.rawDirty = false;
  applyParsedProxyToFields(id, draft, parsed.proxy);
  showToast('Đã tách thông tin Proxy vào các ô');
};

window.toggleProxyEditor = (id) => {
  if (openProxyEditors.has(id)) {
    openProxyEditors.delete(id);
    proxyDrafts.delete(id);
  } else {
    const acc = state?.accounts?.find((a) => a.id === id);
    if (acc) getOrInitProxyDraft(acc);
    openProxyEditors.add(id);
  }
  renderAccounts();
};

window.closeProxyEditor = (id) => {
  openProxyEditors.delete(id);
  proxyDrafts.delete(id);
  renderAccounts();
};

window.saveAccountNetwork = async (id) => {
  const draft = proxyDrafts.get(id);
  if (!draft) return;

  let payload;
  if (draft.mode === 'direct') {
    payload = { network: { mode: 'direct' } };
  } else if (draft.rawDirty && draft.rawProxy.trim()) {
    payload = {
      rawProxy: draft.rawProxy.trim(),
      defaultProtocol: draft.protocol === 'socks5' ? 'socks5' : 'http',
    };
  } else {
    const host = String(draft.host || '').trim();
    const portNum = parseStrictPortClient(draft.port);
    if (!host || !portNum) {
      showToast('Vui lòng nhập đầy đủ Host và cổng Proxy hợp lệ (1–65535).');
      return;
    }
    const netPayload = {
      mode: 'proxy',
      protocol: draft.protocol === 'socks5' ? 'socks5' : 'http',
      host,
      port: portNum,
      username: String(draft.username || '').trim(),
    };
    if (draft.password) {
      netPayload.password = draft.password;
    } else if (draft.keepPassword) {
      netPayload.keepPassword = true;
    } else {
      netPayload.password = '';
    }
    payload = { network: netPayload };
  }

  try {
    const res = await api(`/api/accounts/${encodeURIComponent(id)}`, 'PUT', payload);
    proxyDrafts.delete(id);
    openProxyEditors.delete(id);
    if (state?.accounts) {
      const idx = state.accounts.findIndex((a) => a.id === id);
      if (idx !== -1) {
        const { conflicts, ...accFields } = res;
        state.accounts[idx] = {
          ...state.accounts[idx],
          ...accFields,
          networkConflicts: conflicts || [],
        };
      }
    }
    renderAll();
    if (res.conflicts?.length > 0) {
      showToast(`Đã lưu cấu hình mạng (⚠ ${res.conflicts[0].message})`);
    } else {
      showToast('Đã lưu cấu hình mạng thành công');
    }
  } catch (err) {
    showToast(err.message);
  }
};

window.checkAccountIpUi = async (id) => {
  if (checkingIpIds.has(id)) return;
  checkingIpIds.add(id);
  renderAccounts();
  try {
    const res = await api(`/api/accounts/${encodeURIComponent(id)}/check-ip`, 'POST');
    if (res.account && state?.accounts) {
      const idx = state.accounts.findIndex((a) => a.id === id);
      if (idx !== -1) {
        state.accounts[idx] = {
          ...state.accounts[idx],
          ...res.account,
          networkConflicts: res.conflicts || [],
        };
      }
    }
    if (res.ok) {
      const conflictHint = res.conflicts?.length ? ` (⚠ ${res.conflicts[0].message})` : '';
      showToast(`IP đầu ra: ${res.ip} (${res.latencyMs ?? 0}ms)${conflictHint}`);
    } else {
      showToast(res.error || 'Kiểm tra IP thất bại');
    }
  } catch (err) {
    showToast(err.message);
  } finally {
    checkingIpIds.delete(id);
    if (state) renderAll();
  }
};

window.toggleAccountEnabled = async (id, enabled) => {
  try {
    const res = await api(`/api/accounts/${encodeURIComponent(id)}`, 'PUT', { enabled });
    if (state?.accounts) {
      const idx = state.accounts.findIndex((a) => a.id === id);
      if (idx !== -1) {
        const { conflicts, ...accFields } = res;
        state.accounts[idx] = {
          ...state.accounts[idx],
          ...accFields,
          networkConflicts: conflicts || [],
        };
      }
    }
    renderAll();
    showToast(enabled ? 'Đã bật tài khoản' : 'Đã tắt tài khoản (đã hủy hàng đợi của nick này)');
  } catch (err) {
    showToast(err.message);
  }
};

// Actions
window.accAction = async (id, action) => {
  try {
    const res = await api(`/api/accounts/${encodeURIComponent(id)}/${action}`, 'POST');
    if (res.error) showToast(res.error);
    else showToast('Đã thực hiện xong.');
  } catch (err) {
    showToast(err.message);
  }
};
window.deleteAccount = async (id) => {
  if (!confirm('Xóa tài khoản này?')) return;
  try {
    await api(`/api/accounts/${encodeURIComponent(id)}`, 'DELETE');
    openProxyEditors.delete(id);
    proxyDrafts.delete(id);
    showToast('Đã xóa tài khoản');
  } catch (err) {
    showToast(err.message);
  }
};
window.toggleGroup = async (id, enabled) => {
  await api(`/api/groups/${id}`, 'PUT', { enabled });
};
window.deleteGroup = async (id) => {
  await api(`/api/groups/${id}`, 'DELETE');
};
window.toggleTemplate = async (id, enabled) => {
  await api(`/api/templates/${id}`, 'PUT', { enabled });
};
window.deleteTemplate = async (id) => {
  await api(`/api/templates/${id}`, 'DELETE');
};
window.togglePostBump = async (id, bumpEnabled) => {
  await api(`/api/posts/${id}`, 'PUT', { bumpEnabled });
};
window.togglePostStatus = async (id, status) => {
  await api(`/api/posts/${id}`, 'PUT', { status });
};
window.promptApprovePost = async (id) => {
  const url = prompt('Dán link công khai của bài viết đã được duyệt:');
  if (!url) return;
  await api(`/api/posts/${id}`, 'PUT', { postUrl: url.trim(), status: 'TRACKED' });
  showToast('Đã cập nhật bài sang Đang theo dõi');
};
window.deletePost = async (id) => {
  await api(`/api/posts/${id}`, 'DELETE');
};

document.getElementById('btn-master-pause').onclick = async () => {
  await api('/api/actions/toggle-pause', 'POST');
};
document.getElementById('btn-post-now').onclick = async () => {
  await api('/api/actions/post-now', 'POST', {});
  showToast('Đã đưa lệnh đăng bài vào hàng đợi');
};
document.getElementById('btn-scan-now').onclick = async () => {
  await api('/api/actions/scan-comments', 'POST');
  showToast('Đã đưa lệnh quét bình luận vào hàng đợi');
};
document.getElementById('btn-bump-now').onclick = async () => {
  await api('/api/actions/bump-now', 'POST');
  showToast('Đã đưa lệnh đẩy bài cũ vào hàng đợi');
};

document.getElementById('form-add-account').onsubmit = async (e) => {
  e.preventDefault();
  const nameInput = document.getElementById('acc-name-input');
  const proxyInput = document.getElementById('acc-proxy-input');
  const name = nameInput.value.trim();
  const rawProxy = proxyInput.value.trim();
  if (!name) return;
  try {
    const res = await api('/api/accounts', 'POST', {
      name,
      ...(rawProxy ? { rawProxy } : {}),
    });
    nameInput.value = '';
    proxyInput.value = '';
    if (res.conflicts?.length > 0) {
      showToast(`Đã thêm tài khoản (⚠ ${res.conflicts[0].message})`);
    } else {
      showToast('Đã thêm tài khoản');
    }
  } catch (err) {
    showToast(err.message);
  }
};

document.getElementById('groups-filter-account').addEventListener('change', (e) => {
  filterState.groups = e.target.value;
  if (state) renderGroups();
});
document.getElementById('posts-filter-account').addEventListener('change', (e) => {
  filterState.posts = e.target.value;
  if (state) renderPosts();
});
document.getElementById('log-filter-account').addEventListener('change', (e) => {
  filterState.logs = e.target.value;
  if (state) renderLogs(state.logs || []);
});

document.getElementById('form-bulk-groups').onsubmit = async (e) => {
  e.preventDefault();
  const accountId = document.getElementById('bulk-group-account').value;
  if (!accountId) return showToast('Vui lòng thêm tài khoản trước');
  const rawText = document.getElementById('bulk-group-urls').value;
  const res = await api('/api/groups/bulk', 'POST', { accountId, rawText });
  document.getElementById('bulk-group-urls').value = '';
  showToast(`Đã thêm ${res.added.length} nhóm mới`);
};

function renderScannedGroups() {
  const panel = document.getElementById('scanned-groups-panel');
  const listEl = document.getElementById('scanned-groups-list');
  const importBtn = document.getElementById('btn-scan-import');
  const query = (document.getElementById('scanned-groups-search').value || '').trim().toLowerCase();

  if (scannedGroups.length === 0) {
    panel.classList.add('hidden');
    return;
  }
  panel.classList.remove('hidden');

  const filtered = scannedGroups.filter(
    (g) => !query || g.name.toLowerCase().includes(query) || g.url.toLowerCase().includes(query)
  );
  importBtn.textContent = `Thêm (${scannedSelected.size}) nhóm đã tick`;
  importBtn.disabled = scannedSelected.size === 0;

  if (filtered.length === 0) {
    listEl.innerHTML = '<div class="muted">Không tìm thấy nhóm phù hợp.</div>';
    return;
  }

  listEl.innerHTML = filtered
    .map((g) => {
      const checked = scannedSelected.has(g.url);
      return `
      <label class="scanned-item ${checked ? 'selected' : ''} ${g.alreadyAdded ? 'added' : ''}">
        <input type="checkbox" ${checked ? 'checked' : ''} ${g.alreadyAdded ? 'disabled' : ''} data-url="${esc(g.url)}" onchange="toggleScannedGroup(this.dataset.url, this.checked)" />
        <div class="scanned-info">
          <div class="scanned-name">${esc(g.name)} ${g.alreadyAdded ? '<span class="badge badge-muted">Đã có</span>' : ''}</div>
          <div class="scanned-url">${esc(g.url)}</div>
        </div>
      </label>`;
    })
    .join('');
}

window.toggleScannedGroup = (url, checked) => {
  if (checked) scannedSelected.add(url);
  else scannedSelected.delete(url);
  renderScannedGroups();
};

document.getElementById('scanned-groups-search').oninput = () => renderScannedGroups();

document.getElementById('btn-scan-select-all').onclick = () => {
  for (const g of scannedGroups) {
    if (!g.alreadyAdded) scannedSelected.add(g.url);
  }
  renderScannedGroups();
};

document.getElementById('btn-scan-clear-all').onclick = () => {
  scannedSelected.clear();
  renderScannedGroups();
};

document.getElementById('btn-scan-groups').onclick = async () => {
  const accountId = document.getElementById('scan-group-account').value;
  if (!accountId) return showToast('Vui lòng thêm và đăng nhập tài khoản trước');
  const btn = document.getElementById('btn-scan-groups');
  const status = document.getElementById('scan-groups-status');
  btn.disabled = true;
  status.textContent = 'Đang mở Chrome quét danh sách nhóm... vui lòng chờ 10–20 giây';
  try {
    const res = await api(`/api/accounts/${accountId}/scan-groups`, 'POST');
    scannedGroups = res.groups || [];
    scannedSelected.clear();
    status.textContent = `Đã tìm thấy ${scannedGroups.length} nhóm. Hãy tick chọn các nhóm bạn muốn đăng bài.`;
    renderScannedGroups();
    if (scannedGroups.length === 0) {
      showToast('Không tìm thấy nhóm nào — hãy kiểm tra xem nick đã đăng nhập Facebook chưa');
    }
  } catch (err) {
    status.textContent = '';
    showToast(err.message);
  } finally {
    btn.disabled = false;
  }
};

document.getElementById('btn-scan-import').onclick = async () => {
  const accountId = document.getElementById('scan-group-account').value;
  const items = scannedGroups.filter((g) => scannedSelected.has(g.url));
  if (items.length === 0) return;
  const res = await api('/api/groups/bulk', 'POST', { accountId, items });
  for (const g of scannedGroups) {
    if (scannedSelected.has(g.url)) g.alreadyAdded = true;
  }
  scannedSelected.clear();
  renderScannedGroups();
  showToast(`Đã thêm ${res.added.length} nhóm đã tick!`);
};

document.getElementById('btn-preview-spintax').onclick = async () => {
  const text = document.getElementById('tpl-text').value;
  const res = await api('/api/templates/preview', 'POST', { text });
  const box = document.getElementById('spintax-preview');
  box.textContent = res.rendered;
  box.classList.remove('hidden');
};

function readFileAsDataUrl(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ''));
    reader.onerror = () => reject(new Error('Không đọc được file ảnh'));
    reader.readAsDataURL(file);
  });
}

async function uploadImageFiles(fileList) {
  const uploaded = [];
  for (const file of Array.from(fileList || [])) {
    const dataUrl = await readFileAsDataUrl(file);
    const res = await api('/api/media/upload', 'POST', { filename: file.name, dataUrl });
    if (res.filename) uploaded.push(res.filename);
  }
  return uploaded;
}

function renderDraftTemplateThumbs() {
  const el = document.getElementById('tpl-draft-thumbs');
  if (!el) return;
  if (draftTemplateImages.length === 0) {
    el.innerHTML = '';
    return;
  }
  el.innerHTML = draftTemplateImages
    .map(
      (img) => `
      <div class="thumb-item">
        <img src="/api/media/${encodeURIComponent(img)}" alt="Ảnh mẫu" />
        <button type="button" class="thumb-remove" data-img="${esc(img)}" onclick="removeDraftTemplateImage(this.dataset.img)" title="Gỡ ảnh">×</button>
      </div>`
    )
    .join('');
}

window.removeDraftTemplateImage = (img) => {
  draftTemplateImages = draftTemplateImages.filter((f) => f !== img);
  renderDraftTemplateThumbs();
};

window.pickImageForExistingTemplate = (id) => {
  addingImageTemplateId = id;
  const input = document.getElementById('tpl-existing-image-input');
  input.value = '';
  input.click();
};

window.removeTemplateImage = async (id, img) => {
  const tpl = state?.templates?.find((t) => t.id === id);
  if (!tpl) return;
  const nextImages = (tpl.images || []).filter((f) => f !== img);
  if (!String(tpl.text || '').trim() && nextImages.length === 0) {
    showToast('Mẫu chỉ có ảnh không thể gỡ hết ảnh cuối cùng — hãy xóa mẫu nếu không dùng nữa.');
    return;
  }
  await api(`/api/templates/${encodeURIComponent(id)}`, 'PUT', { images: nextImages });
  showToast('Đã gỡ ảnh khỏi mẫu');
};

document.getElementById('btn-pick-tpl-images').onclick = () => {
  const input = document.getElementById('tpl-images-input');
  input.value = '';
  input.click();
};

document.getElementById('tpl-images-input').onchange = async (e) => {
  try {
    const added = await uploadImageFiles(e.target.files);
    if (added.length > 0) {
      draftTemplateImages = [...draftTemplateImages, ...added];
      renderDraftTemplateThumbs();
      showToast(`Đã tải lên ${added.length} ảnh`);
    }
  } catch (err) {
    showToast(err.message);
  }
};

document.getElementById('tpl-existing-image-input').onchange = async (e) => {
  const id = addingImageTemplateId;
  addingImageTemplateId = null;
  if (!id) return;
  const tpl = state?.templates?.find((t) => t.id === id);
  if (!tpl) return;
  try {
    const added = await uploadImageFiles(e.target.files);
    if (added.length > 0) {
      const nextImages = [...(tpl.images || []), ...added];
      await api(`/api/templates/${encodeURIComponent(id)}`, 'PUT', { images: nextImages });
      showToast(`Đã thêm ${added.length} ảnh vào mẫu`);
    }
  } catch (err) {
    showToast(err.message);
  }
};

document.getElementById('form-add-template').onsubmit = async (e) => {
  e.preventDefault();
  const type = document.getElementById('tpl-type').value;
  const text = document.getElementById('tpl-text').value;
  if (!text.trim() && draftTemplateImages.length === 0) {
    showToast('Vui lòng nhập nội dung chữ hoặc chọn ít nhất 1 ảnh');
    return;
  }
  try {
    await api('/api/templates', 'POST', { type, text, images: draftTemplateImages });
    document.getElementById('tpl-text').value = '';
    draftTemplateImages = [];
    renderDraftTemplateThumbs();
    document.getElementById('spintax-preview').classList.add('hidden');
    showToast('Đã lưu mẫu nội dung');
  } catch (err) {
    showToast(err.message);
  }
};

document.getElementById('form-add-post').onsubmit = async (e) => {
  e.preventDefault();
  const accountId = document.getElementById('manual-post-account').value;
  const postUrl = document.getElementById('manual-post-url').value;
  const contentSnippet = document.getElementById('manual-post-snippet').value;
  await api('/api/posts', 'POST', { accountId, postUrl, contentSnippet });
  document.getElementById('manual-post-url').value = '';
  document.getElementById('manual-post-snippet').value = '';
  showToast('Đã thêm bài viết vào danh sách theo dõi');
};

document.getElementById('form-settings').onsubmit = async (e) => {
  e.preventDefault();
  try {
    await api('/api/settings', 'PUT', {
      dailyPostSlots: currentSlots,
      slotJitterMinutes: Number(document.getElementById('set-jitter').value),
      activeHoursStart: document.getElementById('set-active-start').value,
      activeHoursEnd: document.getElementById('set-active-end').value,
      realtimeComments: document.getElementById('set-realtime').checked,
      notificationScanIntervalMinutes: Number(document.getElementById('set-scan-interval').value),
      bumpWindowHours: Number(document.getElementById('set-bump-window').value),
      bumpIdleHours: Number(document.getElementById('set-bump-idle').value),
      maxBumpsPerPost: Number(document.getElementById('set-max-bumps-post').value),
      postDelayMinSec: Number(document.getElementById('set-post-min').value),
      postDelayMaxSec: Number(document.getElementById('set-post-max').value),
      commentDelayMinSec: Number(document.getElementById('set-cmt-min').value),
      commentDelayMaxSec: Number(document.getElementById('set-cmt-max').value),
      accountStaggerMinSec: Number(document.getElementById('set-stagger-min').value),
      accountStaggerMaxSec: Number(document.getElementById('set-stagger-max').value),
      strictIpIsolation: document.getElementById('set-strict-ip').checked,
      maxPostsPerDay: Number(document.getElementById('set-limit-posts').value),
      maxRepliesPerDay: Number(document.getElementById('set-limit-replies').value),
      maxBumpsPerDay: Number(document.getElementById('set-limit-bumps').value),
      headless: document.getElementById('set-headless').checked,
    });
    showToast('Đã lưu cài đặt thành công!');
  } catch (err) {
    showToast(err.message);
  }
};

function connectEvents() {
  const sse = new EventSource('/api/events');
  const statusEl = document.getElementById('sse-status');
  sse.onopen = () => {
    statusEl.textContent = 'Kết nối trực tiếp: Ổn định';
  };
  sse.addEventListener('state', (e) => {
    state = JSON.parse(e.data);
    renderAll();
  });
  sse.addEventListener('log', (e) => {
    const entry = JSON.parse(e.data);
    if (state) {
      state.logs = [...(state.logs || []), entry].slice(-200);
      renderLogs(state.logs);
    }
  });
  sse.onerror = () => {
    statusEl.textContent = 'Mất kết nối, đang thử lại...';
  };
}

api('/api/state').then((data) => {
  state = data;
  renderAll();
  connectEvents();
});
