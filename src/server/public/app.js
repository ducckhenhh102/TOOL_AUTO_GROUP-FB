let state = null;
let currentSlots = ['08:30', '14:00', '19:30'];
let currentBumpSlots = [];
let currentCrossSlots = [];
let activeGroupAccountTab = '';
let scanModalOpen = false;
let openAccountMenuId = null;
const selectedGroupIds = new Set();
const scannedByAccount = new Map();
let draftTemplateImages = [];
let addingImageTemplateId = null;
const openProxyEditors = new Set();
const proxyDrafts = new Map();
const checkingIpIds = new Set();
const filterState = {
  groups: '',
  groupsQuery: '',
  posts: '',
  postsStatus: '',
  postsDateRange: '',
  postsDate: '',
  postsMonth: '',
  commentsAccount: '',
  commentsType: '',
  commentsQuery: '',
  commentsDateRange: '',
  commentsDate: '',
  commentsMonth: '',
  logs: '',
  logLevel: '',
  templateType: 'all',
};
let settingsDirty = false;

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

function getInitials(name) {
  const cleaned = String(name || 'FB')
    .replace(/\([^)]*\)/g, ' ')
    .replace(/[^\p{L}\p{N}\s]+/gu, ' ')
    .trim();
  const words = cleaned.split(/\s+/).filter(Boolean);
  if (words.length === 0) return 'FB';
  if (words.length === 1) return words[0].slice(0, 2).toUpperCase();
  return (words[0][0] + words[1][0]).toUpperCase();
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
  showToast._t = setTimeout(() => el.classList.add('hidden'), 3200);
}

function setSettingsDirty(isDirty) {
  settingsDirty = Boolean(isDirty);
  const bar = document.getElementById('settings-save-bar');
  const hint = document.getElementById('settings-dirty-hint');
  if (bar) bar.classList.toggle('is-dirty', settingsDirty);
  if (hint) {
    hint.textContent = settingsDirty
      ? 'Bạn có thay đổi chưa lưu — bấm "Lưu cài đặt" để áp dụng.'
      : 'Thay đổi sẽ áp dụng ngay sau khi bấm Lưu.';
  }
}

function openLightbox(src) {
  const modal = document.getElementById('image-lightbox');
  const img = document.getElementById('lightbox-img');
  if (!modal || !img) return;
  img.src = src;
  modal.classList.remove('hidden');
}

function closeLightbox() {
  const modal = document.getElementById('image-lightbox');
  const img = document.getElementById('lightbox-img');
  if (!modal) return;
  modal.classList.add('hidden');
  if (img) img.src = '';
}

const lightboxEl = document.getElementById('image-lightbox');
if (lightboxEl) {
  lightboxEl.addEventListener('click', (e) => {
    if (e.target === lightboxEl || e.target.id === 'lightbox-close') {
      closeLightbox();
    }
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !lightboxEl.classList.contains('hidden')) {
      closeLightbox();
    }
  });
}

document.addEventListener('click', (e) => {
  const thumbImg = e.target.closest('.thumb-item img');
  if (thumbImg && thumbImg.src) {
    openLightbox(thumbImg.src);
  }
});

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

function openMobileDrawer() {
  const sb = document.getElementById('app-sidebar');
  const bd = document.getElementById('mobile-drawer-backdrop');
  if (sb) sb.classList.add('is-open');
  if (bd) bd.classList.remove('hidden');
  document.body.classList.add('drawer-open');
}

function closeMobileDrawer() {
  const sb = document.getElementById('app-sidebar');
  const bd = document.getElementById('mobile-drawer-backdrop');
  if (sb) sb.classList.remove('is-open');
  if (bd) bd.classList.add('hidden');
  document.body.classList.remove('drawer-open');
}

window.switchTab = (tabName) => {
  document.querySelectorAll('.nav-btn').forEach((b) => b.classList.toggle('active', b.dataset.tab === tabName));
  document.querySelectorAll('#mobile-bottom-nav .mbn-btn').forEach((b) => b.classList.toggle('active', b.dataset.tab === tabName));
  document.querySelectorAll('.tab-panel').forEach((p) => p.classList.toggle('active', p.id === `tab-${tabName}`));
  closeMobileDrawer();
  if (window.innerWidth <= 860) {
    window.scrollTo({ top: 0, behavior: 'instant' });
  }
};

document.getElementById('nav-tabs').addEventListener('click', (e) => {
  const btn = e.target.closest('.nav-btn');
  if (!btn) return;
  window.switchTab(btn.dataset.tab);
});

document.getElementById('mobile-bottom-nav')?.addEventListener('click', (e) => {
  const btn = e.target.closest('.mbn-btn');
  if (!btn) return;
  window.switchTab(btn.dataset.tab);
});

document.getElementById('btn-mobile-menu')?.addEventListener('click', openMobileDrawer);
document.getElementById('btn-mobile-drawer-close')?.addEventListener('click', closeMobileDrawer);
document.getElementById('mobile-drawer-backdrop')?.addEventListener('click', closeMobileDrawer);
document.getElementById('mobile-pause-btn')?.addEventListener('click', () => {
  document.getElementById('btn-master-pause')?.click();
});

document.getElementById('sidebar-sys-status')?.addEventListener('click', () => {
  document.getElementById('btn-master-pause')?.click();
});

document.getElementById('sidebar-lan-pill')?.addEventListener('click', (e) => {
  const url = e.currentTarget?.dataset?.url;
  if (!url) return;
  if (typeof window.copyPostUrl === 'function') {
    window.copyPostUrl(url);
  }
});

function parseUiSlot(raw) {
  const text = String(raw || '').trim();
  const r = text.match(/^(\d{2}):(\d{2})\s*(?:-|–|—|→)\s*(\d{2}):(\d{2})$/);
  if (r) {
    const startMin = Number(r[1]) * 60 + Number(r[2]);
    const endMin = Number(r[3]) * 60 + Number(r[4]);
    if (endMin <= startMin) return null;
    const start = `${r[1]}:${r[2]}`;
    const end = `${r[3]}:${r[4]}`;
    return { start, end, startMin, endMin, isRange: true, canonical: `${start}-${end}` };
  }
  const s = text.match(/^(\d{2}):(\d{2})$/);
  if (s) {
    const min = Number(s[1]) * 60 + Number(s[2]);
    return { start: text, end: text, startMin: min, endMin: min, isRange: false, canonical: text };
  }
  return null;
}

function formatSlotChipLabel(slot) {
  const p = parseUiSlot(slot);
  if (!p) return slot;
  return p.isRange ? `${p.start} → ${p.end}` : p.start;
}

function formatSlotCompact(slot) {
  const p = parseUiSlot(slot);
  if (!p) return slot;
  return p.isRange ? `${p.start}–${p.end}` : p.start;
}

function sortUiSlots(list) {
  return [...list].sort((a, b) => {
    const pa = parseUiSlot(a);
    const pb = parseUiSlot(b);
    if (!pa || !pb) return String(a).localeCompare(String(b));
    return pa.startMin - pb.startMin || pa.endMin - pb.endMin;
  });
}

function computeNextPostSlotText(slots, paused) {
  if (paused) {
    return 'Mọi lịch tự động đang tạm ngưng — bấm "Tiếp tục chạy" bên phải để mở lại';
  }
  const parsedSlots = (Array.isArray(slots) ? slots : [])
    .map(parseUiSlot)
    .filter(Boolean)
    .sort((a, b) => a.startMin - b.startMin || a.endMin - b.endMin);
  if (parsedSlots.length === 0) {
    return 'Chưa đặt khoảng giờ đăng bài — vào Lịch chạy & Cài đặt để thêm';
  }
  const now = new Date();
  const nowMin = now.getHours() * 60 + now.getMinutes();

  // Check if currently inside an active range
  const activeRange = parsedSlots.find((p) => p.isRange && nowMin >= p.startMin && nowMin < p.endMin);
  if (activeRange) {
    const left = activeRange.endMin - nowMin;
    const hLeft = Math.floor(left / 60);
    const mLeft = left % 60;
    const leftText = hLeft > 0 ? `${hLeft}g ${mLeft}p` : `${mLeft} phút`;
    return `Đang trong khoảng đăng ${activeRange.start} → ${activeRange.end} (còn ${leftText})`;
  }

  let nextSlot = null;
  let diffMin = 0;
  let tomorrow = false;

  for (const p of parsedSlots) {
    if (p.startMin > nowMin) {
      nextSlot = p;
      diffMin = p.startMin - nowMin;
      break;
    }
  }
  if (!nextSlot) {
    nextSlot = parsedSlots[0];
    diffMin = 24 * 60 - nowMin + nextSlot.startMin;
    tomorrow = true;
  }

  const hLeft = Math.floor(diffMin / 60);
  const mLeft = diffMin % 60;
  const countdown = hLeft > 0 ? `${hLeft}g ${mLeft}p` : `${mLeft} phút`;
  const label = nextSlot.isRange ? `${nextSlot.start} → ${nextSlot.end}` : nextSlot.start;
  return `Khoảng đăng tiếp theo: ${label}${tomorrow ? ' ngày mai' : ''} (còn ${countdown})`;
}

function updateTopbarStatus() {
  if (!state) return;
  const paused = Boolean(state.settings.masterPaused);
  const topbar = document.getElementById('global-topbar');
  const statusBadge = document.getElementById('topbar-status-badge');
  const nextSlotEl = document.getElementById('topbar-next-slot');
  const pauseBtn = document.getElementById('btn-master-pause');
  const sysPill = document.getElementById('sidebar-sys-status');

  if (topbar) topbar.classList.toggle('is-paused', paused);
  if (statusBadge) {
    statusBadge.innerHTML = paused
      ? '<span class="dot dot-paused"></span><strong id="topbar-status-title">Hệ thống đang tạm dừng</strong>'
      : '<span class="dot dot-ok"></span><strong id="topbar-status-title">Hệ thống đang chạy tự động</strong>';
  }
  if (nextSlotEl) {
    nextSlotEl.textContent = computeNextPostSlotText(state.settings.dailyPostSlots, paused);
  }
  if (pauseBtn) {
    pauseBtn.textContent = paused ? '▶ Tiếp tục chạy' : '⏸ Tạm dừng toàn bộ';
    pauseBtn.className = `btn ${paused ? 'btn-ok' : 'btn-warn'}`;
  }
  if (sysPill) {
    sysPill.classList.toggle('is-paused', paused);
    sysPill.innerHTML = paused
      ? '<span class="dot dot-paused"></span><span>Đang tạm dừng</span>'
      : '<span class="dot dot-ok"></span><span>Đang chạy tự động</span>';
  }
  const mobStateText = document.getElementById('mobile-status-text');
  const mobPauseBtn = document.getElementById('mobile-pause-btn');
  if (mobStateText) {
    mobStateText.innerHTML = paused
      ? '<span class="dot dot-paused" id="mobile-status-dot"></span>Đang tạm dừng'
      : '<span class="dot dot-ok" id="mobile-status-dot"></span>Đang chạy tự động';
  }
  if (mobPauseBtn) {
    mobPauseBtn.textContent = paused ? '▶ Chạy' : '⏸ Dừng';
    mobPauseBtn.classList.toggle('is-paused', paused);
  }
}

setInterval(() => updateTopbarStatus(), 30000);

function renderAll() {
  if (!state) return;

  updateTopbarStatus();

  document.getElementById('nav-count-accounts').textContent = state.accounts.length;
  document.getElementById('nav-count-groups').textContent = state.groups.length;
  document.getElementById('nav-count-templates').textContent = state.templates.length;
  document.getElementById('nav-count-posts').textContent = state.posts.filter((p) => p.status === 'TRACKED').length;
  const cmtNavEl = document.getElementById('nav-count-comments');
  if (cmtNavEl) cmtNavEl.textContent = (state.commentLogs || []).length;

  // Sidebar live telemetry pulse
  const sbTotals = (state.accounts || []).reduce(
    (acc, a) => {
      acc.posts += a.todayStats?.posts || 0;
      acc.replies += a.todayStats?.replies || 0;
      acc.engages += (a.todayStats?.bumps || 0) + (a.todayStats?.crossComments || 0);
      if (a.enabled !== false && a.status === 'READY') acc.ready += 1;
      return acc;
    },
    { posts: 0, replies: 0, engages: 0, ready: 0 }
  );
  const sbPostsEl = document.getElementById('sb-stat-posts');
  const sbRepliesEl = document.getElementById('sb-stat-replies');
  const sbEngagesEl = document.getElementById('sb-stat-engages');
  const sbAccMetaEl = document.getElementById('sb-active-accounts');
  if (sbPostsEl) sbPostsEl.textContent = sbTotals.posts;
  if (sbRepliesEl) sbRepliesEl.textContent = sbTotals.replies;
  if (sbEngagesEl) sbEngagesEl.textContent = sbTotals.engages;
  if (sbAccMetaEl) sbAccMetaEl.textContent = `${sbTotals.ready}/${state.accounts.length} nick sẵn sàng`;

  const lanPill = document.getElementById('sidebar-lan-pill');
  const lanText = document.getElementById('sidebar-lan-text');
  const primaryLan = Array.isArray(state.lanUrls) && state.lanUrls.length > 0 ? state.lanUrls[0] : '';
  if (lanPill && lanText) {
    if (primaryLan) {
      lanPill.classList.remove('hidden');
      lanPill.dataset.url = primaryLan;
      lanText.textContent = `📱 ĐT: ${primaryLan.replace(/^https?:\/\//, '')}`;
    } else {
      lanPill.classList.add('hidden');
    }
  }

  renderOverview();
  renderAccounts();
  renderGroups();
  renderTemplates();
  renderPosts();
  renderComments();
  renderSettings();
  renderLogs(state.logs || []);
}

function renderOverview() {
  const hasReadyAcc = state.accounts.some((a) => a.status === 'READY' || a.status === 'RUNNING');
  const hasGroups = state.groups.length > 0;
  const hasPostTpl = state.templates.some((t) => t.type === 'post' && t.enabled !== false);
  const hasReplyTpl = state.templates.some((t) => t.type === 'reply' && t.enabled !== false);
  const hasTemplates = hasPostTpl && hasReplyTpl;
  const doneCount = [hasReadyAcc, hasGroups, hasTemplates].filter(Boolean).length;
  const pct = Math.round((doneCount / 3) * 100);
  const onboarding = document.getElementById('onboarding-banner');

  if (doneCount < 3) {
    onboarding.classList.remove('hidden');
    onboarding.innerHTML = `
      <div class="onboarding-head">
        <span class="onboarding-title">Thiết lập nhanh để bắt đầu chạy tự động</span>
        <span class="onboarding-progress-meta">${doneCount}/3 bước hoàn thành</span>
      </div>
      <div class="onboarding-track"><div class="onboarding-fill" style="width:${pct}%"></div></div>
      <div class="onboarding-steps">
        <div class="step-pill ${hasReadyAcc ? 'done' : ''}" onclick="switchTab('accounts')">
          <span class="step-num">${hasReadyAcc ? '✓' : '1'}</span>
          <span>Đăng nhập nick Facebook</span>
        </div>
        <div class="step-pill ${hasGroups ? 'done' : ''}" onclick="switchTab('groups')">
          <span class="step-num">${hasGroups ? '✓' : '2'}</span>
          <span>Quét hoặc thêm nhóm</span>
        </div>
        <div class="step-pill ${hasTemplates ? 'done' : ''}" onclick="switchTab('templates')">
          <span class="step-num">${hasTemplates ? '✓' : '3'}</span>
          <span>Thêm mẫu đăng bài &amp; trả lời</span>
        </div>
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
  const enabledGroupsCount = state.groups.filter((g) => g.enabled).length;

  document.getElementById('overview-stats').innerHTML = `
    <div class="stat-card">
      <div class="stat-top">
        <div class="stat-label">Bài đã đăng hôm nay</div>
        <span class="stat-icon icon-blue" aria-hidden="true">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><line x1="22" y1="2" x2="11" y2="13"/><polygon points="22 2 15 22 11 13 2 9 22 2"/></svg>
        </span>
      </div>
      <div class="stat-value">${totals.posts}</div>
      <div class="stat-sub">Lịch: ${esc((state.settings.dailyPostSlots || []).map(formatSlotCompact).join(', ') || 'Chưa đặt')}</div>
    </div>
    <div class="stat-card">
      <div class="stat-top">
        <div class="stat-label">Khách đã trả lời hôm nay</div>
        <span class="stat-icon icon-green" aria-hidden="true">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M21 11.5a8.38 8.38 0 0 1-.9 3.8 8.5 8.5 0 0 1-7.6 4.7 8.38 8.38 0 0 1-3.8-.9L3 21l1.9-5.7a8.38 8.38 0 0 1-.9-3.8 8.5 8.5 0 0 1 4.7-7.6 8.38 8.38 0 0 1 3.8-.9h.5a8.48 8.48 0 0 1 8 8v.5z"/></svg>
        </span>
      </div>
      <div class="stat-value">${totals.replies}</div>
      <div class="stat-sub">${state.settings.realtimeComments ? 'Real-time đang bật' : `Quét mỗi ${state.settings.notificationScanIntervalMinutes || 1} phút`}</div>
    </div>
    <div class="stat-card">
      <div class="stat-top">
        <div class="stat-label">Bình luận lại bài viết hôm nay</div>
        <span class="stat-icon icon-amber" aria-hidden="true">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="17 11 12 6 7 11"/><polyline points="17 18 12 13 7 18"/></svg>
        </span>
      </div>
      <div class="stat-value">${totals.bumps}</div>
      <div class="stat-sub">${(state.settings.dailyBumpSlots || []).length ? `Lịch: ${esc(state.settings.dailyBumpSlots.map(formatSlotCompact).join(', '))}` : `Trong ${state.settings.bumpWindowHours || 24} giờ gần nhất (mỗi 60p)`}</div>
    </div>
    <div class="stat-card">
      <div class="stat-top">
        <div class="stat-label">Bài đang theo dõi</div>
        <span class="stat-icon icon-violet" aria-hidden="true">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"/><circle cx="12" cy="12" r="3"/></svg>
        </span>
      </div>
      <div class="stat-value">${trackedCount}</div>
      <div class="stat-sub">Trên ${enabledGroupsCount} nhóm đang bật</div>
    </div>
  `;

  const s = state.settings;
  document.getElementById('overview-accounts').innerHTML =
    state.accounts.length === 0
      ? '<div class="card empty-state">Chưa có tài khoản nào. Hãy sang mục <b>Tài khoản</b> để thêm nick Facebook của bạn.</div>'
      : state.accounts
          .map((a) => {
            const [label, cls] = STATUS_LABELS[a.status] || ['Không rõ', 'badge-muted'];
            const info = formatAccountNetworkInfo(a);
            const pPct = Math.min(100, Math.round(((a.todayStats?.posts || 0) / (s.maxPostsPerDay || 45)) * 100));
            const rPct = Math.min(100, Math.round(((a.todayStats?.replies || 0) / (s.maxRepliesPerDay || 50)) * 100));
            const bPct = Math.min(100, Math.round(((a.todayStats?.bumps || 0) / (s.maxBumpsPerDay || 15)) * 100));
            const cPct = Math.min(100, Math.round(((a.todayStats?.crossComments || 0) / (s.crossCommentMaxPerDay || 25)) * 100));
            return `
            <div class="card account-card ${a.enabled === false ? 'card-disabled' : ''}">
              <div class="card-head" style="margin-bottom:0;">
                <div class="account-identity">
                  <div class="avatar-badge">${esc(getInitials(a.name))}</div>
                  <div class="account-title-wrap">
                    <div class="account-name">${esc(a.name)}</div>
                    <div class="muted">
                      ${esc(a.fbProfileName || 'Chưa liên kết tên Facebook')}
                      ${a.realtimeListening ? ' • <span class="realtime-tag">Real-time đang lắng nghe</span>' : ''}
                    </div>
                  </div>
                </div>
                <div class="actions-row">
                  ${
                    a.manualLogin
                      ? `<button type="button" class="btn btn-fb-open btn-sm" data-id="${esc(a.id)}" onclick="closeAccountFacebook(this.dataset.id)" title="Đang mở trình duyệt Facebook — bấm để đóng">✓ Đang mở FB • Đóng</button>`
                      : `<button type="button" class="btn btn-fb btn-sm" data-id="${esc(a.id)}" onclick="openAccountFacebook(this.dataset.id)" title="Mở trình duyệt Chrome vào đúng Facebook của nick này">Mở Facebook</button>`
                  }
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
              ${a.statusNote ? `<p class="net-warn-line">${esc(a.statusNote)}</p>` : ''}
              <div class="quota-row">
                <div class="quota-item"><span class="quota-label">Đăng bài</span><div class="quota-bar"><div class="quota-fill" style="width:${pPct}%"></div></div><span class="quota-num">${a.todayStats?.posts || 0}/${s.maxPostsPerDay || 45}</span></div>
                <div class="quota-item"><span class="quota-label">Trả lời</span><div class="quota-bar"><div class="quota-fill ok" style="width:${rPct}%"></div></div><span class="quota-num">${a.todayStats?.replies || 0}/${s.maxRepliesPerDay || 50}</span></div>
                <div class="quota-item"><span class="quota-label">Bình luận lại</span><div class="quota-bar"><div class="quota-fill warn" style="width:${bPct}%"></div></div><span class="quota-num">${a.todayStats?.bumps || 0}/${s.maxBumpsPerDay || 15}</span></div>
                ${s.crossCommentEnabled !== false ? `<div class="quota-item"><span class="quota-label">Cmt chéo</span><div class="quota-bar"><div class="quota-fill violet" style="width:${cPct}%"></div></div><span class="quota-num">${a.todayStats?.crossComments || 0}/${s.crossCommentMaxPerDay || 25}</span></div>` : ''}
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
    el.innerHTML = '<div class="card empty-state">Chưa có tài khoản Facebook nào. Hãy thêm tài khoản đầu tiên ở khung phía trên.</div>';
  } else {
    el.innerHTML = state.accounts
      .map((a) => {
        const [label, cls] = STATUS_LABELS[a.status] || ['Không rõ', 'badge-muted'];
        const info = formatAccountNetworkInfo(a);
        const isEditorOpen = openProxyEditors.has(a.id);
        const isCheckingIp = checkingIpIds.has(a.id);
        const isMenuOpen = openAccountMenuId === a.id;
        const draft = isEditorOpen ? getOrInitProxyDraft(a) : null;
        const accGroups = state.groups.filter((g) => g.accountId === a.id);
        const enabledGrpCount = accGroups.filter((g) => g.enabled !== false).length;
        return `
        <div class="card account-card ${a.enabled === false ? 'card-disabled' : ''}">
          <div class="card-head" style="margin-bottom:0;">
            <div class="account-identity">
              <div class="avatar-badge">${esc(getInitials(a.name))}</div>
              <div class="account-title-wrap">
                <div class="account-name">${esc(a.name)}</div>
                <div class="muted">
                  ${esc(a.fbProfileName || 'Chưa đăng nhập Facebook')}
                  ${a.fbProfileUrl ? ` • <a href="${safeHref(a.fbProfileUrl)}" target="_blank" rel="noopener noreferrer">Trang cá nhân ↗</a>` : ''}
                </div>
              </div>
            </div>
            <div class="actions-row">
              ${a.enabled === false ? '<span class="badge badge-muted">Đã tắt</span>' : ''}
              <span class="badge ${cls}">${label}</span>
            </div>
          </div>

          ${renderNetworkPillsHtml(info, { showViewport: false })}

          ${
            info.conflicts.length > 0
              ? `<div class="conflict-box">
                  <strong>Cảnh báo xung đột mạng / IP:</strong>
                  <ul>${info.conflicts.map((c) => `<li>${esc(c.message)}</li>`).join('')}</ul>
                </div>`
              : ''
          }
          ${a.statusNote ? `<p class="net-warn-line">${esc(a.statusNote)}</p>` : ''}

          <div class="account-actions-bar">
            <div class="actions-row">
              ${
                a.status === 'NOT_LOGGED_IN'
                  ? `<button class="btn btn-primary btn-sm" data-id="${esc(a.id)}" onclick="accAction(this.dataset.id, 'login/open')">1. Mở Chrome đăng nhập</button>
                     <button class="btn btn-ok btn-sm" data-id="${esc(a.id)}" onclick="accAction(this.dataset.id, 'login/finish')">2. Xác nhận đã đăng nhập</button>`
                  : `<button class="btn btn-primary btn-sm" data-id="${esc(a.id)}" onclick="openGroupsForAccount(this.dataset.id)">Quản lý nhóm (${enabledGrpCount}/${accGroups.length}) →</button>
                     ${
                       a.manualLogin
                         ? `<button type="button" class="btn btn-fb-open btn-sm" data-id="${esc(a.id)}" onclick="closeAccountFacebook(this.dataset.id)" title="Đang mở trình duyệt Facebook — bấm để đóng">✓ Đang mở FB • Đóng</button>`
                         : `<button type="button" class="btn btn-fb btn-sm" data-id="${esc(a.id)}" onclick="openAccountFacebook(this.dataset.id)" title="Mở trình duyệt Chrome vào thẳng Facebook của nick này (đúng phiên đăng nhập & proxy)">Mở Facebook</button>`
                     }
                     ${a.status === 'NEEDS_ATTENTION' || a.status === 'PAUSED' ? `<button class="btn btn-warn btn-sm" data-id="${esc(a.id)}" onclick="accAction(this.dataset.id, 'resume')">Tiếp tục chạy</button>` : ''}
                     <button class="btn btn-outline btn-sm" data-id="${esc(a.id)}" onclick="checkAccountIpUi(this.dataset.id)" ${isCheckingIp ? 'disabled' : ''}>${isCheckingIp ? 'Đang kiểm tra IP...' : 'Kiểm tra IP'}</button>`
              }
            </div>

            <div class="dropdown-wrap">
              <button type="button" class="btn btn-outline btn-sm dropdown-trigger" data-id="${esc(a.id)}" aria-expanded="${isMenuOpen}" onclick="toggleAccountMenu(this.dataset.id, event)">⋯ Tùy chọn</button>
              <div class="dropdown-menu ${isMenuOpen ? '' : 'hidden'}">
                <button type="button" class="dropdown-item" data-id="${esc(a.id)}" onclick="closeAccountMenu(); toggleProxyEditor(this.dataset.id)">🌐 ${isEditorOpen ? 'Ẩn cấu hình Proxy' : 'Cấu hình Proxy / IP'}</button>
                ${
                  a.status !== 'NOT_LOGGED_IN'
                    ? `<button type="button" class="dropdown-item" data-id="${esc(a.id)}" onclick="closeAccountMenu(); accAction(this.dataset.id, 'check')">🔍 Kiểm tra trạng thái nick</button>
                       <button type="button" class="dropdown-item" data-id="${esc(a.id)}" onclick="closeAccountMenu(); accAction(this.dataset.id, 'login/open')">🔑 Đăng nhập lại Facebook</button>
                       <button type="button" class="dropdown-item" data-id="${esc(a.id)}" onclick="closeAccountMenu(); accAction(this.dataset.id, 'login/finish')">✅ Xác nhận đã đăng nhập</button>
                       <button type="button" class="dropdown-item" data-id="${esc(a.id)}" data-next="${a.enabled !== false ? '0' : '1'}" onclick="closeAccountMenu(); toggleAccountEnabled(this.dataset.id, this.dataset.next === '1')">${a.enabled !== false ? '⏸ Tắt nick này' : '▶ Bật lại nick này'}</button>`
                    : `<button type="button" class="dropdown-item" data-id="${esc(a.id)}" onclick="closeAccountMenu(); checkAccountIpUi(this.dataset.id)">📡 Kiểm tra IP đầu ra</button>`
                }
                <div class="dropdown-divider"></div>
                <button type="button" class="dropdown-item dropdown-item-danger" data-id="${esc(a.id)}" onclick="closeAccountMenu(); deleteAccount(this.dataset.id)">🗑 Xóa tài khoản</button>
              </div>
            </div>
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

function getAccountScanState(accountId) {
  if (!accountId) return { groups: [], selected: new Set(), status: '', scanning: false };
  if (!scannedByAccount.has(accountId)) {
    scannedByAccount.set(accountId, { groups: [], selected: new Set(), status: '', scanning: false });
  }
  return scannedByAccount.get(accountId);
}

window.openGroupsForAccount = (accountId) => {
  window.selectGroupAccountTab(accountId);
  window.switchTab('groups');
};

window.selectGroupAccountTab = (accountId) => {
  activeGroupAccountTab = accountId || '';
  filterState.groups = activeGroupAccountTab;
  selectedGroupIds.clear();
  if (activeGroupAccountTab) {
    const scanSel = document.getElementById('scan-group-account');
    const bulkSel = document.getElementById('bulk-group-account');
    if (scanSel) scanSel.value = activeGroupAccountTab;
    if (bulkSel) bulkSel.value = activeGroupAccountTab;
  }
  if (state) renderGroups();
};

function renderGroupAccountTabs() {
  const bar = document.getElementById('groups-account-tabs');
  const banner = document.getElementById('groups-active-banner');
  const postAccBtn = document.getElementById('btn-post-account-now');
  const scanTitle = document.getElementById('scan-card-title');
  if (!bar) return;

  const accounts = state?.accounts || [];
  if (accounts.length === 0) {
    activeGroupAccountTab = '';
    bar.innerHTML = '<div class="muted">Chưa có tài khoản Facebook nào. Hãy sang mục <b>Tài khoản</b> để thêm nick trước.</div>';
    if (banner) banner.classList.add('hidden');
    if (postAccBtn) postAccBtn.disabled = true;
    return;
  }

  // Default to the 1st account if nothing selected yet (or selected account was deleted)
  if (activeGroupAccountTab && activeGroupAccountTab !== '__ALL__' && !accounts.some((a) => a.id === activeGroupAccountTab)) {
    activeGroupAccountTab = accounts[0].id;
  } else if (!activeGroupAccountTab) {
    activeGroupAccountTab = accounts[0].id;
  }

  const isAllView = activeGroupAccountTab === '__ALL__';
  filterState.groups = isAllView ? '' : activeGroupAccountTab;

  // Keep selects synced to active account tab
  const selectedAccId = isAllView ? (document.getElementById('scan-group-account')?.value || accounts[0].id) : activeGroupAccountTab;
  const scanSel = document.getElementById('scan-group-account');
  const bulkSel = document.getElementById('bulk-group-account');
  if (scanSel && selectedAccId && accounts.some((a) => a.id === selectedAccId)) scanSel.value = selectedAccId;
  if (bulkSel && selectedAccId && accounts.some((a) => a.id === selectedAccId)) bulkSel.value = selectedAccId;

  const totalGroups = state.groups.length;
  bar.innerHTML = [
    ...accounts.map((a) => {
      const accGroups = state.groups.filter((g) => g.accountId === a.id);
      const enabledCnt = accGroups.filter((g) => g.enabled !== false).length;
      const scanState = getAccountScanState(a.id);
      const isActive = activeGroupAccountTab === a.id;
      return `
        <button type="button" class="acc-tab-btn ${isActive ? 'active' : ''}" role="tab" aria-selected="${isActive}" data-acc-tab="${esc(a.id)}" onclick="selectGroupAccountTab(this.dataset.accTab)">
          <span class="acc-tab-avatar">${esc(getInitials(a.name))}</span>
          <span>${esc(a.name)}</span>
          <span class="acc-tab-count" title="${enabledCnt} nhóm đang bật / ${accGroups.length} nhóm">${enabledCnt}/${accGroups.length}</span>
          ${scanState.scanning ? '<span class="acc-tab-scanning">⏳ Đang quét</span>' : ''}
        </button>`;
    }),
    `<button type="button" class="acc-tab-btn ${isAllView ? 'active' : ''}" role="tab" aria-selected="${isAllView}" data-acc-tab="__ALL__" onclick="selectGroupAccountTab('__ALL__')">
      <span>Tất cả nick</span>
      <span class="acc-tab-count">${totalGroups}</span>
    </button>`,
  ].join('');

  const activeAcc = accounts.find((a) => a.id === selectedAccId);
  if (scanTitle) {
    scanTitle.textContent = activeAcc
      ? `Quét nhóm đã tham gia của "${activeAcc.name}"`
      : 'Quét tự động nhóm đã tham gia';
  }
  if (postAccBtn) {
    postAccBtn.disabled = !activeAcc;
    postAccBtn.title = activeAcc ? `Chỉ chạy đăng bài cho ${activeAcc.name} vào các nhóm của nick này` : '';
  }
  if (banner) {
    banner.classList.add('hidden');
  }
}

window.toggleAccountMenu = (id, ev) => {
  if (ev) ev.stopPropagation();
  openAccountMenuId = openAccountMenuId === id ? null : id;
  renderAccounts();
};

window.closeAccountMenu = () => {
  if (!openAccountMenuId) return;
  openAccountMenuId = null;
  renderAccounts();
};

document.addEventListener('click', (e) => {
  if (openAccountMenuId && !e.target.closest('.dropdown-wrap')) {
    openAccountMenuId = null;
    if (state) renderAccounts();
  }
});

function getFilteredGroups() {
  const q = filterState.groupsQuery.trim().toLowerCase();
  return (state?.groups || []).filter((g) => {
    if (filterState.groups && g.accountId !== filterState.groups) return false;
    if (q) {
      const name = (g.name || '').toLowerCase();
      const url = (g.url || '').toLowerCase();
      if (!name.includes(q) && !url.includes(q)) return false;
    }
    return true;
  });
}

function updateGroupsBatchUi(filtered) {
  const validIds = new Set((state?.groups || []).map((g) => g.id));
  for (const id of [...selectedGroupIds]) {
    if (!validIds.has(id)) selectedGroupIds.delete(id);
  }
  const bar = document.getElementById('groups-batch-bar');
  const countEl = document.getElementById('groups-batch-count');
  const selectAllEl = document.getElementById('groups-select-all');
  if (bar) bar.classList.toggle('hidden', selectedGroupIds.size === 0);
  if (countEl) countEl.textContent = `Đã chọn ${selectedGroupIds.size} nhóm`;
  if (selectAllEl) {
    const visibleIds = filtered.map((g) => g.id);
    const checkedVisible = visibleIds.filter((id) => selectedGroupIds.has(id)).length;
    selectAllEl.disabled = visibleIds.length === 0;
    selectAllEl.checked = visibleIds.length > 0 && checkedVisible === visibleIds.length;
    selectAllEl.indeterminate = checkedVisible > 0 && checkedVisible < visibleIds.length;
  }
}

window.toggleSelectGroupRow = (id, checked) => {
  if (checked) selectedGroupIds.add(id);
  else selectedGroupIds.delete(id);
  updateGroupsBatchUi(getFilteredGroups());
};

const groupsSelectAllEl = document.getElementById('groups-select-all');
if (groupsSelectAllEl) {
  groupsSelectAllEl.addEventListener('change', (e) => {
    const filtered = getFilteredGroups();
    if (e.target.checked) {
      for (const g of filtered) selectedGroupIds.add(g.id);
    } else {
      for (const g of filtered) selectedGroupIds.delete(g.id);
    }
    renderGroups();
  });
}

document.getElementById('btn-batch-clear')?.addEventListener('click', () => {
  selectedGroupIds.clear();
  renderGroups();
});

document.getElementById('btn-batch-enable')?.addEventListener('click', async () => {
  const ids = [...selectedGroupIds];
  if (ids.length === 0) return;
  try {
    await Promise.all(ids.map((id) => api(`/api/groups/${encodeURIComponent(id)}`, 'PUT', { enabled: true, disabledReason: '' })));
    selectedGroupIds.clear();
    if (state) renderGroups();
    showToast(`Đã bật ${ids.length} nhóm đã chọn`);
  } catch (err) {
    showToast(err.message);
  }
});

document.getElementById('btn-batch-disable')?.addEventListener('click', async () => {
  const ids = [...selectedGroupIds];
  if (ids.length === 0) return;
  try {
    await Promise.all(ids.map((id) => api(`/api/groups/${encodeURIComponent(id)}`, 'PUT', { enabled: false })));
    selectedGroupIds.clear();
    if (state) renderGroups();
    showToast(`Đã tắt ${ids.length} nhóm đã chọn`);
  } catch (err) {
    showToast(err.message);
  }
});

document.getElementById('btn-batch-delete')?.addEventListener('click', async () => {
  const ids = [...selectedGroupIds];
  if (ids.length === 0) return;
  if (!confirm(`Xóa ${ids.length} nhóm đang chọn khỏi danh sách?`)) return;
  try {
    await Promise.all(ids.map((id) => api(`/api/groups/${encodeURIComponent(id)}`, 'DELETE')));
    selectedGroupIds.clear();
    if (state) renderGroups();
    showToast(`Đã xóa ${ids.length} nhóm`);
  } catch (err) {
    showToast(err.message);
  }
});

function renderGroups() {
  renderGroupAccountTabs();
  filterState.groups = populateAccountFilter('groups-filter-account', filterState.groups);
  renderScannedGroups();
  const accMap = new Map(state.accounts.map((a) => [a.id, a.name]));
  const dupSet = new Set(state.duplicateGroupUrls || []);
  const filtered = getFilteredGroups();

  updateGroupsBatchUi(filtered);

  const countHint = document.getElementById('groups-count-hint');
  if (countHint) {
    countHint.textContent = state.groups.length
      ? `Hiển thị ${filtered.length}/${state.groups.length} nhóm`
      : '';
  }
  const dupHint = document.getElementById('groups-dup-hint');
  if (dupHint) {
    dupHint.textContent = '';
    dupHint.classList.add('hidden');
  }

  const tbody = document.getElementById('groups-tbody');
  if (filtered.length === 0) {
    const emptyMsg =
      state.groups.length === 0
        ? 'Chưa có nhóm nào. Hãy bấm "Quét nhóm của nick này" hoặc dán link ở phía trên.'
        : 'Không tìm thấy nhóm nào khớp bộ lọc hiện tại.';
    tbody.innerHTML = `<tr><td colspan="5" class="empty-cell">${emptyMsg}</td></tr>`;
    return;
  }
  tbody.innerHTML = filtered
    .map((g) => {
      const normUrl = normalizeGroupUrlClient(g.url);
      const isDup = g.enabled !== false && (dupSet.has(g.url) || (normUrl && dupSet.has(normUrl)));
      const isChecked = selectedGroupIds.has(g.id);
      const postedToday =
        Boolean(g.lastPostedAt) && new Date(g.lastPostedAt).toDateString() === new Date().toDateString();
      return `
    <tr class="mcard-row">
      <td class="mcard-check" data-label="Chọn">
        <input type="checkbox" class="tbl-checkbox" ${isChecked ? 'checked' : ''} data-id="${esc(g.id)}" onchange="toggleSelectGroupRow(this.dataset.id, this.checked)" aria-label="Chọn nhóm ${esc(g.name || g.url)}" />
      </td>
      <td class="mcard-head" data-label="Nhóm">
        <a class="group-name-link" href="${safeHref(g.url)}" target="_blank" rel="noopener noreferrer" title="${esc(g.url)}">${esc(g.name || g.url)}</a>
        ${isDup ? '<div><span class="badge-shared">🤝 Nhóm chung (hỗ trợ cmt chéo)</span></div>' : ''}
        ${!g.enabled && g.disabledReason ? `<div><span class="badge-dup">🔒 Tự tắt: ${esc(g.disabledReason)}</span></div>` : ''}
      </td>
      <td data-label="Nick"><span class="acc-pill">${esc(accMap.get(g.accountId) || 'Chưa gán')}</span></td>
      <td data-label="Đăng gần nhất" style="font-variant-numeric:tabular-nums;">
        ${fmtTime(g.lastPostedAt)}
        ${postedToday ? '<div><span class="approved-tag">✓ Đã đăng hôm nay</span></div>' : ''}
      </td>
      <td data-label="Trạng thái">
        <div class="switch-cell">
          <label class="switch switch-sm" title="${g.enabled ? 'Tắt nhóm này' : 'Bật nhóm này'}">
            <input type="checkbox" ${g.enabled ? 'checked' : ''} data-id="${esc(g.id)}" onchange="toggleGroup(this.dataset.id, this.checked)" />
            <span class="slider"></span>
          </label>
          <span class="muted" style="font-weight:600; color:${g.enabled ? '#065f46' : 'var(--muted)'};">${g.enabled ? 'Bật' : 'Tắt'}</span>
        </div>
      </td>
      <td class="mcard-action" data-label="Thao tác">
        <button class="btn btn-soft-danger btn-sm" data-id="${esc(g.id)}" onclick="deleteGroup(this.dataset.id)">Xóa</button>
      </td>
    </tr>`;
    })
    .join('');
}

function renderTemplates() {
  const counts = { all: state.templates.length, post: 0, reply: 0, bump: 0, cross: 0 };
  for (const t of state.templates) {
    if (counts[t.type] !== undefined) counts[t.type] += 1;
  }
  const badgeIds = [
    ['tpl-badge-all', counts.all],
    ['tpl-badge-post', counts.post],
    ['tpl-badge-reply', counts.reply],
    ['tpl-badge-bump', counts.bump],
    ['tpl-badge-cross', counts.cross],
  ];
  for (const [id, count] of badgeIds) {
    const el = document.getElementById(id);
    if (el) el.textContent = count;
  }

  const allSections = [
    ['post', '📝 Mẫu bài đăng (chữ / ảnh)', 'badge-running'],
    ['reply', '💬 Mẫu trả lời khách (SĐT / ảnh)', 'badge-ready'],
    ['bump', '🔼 Mẫu bình luận lại bài viết (chữ / ảnh)', 'badge-muted'],
    ['cross', '🤝 Mẫu bình luận chéo giữa các nick (để trống sẽ dùng chung mẫu Bình luận lại)', 'badge-muted'],
  ];
  const visibleSections =
    filterState.templateType === 'all'
      ? allSections
      : allSections.filter(([type]) => type === filterState.templateType);

  document.getElementById('templates-sections').innerHTML = visibleSections
    .map(([type, title]) => {
      const items = state.templates.filter((t) => t.type === type);
      return `
      <div class="card" style="margin-bottom:0;">
        <div class="card-head">
          <h2>${title}</h2>
          <span class="badge badge-muted">${items.length} mẫu</span>
        </div>
        ${
          items.length === 0
            ? '<p class="muted">Chưa có mẫu nào — bấm nút <b>+ Thêm mẫu mới</b> ở góc phải trên để tạo.</p>'
            : `<div class="tpl-grid">${items
                .map((t) => {
                  const imgs = Array.isArray(t.images) ? t.images : [];
                  const thumbsHtml =
                    imgs.length > 0
                      ? `<div class="thumb-grid">${imgs
                          .map(
                            (img) => `
                          <div class="thumb-item">
                            <img src="/api/media/${encodeURIComponent(img)}" alt="Ảnh đính kèm" title="Bấm để phóng to" />
                            <button type="button" class="thumb-remove" data-id="${esc(t.id)}" data-img="${esc(img)}" onclick="removeTemplateImage(this.dataset.id, this.dataset.img)" title="Gỡ ảnh">×</button>
                          </div>`
                          )
                          .join('')}</div>`
                      : '';
                  return `
              <div class="tpl-card ${t.enabled ? '' : 'is-disabled'}">
                <div class="tpl-card-head">
                  <span class="badge ${t.enabled ? 'badge-ready' : 'badge-muted'}">${t.enabled ? 'Đang bật' : 'Đang tắt'}</span>
                  <label class="switch switch-sm" title="${t.enabled ? 'Tắt mẫu này' : 'Bật mẫu này'}">
                    <input type="checkbox" ${t.enabled ? 'checked' : ''} data-id="${esc(t.id)}" onchange="toggleTemplate(this.dataset.id, this.checked)" />
                    <span class="slider"></span>
                  </label>
                </div>
                <div class="tpl-card-body">
                  <div class="template-text">${t.text ? esc(t.text) : '<span class="muted">(Mẫu chỉ gửi ảnh)</span>'}</div>
                  ${thumbsHtml}
                </div>
                <div class="tpl-card-footer">
                  <button class="btn btn-outline btn-sm" data-id="${esc(t.id)}" onclick="pickImageForExistingTemplate(this.dataset.id)">+ Thêm ảnh</button>
                  <button class="btn btn-soft-danger btn-sm" data-id="${esc(t.id)}" onclick="deleteTemplate(this.dataset.id)">Xóa</button>
                </div>
              </div>`;
                })
                .join('')}</div>`
        }
      </div>`;
    })
    .join('');
}

function toLocalDateStr(ts) {
  if (!ts) return '';
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return '';
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function formatPostDateTimeHtml(ts) {
  if (!ts) return '<span class="muted">—</span>';
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return '<span class="muted">—</span>';
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  const mon = String(d.getMonth() + 1).padStart(2, '0');
  const yr = d.getFullYear();
  return `<div class="post-time-wrap"><div class="post-time-clock">${hh}:${mm}</div><div class="post-time-date">${day}/${mon}/${yr}</div></div>`;
}

function matchesPostDateFilter(createdAt) {
  const { postsDateRange, postsDate, postsMonth } = filterState;
  if (!postsDateRange && !postsDate && !postsMonth) return true;
  if (!createdAt) return false;
  const dateStr = toLocalDateStr(createdAt);
  if (!dateStr) return false;

  if (postsDate) {
    return dateStr === postsDate;
  }
  if (postsMonth) {
    return dateStr.startsWith(`${postsMonth}-`);
  }

  const now = new Date();
  const todayStr = toLocalDateStr(now.getTime());
  if (postsDateRange === 'today') {
    return dateStr === todayStr;
  }
  if (postsDateRange === 'yesterday') {
    const y = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1);
    return dateStr === toLocalDateStr(y.getTime());
  }
  if (postsDateRange === '7d') {
    const cutoff = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 6).getTime();
    return createdAt >= cutoff;
  }
  if (postsDateRange === 'month') {
    return dateStr.slice(0, 7) === todayStr.slice(0, 7);
  }
  return true;
}

function renderPosts() {
  filterState.posts = populateAccountFilter('posts-filter-account', filterState.posts);
  const accMap = new Map(state.accounts.map((a) => [a.id, a.name]));
  const clearDateBtn = document.getElementById('btn-clear-posts-date');
  if (clearDateBtn) {
    clearDateBtn.classList.toggle('hidden', !filterState.postsDate && !filterState.postsMonth);
  }

  const filtered = [...state.posts]
    .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0))
    .filter((p) => {
      if (filterState.posts && p.accountId !== filterState.posts) return false;
      if (filterState.postsStatus && p.status !== filterState.postsStatus) return false;
      if (!matchesPostDateFilter(p.createdAt)) return false;
      return true;
    });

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
        : 'Không có bài viết nào khớp bộ lọc đang chọn.';
    tbody.innerHTML = `<tr><td colspan="7" class="empty-cell">${emptyMsg}</td></tr>`;
    return;
  }
  tbody.innerHTML = filtered
    .map((p) => {
      const [label, cls] = POST_STATUS_LABELS[p.status] || ['Không rõ', 'badge-muted'];
      const accName = accMap.get(p.accountId) || 'Không rõ';
      return `
      <tr class="mcard-row">
        <td class="mcard-head" data-label="Bài viết">
          <strong>${esc(p.groupName || 'Nhóm Facebook')}</strong>
          <div class="muted">${esc(p.contentSnippet || '')}</div>
          <div class="post-links-row">
            ${
              p.postUrl
                ? `<a href="${safeHref(p.postUrl)}" target="_blank" rel="noopener noreferrer">Mở bài viết ↗</a>
                   <button type="button" class="mini-chip" data-url="${esc(p.postUrl)}" onclick="copyPostUrl(this.dataset.url)">Copy link</button>`
                : `<span class="muted">Chưa có link công khai</span>${p.status === 'PENDING_APPROVAL' ? ` <button type="button" class="mini-chip" data-id="${esc(p.id)}" onclick="promptApprovePost(this.dataset.id)">Nhập link</button>` : ''}`
            }
            ${p.approvedAt ? `<span class="approved-tag" title="Quản trị viên đã duyệt lúc ${esc(fmtTime(p.approvedAt))}">✓ QTV đã duyệt • ${esc(new Date(p.approvedAt).toLocaleTimeString('vi-VN', { hour: '2-digit', minute: '2-digit' }))}</span>` : ''}
          </div>
        </td>
        <td data-label="Nick"><span class="acc-pill">${esc(accName)}</span></td>
        <td data-label="Ngày giờ đăng" class="post-time-cell" title="${esc(fmtTime(p.createdAt))}">${formatPostDateTimeHtml(p.createdAt)}</td>
        <td data-label="Trạng thái"><span class="badge ${cls}">${label}</span></td>
        <td data-label="Trả lời"><span class="metric-pill">${p.replyCount || 0}</span></td>
        <td data-label="Kéo bài"><span class="metric-pill">${p.bumpCount || 0} / ${state.settings.maxBumpsPerPost || 1}</span></td>
        <td data-label="Cmt chéo"><span class="metric-pill">${p.crossCommentCount || 0} / ${state.settings.crossCommentMaxPerPost || 2}</span></td>
      </tr>`;
    })
    .join('');
}

const COMMENT_TYPE_LABELS = {
  reply: ['💬 Trả lời khách', 'badge-ready'],
  bump: ['🔼 Bình luận lại', 'badge-warn'],
  cross: ['🤝 Cmt chéo', 'badge-running'],
};

function matchesDateFilterValues(createdAt, range, exactDate, exactMonth) {
  if (!range && !exactDate && !exactMonth) return true;
  if (!createdAt) return false;
  const dateStr = toLocalDateStr(createdAt);
  if (!dateStr) return false;
  if (exactDate) return dateStr === exactDate;
  if (exactMonth) return dateStr.startsWith(`${exactMonth}-`);
  const now = new Date();
  const todayStr = toLocalDateStr(now.getTime());
  if (range === 'today') return dateStr === todayStr;
  if (range === 'yesterday') {
    const y = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1);
    return dateStr === toLocalDateStr(y.getTime());
  }
  if (range === '7d') {
    const cutoff = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 6).getTime();
    return createdAt >= cutoff;
  }
  if (range === 'month') return dateStr.slice(0, 7) === todayStr.slice(0, 7);
  return true;
}

function renderComments() {
  const tbody = document.getElementById('comments-tbody');
  if (!tbody) return;
  filterState.commentsAccount = populateAccountFilter('comments-filter-account', filterState.commentsAccount);
  const accMap = new Map(state.accounts.map((a) => [a.id, a.name]));
  const clearDateBtn = document.getElementById('btn-clear-comments-date');
  if (clearDateBtn) {
    clearDateBtn.classList.toggle('hidden', !filterState.commentsDate && !filterState.commentsMonth);
  }

  const allComments = Array.isArray(state.commentLogs) ? state.commentLogs : [];
  const q = filterState.commentsQuery.trim().toLowerCase();
  const filtered = [...allComments]
    .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0))
    .filter((c) => {
      if (filterState.commentsAccount && c.accountId !== filterState.commentsAccount) return false;
      if (filterState.commentsType && c.type !== filterState.commentsType) return false;
      if (!matchesDateFilterValues(c.createdAt, filterState.commentsDateRange, filterState.commentsDate, filterState.commentsMonth)) {
        return false;
      }
      if (q) {
        const hay = `${c.groupName || ''} ${c.commentText || ''} ${c.targetAuthor || ''} ${c.postUrl || ''}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });

  const uniqueGroups = new Set(
    filtered.map((c) => c.groupUrl || c.groupName || c.groupId).filter(Boolean)
  ).size;
  const countHint = document.getElementById('comments-count-hint');
  if (countHint) {
    countHint.textContent = allComments.length
      ? `Hiển thị ${filtered.length}/${allComments.length} lượt cmt (${uniqueGroups} nhóm)`
      : '';
  }

  if (filtered.length === 0) {
    const emptyMsg =
      allComments.length === 0
        ? 'Chưa có lịch sử bình luận nào được ghi nhận.'
        : 'Không có bình luận nào khớp bộ lọc đang chọn.';
    tbody.innerHTML = `<tr><td colspan="5" class="empty-cell">${emptyMsg}</td></tr>`;
    return;
  }

  tbody.innerHTML = filtered
    .map((c) => {
      const [typeLabel, typeCls] = COMMENT_TYPE_LABELS[c.type] || ['Bình luận', 'badge-muted'];
      const accName = accMap.get(c.accountId) || 'Không rõ';
      const ownerName = c.postOwnerAccountId ? accMap.get(c.postOwnerAccountId) || '' : '';
      const subTarget =
        c.type === 'cross' && (c.targetAuthor || ownerName)
          ? `<div class="muted" style="margin-top:3px;">→ bài của ${esc(c.targetAuthor || ownerName)}</div>`
          : c.type === 'reply' && c.targetAuthor
            ? `<div class="muted" style="margin-top:3px;">→ rep ${esc(c.targetAuthor)}</div>`
            : '';
      return `
      <tr class="mcard-row">
        <td class="mcard-head" data-label="Nhóm & Bài viết">
          <strong>${esc(c.groupName || 'Nhóm Facebook')}</strong>
          <div class="post-links-row">
            ${
              c.postUrl
                ? `<a href="${safeHref(c.postUrl)}" target="_blank" rel="noopener noreferrer">Mở bài viết ↗</a>
                   <button type="button" class="mini-chip" data-url="${esc(c.postUrl)}" onclick="copyPostUrl(this.dataset.url)">Copy link</button>`
                : '<span class="muted">Không có link</span>'
            }
          </div>
        </td>
        <td data-label="Loại"><span class="badge ${typeCls}">${typeLabel}</span></td>
        <td data-label="Nick thực hiện">
          <div>
            <span class="acc-pill">${esc(accName)}</span>
            ${subTarget}
          </div>
        </td>
        <td data-label="Nội dung đã cmt" class="mcard-content" style="max-width:300px; word-break:break-word;">
          <div>${c.commentText ? esc(c.commentText) : '<span class="muted">(Chỉ gửi ảnh)</span>'}</div>
          ${c.hasImage ? '<span class="badge badge-muted" style="margin-top:4px;">📷 Có ảnh</span>' : ''}
        </td>
        <td data-label="Ngày giờ" class="post-time-cell" title="${esc(fmtTime(c.createdAt))}">${formatPostDateTimeHtml(c.createdAt)}</td>
      </tr>`;
    })
    .join('');
}

window.deleteCommentRecord = async (id) => {
  await api(`/api/comments/${encodeURIComponent(id)}`, 'DELETE');
};

function renderSlotChips() {
  const container = document.getElementById('slot-chips');
  if (!currentSlots.length) {
    container.innerHTML = '<span class="muted">Chưa có khoảng giờ nào — hãy chọn khoảng giờ bên dưới.</span>';
  } else {
    container.innerHTML = currentSlots
      .map(
        (slot) =>
          `<span class="slot-chip"><span class="slot-chip-icon" aria-hidden="true">🕐</span>${esc(formatSlotChipLabel(slot))}<button type="button" data-slot="${esc(slot)}" onclick="removeSlot(this.dataset.slot)" title="Xóa khoảng giờ">×</button></span>`
      )
      .join('');
  }
  document.getElementById('set-slots').value = currentSlots.join(', ');
}

window.removeSlot = (slot) => {
  currentSlots = currentSlots.filter((s) => s !== slot);
  renderSlotChips();
  setSettingsDirty(true);
};

function renderBumpSlotChips() {
  const container = document.getElementById('bump-slot-chips');
  if (!container) return;
  if (!currentBumpSlots.length) {
    container.innerHTML = '<span class="muted">Đang chạy tự động mỗi 60 phút — thêm khoảng giờ bên dưới nếu muốn chỉ chạy trong khung cố định.</span>';
  } else {
    container.innerHTML = currentBumpSlots
      .map(
        (slot) =>
          `<span class="slot-chip"><span class="slot-chip-icon" aria-hidden="true">🕐</span>${esc(formatSlotChipLabel(slot))}<button type="button" data-slot="${esc(slot)}" onclick="removeBumpSlot(this.dataset.slot)" title="Xóa khoảng giờ">×</button></span>`
      )
      .join('');
  }
  const hidden = document.getElementById('set-bump-slots');
  if (hidden) hidden.value = currentBumpSlots.join(', ');
}

window.removeBumpSlot = (slot) => {
  currentBumpSlots = currentBumpSlots.filter((s) => s !== slot);
  renderBumpSlotChips();
  setSettingsDirty(true);
};

function renderCrossSlotChips() {
  const container = document.getElementById('cross-slot-chips');
  if (!container) return;
  if (!currentCrossSlots.length) {
    container.innerHTML = '<span class="muted">Đang chạy tự động mỗi 60 phút — thêm khoảng giờ bên dưới nếu muốn chỉ chạy trong khung cố định.</span>';
  } else {
    container.innerHTML = currentCrossSlots
      .map(
        (slot) =>
          `<span class="slot-chip"><span class="slot-chip-icon" aria-hidden="true">🕐</span>${esc(formatSlotChipLabel(slot))}<button type="button" data-slot="${esc(slot)}" onclick="removeCrossSlot(this.dataset.slot)" title="Xóa khoảng giờ">×</button></span>`
      )
      .join('');
  }
  const hidden = document.getElementById('set-cross-slots');
  if (hidden) hidden.value = currentCrossSlots.join(', ');
}

window.removeCrossSlot = (slot) => {
  currentCrossSlots = currentCrossSlots.filter((s) => s !== slot);
  renderCrossSlotChips();
  setSettingsDirty(true);
};

function populate24hSelects(hourEl, minEl, defVal) {
  const [defH, defM] = (defVal || '08:00').split(':');
  hourEl.innerHTML = Array.from({ length: 24 }, (_, i) => {
    const v = String(i).padStart(2, '0');
    return `<option value="${v}" ${v === defH ? 'selected' : ''}>${v}g</option>`;
  }).join('');
  minEl.innerHTML = Array.from({ length: 12 }, (_, i) => {
    const v = String(i * 5).padStart(2, '0');
    return `<option value="${v}" ${v === defM ? 'selected' : ''}>${v}p</option>`;
  }).join('');
  if (!Array.from(minEl.options).some((o) => o.value === defM)) {
    const opt = document.createElement('option');
    opt.value = defM;
    opt.textContent = `${defM}p`;
    opt.selected = true;
    minEl.appendChild(opt);
  }
}

function init24hRangePicker(startHId, startMId, endHId, endMId, hiddenId, defStart, defEnd) {
  const shEl = document.getElementById(startHId);
  const smEl = document.getElementById(startMId);
  const ehEl = document.getElementById(endHId);
  const emEl = document.getElementById(endMId);
  const hiddenEl = document.getElementById(hiddenId);
  if (!shEl || !smEl || !ehEl || !emEl || !hiddenEl) return;

  populate24hSelects(shEl, smEl, defStart);
  populate24hSelects(ehEl, emEl, defEnd);

  const sync = () => {
    hiddenEl.value = `${shEl.value}:${smEl.value}-${ehEl.value}:${emEl.value}`;
  };
  [shEl, smEl, ehEl, emEl].forEach((el) => el.addEventListener('change', sync));
  sync();
}

init24hRangePicker('slot-start-hour-24', 'slot-start-min-24', 'slot-end-hour-24', 'slot-end-min-24', 'slot-new-time', '08:00', '10:00');
init24hRangePicker('bump-start-hour-24', 'bump-start-min-24', 'bump-end-hour-24', 'bump-end-min-24', 'bump-slot-new-time', '10:00', '12:00');
init24hRangePicker('cross-start-hour-24', 'cross-start-min-24', 'cross-end-hour-24', 'cross-end-min-24', 'cross-slot-new-time', '09:00', '11:30');

function addPostSlotValue(val) {
  const parsed = parseUiSlot(val);
  if (!parsed) {
    showToast('Giờ kết thúc phải lớn hơn giờ bắt đầu (VD: 08:00 → 10:00)');
    return;
  }
  if (!currentSlots.includes(parsed.canonical)) {
    currentSlots = sortUiSlots([...currentSlots, parsed.canonical]);
    renderSlotChips();
    setSettingsDirty(true);
    showToast(`Đã thêm khoảng giờ đăng ${formatSlotChipLabel(parsed.canonical)} — nhớ bấm "Lưu cài đặt"`);
  } else {
    showToast(`Khoảng giờ ${formatSlotChipLabel(parsed.canonical)} đã có trong danh sách`);
  }
}

function addBumpSlotValue(val) {
  const parsed = parseUiSlot(val);
  if (!parsed) {
    showToast('Giờ kết thúc phải lớn hơn giờ bắt đầu (VD: 10:00 → 12:00)');
    return;
  }
  if (!currentBumpSlots.includes(parsed.canonical)) {
    currentBumpSlots = sortUiSlots([...currentBumpSlots, parsed.canonical]);
    renderBumpSlotChips();
    setSettingsDirty(true);
    showToast(`Đã thêm khoảng giờ kéo bài ${formatSlotChipLabel(parsed.canonical)} — nhớ bấm "Lưu cài đặt"`);
  } else {
    showToast(`Khoảng giờ ${formatSlotChipLabel(parsed.canonical)} đã có trong danh sách`);
  }
}

function addCrossSlotValue(val) {
  const parsed = parseUiSlot(val);
  if (!parsed) {
    showToast('Giờ kết thúc phải lớn hơn giờ bắt đầu (VD: 09:00 → 11:30)');
    return;
  }
  if (!currentCrossSlots.includes(parsed.canonical)) {
    currentCrossSlots = sortUiSlots([...currentCrossSlots, parsed.canonical]);
    renderCrossSlotChips();
    setSettingsDirty(true);
    showToast(`Đã thêm khoảng giờ cmt chéo ${formatSlotChipLabel(parsed.canonical)} — nhớ bấm "Lưu cài đặt"`);
  } else {
    showToast(`Khoảng giờ ${formatSlotChipLabel(parsed.canonical)} đã có trong danh sách`);
  }
}

document.getElementById('btn-add-slot').onclick = () => {
  addPostSlotValue(document.getElementById('slot-new-time').value);
};

document.getElementById('btn-add-bump-slot').onclick = () => {
  addBumpSlotValue(document.getElementById('bump-slot-new-time').value);
};

document.getElementById('btn-add-cross-slot')?.addEventListener('click', () => {
  addCrossSlotValue(document.getElementById('cross-slot-new-time').value);
});

document.addEventListener('click', (e) => {
  const quickPost = e.target.closest('[data-quick-slot]');
  if (quickPost) {
    addPostSlotValue(quickPost.dataset.quickSlot);
    return;
  }
  const quickBump = e.target.closest('[data-quick-bump]');
  if (quickBump) {
    addBumpSlotValue(quickBump.dataset.quickBump);
    return;
  }
  const quickCross = e.target.closest('[data-quick-cross]');
  if (quickCross) {
    addCrossSlotValue(quickCross.dataset.quickCross);
  }
});

function renderSettings() {
  if (renderSettings._loaded) return;
  renderSettings._loaded = true;
  const s = state.settings;
  currentSlots = Array.isArray(s.dailyPostSlots) ? [...s.dailyPostSlots] : ['08:00-10:00', '13:30-15:30', '19:00-21:00'];
  renderSlotChips();
  currentBumpSlots = Array.isArray(s.dailyBumpSlots) ? [...s.dailyBumpSlots] : [];
  renderBumpSlotChips();
  currentCrossSlots = Array.isArray(s.dailyCrossCommentSlots) ? [...s.dailyCrossCommentSlots] : [];
  renderCrossSlotChips();
  document.getElementById('set-jitter').value = s.slotJitterMinutes ?? 10;
  document.getElementById('set-active-start').value = s.activeHoursStart || '07:00';
  document.getElementById('set-active-end').value = s.activeHoursEnd || '22:00';
  document.getElementById('set-realtime').checked = s.realtimeComments !== false;
  document.getElementById('set-scan-interval').value = s.notificationScanIntervalMinutes ?? 1;
  document.getElementById('set-bump-window').value = s.bumpWindowHours ?? 24;
  document.getElementById('set-bump-idle').value = s.bumpIdleHours ?? 6;
  document.getElementById('set-max-bumps-post').value = s.maxBumpsPerPost ?? 1;
  const crossEnabledEl = document.getElementById('set-cross-enabled');
  if (crossEnabledEl) crossEnabledEl.checked = s.crossCommentEnabled !== false;
  const crossWindowEl = document.getElementById('set-cross-window');
  if (crossWindowEl) crossWindowEl.value = s.crossCommentWindowHours ?? 120;
  const crossDelayEl = document.getElementById('set-cross-delay');
  if (crossDelayEl) crossDelayEl.value = s.crossCommentDelayMinutes ?? 10;
  const crossMaxPostEl = document.getElementById('set-cross-max-post');
  if (crossMaxPostEl) crossMaxPostEl.value = s.crossCommentMaxPerPost ?? 2;
  const crossMaxDayEl = document.getElementById('set-cross-max-day');
  if (crossMaxDayEl) crossMaxDayEl.value = s.crossCommentMaxPerDay ?? 25;
  document.getElementById('set-post-min').value = s.postDelayMinSec ?? 90;
  document.getElementById('set-post-max').value = s.postDelayMaxSec ?? 240;
  document.getElementById('set-cmt-min').value = s.commentDelayMinSec ?? 15;
  document.getElementById('set-cmt-max').value = s.commentDelayMaxSec ?? 45;
  document.getElementById('set-stagger-min').value = s.accountStaggerMinSec ?? 30;
  document.getElementById('set-stagger-max').value = s.accountStaggerMaxSec ?? 90;
  document.getElementById('set-strict-ip').checked = Boolean(s.strictIpIsolation);
  const onePerGroupEl = document.getElementById('set-one-post-per-group-day');
  if (onePerGroupEl) onePerGroupEl.checked = (s.maxPostsPerGroupPerDay ?? 1) === 1;
  const autoDisableEl = document.getElementById('set-auto-disable-moderated');
  if (autoDisableEl) autoDisableEl.checked = s.autoDisableModeratedGroups !== false;
  document.getElementById('set-limit-posts').value = s.maxPostsPerDay ?? 45;
  document.getElementById('set-limit-replies').value = s.maxRepliesPerDay ?? 50;
  document.getElementById('set-limit-bumps').value = s.maxBumpsPerDay ?? 15;
  document.getElementById('set-headless').checked = Boolean(s.headless);
  setSettingsDirty(false);
}

const settingsFormEl = document.getElementById('form-settings');
settingsFormEl.addEventListener('input', () => setSettingsDirty(true));
settingsFormEl.addEventListener('change', () => setSettingsDirty(true));

function highlightPreset(activeId) {
  ['preset-safe', 'preset-balanced', 'preset-fast'].forEach((id) => {
    const btn = document.getElementById(id);
    if (btn) btn.classList.toggle('active', id === activeId);
  });
}

// Presets
document.getElementById('preset-safe').onclick = () => {
  highlightPreset('preset-safe');
  currentSlots = ['08:00-10:00', '19:00-21:00'];
  renderSlotChips();
  document.getElementById('set-jitter').value = 12;
  document.getElementById('set-scan-interval').value = 15;
  document.getElementById('set-post-min').value = 120;
  document.getElementById('set-post-max').value = 260;
  document.getElementById('set-cmt-min').value = 20;
  document.getElementById('set-cmt-max').value = 50;
  document.getElementById('set-stagger-min').value = 45;
  document.getElementById('set-stagger-max').value = 120;
  document.getElementById('set-limit-posts').value = 30;
  document.getElementById('set-headless').checked = false;
  setSettingsDirty(true);
  showToast('Đã điền cấu hình An toàn cao — bấm "Lưu cài đặt" để áp dụng');
};

document.getElementById('preset-balanced').onclick = () => {
  highlightPreset('preset-balanced');
  currentSlots = ['08:00-10:00', '13:30-15:30', '19:00-21:00'];
  renderSlotChips();
  document.getElementById('set-jitter').value = 10;
  document.getElementById('set-scan-interval').value = 15;
  document.getElementById('set-post-min').value = 90;
  document.getElementById('set-post-max').value = 240;
  document.getElementById('set-cmt-min').value = 15;
  document.getElementById('set-cmt-max').value = 45;
  document.getElementById('set-stagger-min').value = 30;
  document.getElementById('set-stagger-max').value = 90;
  document.getElementById('set-limit-posts').value = 45;
  document.getElementById('set-headless').checked = false;
  setSettingsDirty(true);
  showToast('Đã điền cấu hình Cân bằng — bấm "Lưu cài đặt" để áp dụng');
};

document.getElementById('preset-fast').onclick = () => {
  highlightPreset('preset-fast');
  document.getElementById('set-jitter').value = 2;
  document.getElementById('set-scan-interval').value = 5;
  document.getElementById('set-post-min').value = 30;
  document.getElementById('set-post-max').value = 60;
  document.getElementById('set-cmt-min').value = 10;
  document.getElementById('set-cmt-max').value = 20;
  document.getElementById('set-stagger-min').value = 5;
  document.getElementById('set-stagger-max').value = 15;
  setSettingsDirty(true);
  showToast('Đã điền cấu hình Chạy thử nhanh — nhớ chỉnh lại chậm hơn khi chạy thật');
};

function renderLogs(logs) {
  filterState.logs = populateAccountFilter('log-filter-account', filterState.logs);
  const accMap = new Map((state?.accounts || []).map((a) => [a.id, a.name]));
  const filtered = logs.filter((l) => {
    if (filterState.logs && l.accountId !== filterState.logs) return false;
    if (filterState.logLevel && (l.level || 'info') !== filterState.logLevel) return false;
    return true;
  });

  const box = document.getElementById('log-list');
  if (!filtered.length) {
    const emptyText = logs.length
      ? 'Chưa có hoạt động nào khớp bộ lọc đang chọn.'
      : 'Chưa có hoạt động nào hôm nay.';
    box.innerHTML = `<div class="log-line"><span class="log-dot"></span><span class="log-msg">${emptyText}</span></div>`;
    return;
  }
  box.innerHTML = [...filtered]
    .reverse()
    .slice(0, 100)
    .map((l) => {
      const accName = l.accountId ? accMap.get(l.accountId) : '';
      const timeStr = new Date(l.ts).toLocaleTimeString('vi-VN');
      return `<div class="log-line log-${esc(l.level || 'info')}"><span class="log-dot"></span><span class="log-time">${esc(timeStr)}</span>${accName ? `<span class="log-acc">${esc(accName)}</span>` : ''}<span class="log-msg">${esc(l.message)}</span></div>`;
    })
    .join('');
}

// Settings Basic / Advanced mode toggle
const settingsModeTabs = document.getElementById('settings-mode-tabs');
if (settingsModeTabs) {
  settingsModeTabs.addEventListener('click', (e) => {
    const btn = e.target.closest('.pill-tab');
    if (!btn) return;
    const isAdv = btn.dataset.mode === 'advanced';
    settingsModeTabs.querySelectorAll('.pill-tab').forEach((b) => b.classList.toggle('active', b === btn));
    document.querySelectorAll('.settings-advanced-only').forEach((el) => {
      el.classList.toggle('hidden', !isAdv);
    });
  });
}

// Visual 3-card Template Type Picker synced with #tpl-type
const TPL_HINTS = {
  post: {
    placeholder: 'Ví dụ: {Chào|Xin chào} cả nhà! Bên em đang có xe ghép giá tốt, {liên hệ|gọi ngay} SĐT 0909... {ạ|nhé}!',
    hint: 'Mẹo: Dùng <code>{A|B}</code> để mỗi lần đăng tool tự chọn ngẫu nhiên 1 từ giúp bài tự nhiên hơn.',
  },
  reply: {
    placeholder: 'Ví dụ: {Dạ chào|Chào} {anh/chị|bạn}, mời {anh/chị|bạn} gọi/nhắn Zalo 0909... để em hỗ trợ ngay {ạ|nhé}!',
    hint: 'Mẫu này dùng để tự động trả lời ngay khi có khách bình luận vào bài viết của bạn.',
  },
  bump: {
    placeholder: 'Ví dụ: {Up bài|Chấm nhẹ|Đẩy tương tác} cho bài đỡ trôi {ạ|nhé}!',
    hint: 'Mẫu này dùng để tự bình luận lại vào bài viết cũ của chính bạn cho bài nổi lên đầu nhóm.',
  },
  cross: {
    placeholder: 'Ví dụ: {Cho mình hỏi giá|Còn chỗ không bạn|Ib mình nhé|Up phụ bạn} {ạ|nhé}!',
    hint: 'Mẫu dùng khi nick khác tự động vào bình luận chéo bài của nick này. Nếu chưa tạo mẫu riêng, tool tự dùng mẫu Bình luận lại.',
  },
};

function syncTemplateTypeUi(val) {
  const select = document.getElementById('tpl-type');
  if (select && select.value !== val) select.value = val;
  document.querySelectorAll('#tpl-type-cards .type-card').forEach((c) => {
    c.classList.toggle('active', c.dataset.value === val);
  });
  const cfg = TPL_HINTS[val] || TPL_HINTS.post;
  const textarea = document.getElementById('tpl-text');
  const hintEl = document.getElementById('tpl-context-hint');
  if (textarea) textarea.placeholder = cfg.placeholder;
  if (hintEl) hintEl.innerHTML = cfg.hint;
}

const tplTypeCards = document.getElementById('tpl-type-cards');
if (tplTypeCards) {
  tplTypeCards.addEventListener('click', (e) => {
    const card = e.target.closest('.type-card');
    if (!card) return;
    syncTemplateTypeUi(card.dataset.value || 'post');
  });
}
document.getElementById('tpl-type')?.addEventListener('change', (e) => {
  syncTemplateTypeUi(e.target.value || 'post');
});

// Pill Tabs (Logs, Templates, Posts)
const logLevelTabs = document.getElementById('log-level-tabs');
if (logLevelTabs) {
  logLevelTabs.addEventListener('click', (e) => {
    const btn = e.target.closest('.pill-tab');
    if (!btn) return;
    filterState.logLevel = btn.dataset.level || '';
    logLevelTabs.querySelectorAll('.pill-tab').forEach((b) => b.classList.toggle('active', b === btn));
    if (state) renderLogs(state.logs || []);
  });
}

const tplFilterTabs = document.getElementById('tpl-filter-tabs');
if (tplFilterTabs) {
  tplFilterTabs.addEventListener('click', (e) => {
    const btn = e.target.closest('.pill-tab');
    if (!btn) return;
    filterState.templateType = btn.dataset.type || 'all';
    tplFilterTabs.querySelectorAll('.pill-tab').forEach((b) => b.classList.toggle('active', b === btn));
    if (state) renderTemplates();
  });
}

const postsStatusTabs = document.getElementById('posts-status-tabs');
if (postsStatusTabs) {
  postsStatusTabs.addEventListener('click', (e) => {
    const btn = e.target.closest('.pill-tab');
    if (!btn) return;
    filterState.postsStatus = btn.dataset.status || '';
    postsStatusTabs.querySelectorAll('.pill-tab').forEach((b) => b.classList.toggle('active', b === btn));
    if (state) renderPosts();
  });
}

const postsDateTabs = document.getElementById('posts-date-tabs');
const postsDateInput = document.getElementById('posts-filter-date');
const postsMonthInput = document.getElementById('posts-filter-month');
const clearPostsDateBtn = document.getElementById('btn-clear-posts-date');

function syncPostDateTabsUi(activeRange) {
  if (!postsDateTabs) return;
  postsDateTabs.querySelectorAll('.pill-tab').forEach((b) => {
    b.classList.toggle('active', (b.dataset.range || '') === activeRange);
  });
}

if (postsDateTabs) {
  postsDateTabs.addEventListener('click', (e) => {
    const btn = e.target.closest('.pill-tab');
    if (!btn) return;
    filterState.postsDateRange = btn.dataset.range || '';
    filterState.postsDate = '';
    filterState.postsMonth = '';
    if (postsDateInput) postsDateInput.value = '';
    if (postsMonthInput) postsMonthInput.value = '';
    syncPostDateTabsUi(filterState.postsDateRange);
    if (state) renderPosts();
  });
}

if (postsDateInput) {
  postsDateInput.addEventListener('change', (e) => {
    filterState.postsDate = e.target.value || '';
    filterState.postsMonth = '';
    filterState.postsDateRange = '';
    if (postsMonthInput) postsMonthInput.value = '';
    syncPostDateTabsUi(filterState.postsDate ? '__custom__' : '');
    if (state) renderPosts();
  });
}

if (postsMonthInput) {
  postsMonthInput.addEventListener('change', (e) => {
    filterState.postsMonth = e.target.value || '';
    filterState.postsDate = '';
    filterState.postsDateRange = '';
    if (postsDateInput) postsDateInput.value = '';
    syncPostDateTabsUi(filterState.postsMonth ? '__custom__' : '');
    if (state) renderPosts();
  });
}

if (clearPostsDateBtn) {
  clearPostsDateBtn.addEventListener('click', () => {
    filterState.postsDate = '';
    filterState.postsMonth = '';
    filterState.postsDateRange = '';
    if (postsDateInput) postsDateInput.value = '';
    if (postsMonthInput) postsMonthInput.value = '';
    syncPostDateTabsUi('');
    if (state) renderPosts();
  });
}

// Spintax quick-insert chips
const spintaxChips = document.getElementById('spintax-chips');
if (spintaxChips) {
  spintaxChips.addEventListener('click', (e) => {
    const btn = e.target.closest('.mini-chip');
    if (!btn) return;
    const snippet = btn.dataset.insert || '';
    const textarea = document.getElementById('tpl-text');
    if (!textarea || !snippet) return;
    const start = typeof textarea.selectionStart === 'number' ? textarea.selectionStart : textarea.value.length;
    const end = typeof textarea.selectionEnd === 'number' ? textarea.selectionEnd : textarea.value.length;
    const before = textarea.value.slice(0, start);
    const after = textarea.value.slice(end);
    const padLeft = before && !/\s$/.test(before) ? ' ' : '';
    const padRight = after && !/^\s/.test(after) ? ' ' : '';
    textarea.value = before + padLeft + snippet + padRight + after;
    const nextPos = (before + padLeft + snippet).length;
    textarea.focus();
    textarea.setSelectionRange(nextPos, nextPos);
  });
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
window.openAccountFacebook = async (id) => {
  const acc = state?.accounts?.find((a) => a.id === id);
  const label = acc?.name || 'tài khoản';
  showToast(`Đang mở Facebook cho "${label}"...`);
  try {
    const res = await api(`/api/accounts/${encodeURIComponent(id)}/browser/open`, 'POST');
    if (res.error) showToast(res.error);
    else showToast(`Đã mở Facebook "${label}" — đóng cửa sổ Chrome khi dùng xong để tool tự chạy tiếp.`);
  } catch (err) {
    showToast(err.message);
  }
};

window.closeAccountFacebook = async (id) => {
  try {
    await api(`/api/accounts/${encodeURIComponent(id)}/browser/close`, 'POST');
    showToast('Đã đóng cửa sổ Facebook.');
  } catch (err) {
    showToast(err.message);
  }
};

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
  await api(`/api/groups/${id}`, 'PUT', { enabled, ...(enabled ? { disabledReason: '' } : {}) });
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
window.copyPostUrl = async (url) => {
  if (!url) return;
  try {
    await navigator.clipboard.writeText(url);
    showToast('Đã copy link bài viết');
  } catch {
    prompt('Copy link bài viết:', url);
  }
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
  showToast('Đã đưa lệnh bình luận lại bài viết vào hàng đợi');
};
document.getElementById('btn-cross-comment-now')?.addEventListener('click', async () => {
  await api('/api/actions/cross-comment-now', 'POST', {});
  showToast('Đã đưa lệnh bình luận chéo giữa các nick vào hàng đợi');
});
document.getElementById('btn-posts-cross-now')?.addEventListener('click', async () => {
  let targetDate = '';
  if (filterState.postsDate) {
    targetDate = filterState.postsDate;
  } else if (filterState.postsDateRange === 'today') {
    targetDate = toLocalDateStr(Date.now());
  } else if (filterState.postsDateRange === 'yesterday') {
    const now = new Date();
    targetDate = toLocalDateStr(new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1).getTime());
  }
  await api('/api/actions/cross-comment-now', 'POST', targetDate ? { targetDate } : {});
  showToast(
    targetDate
      ? `Đã đưa lệnh cmt chéo cho các bài ngày ${targetDate.split('-').reverse().join('/')} vào hàng đợi`
      : 'Đã đưa lệnh bình luận chéo giữa các nick vào hàng đợi'
  );
});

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
  const val = e.target.value;
  activeGroupAccountTab = val || '__ALL__';
  filterState.groups = val;
  if (state) renderGroups();
});
document.getElementById('scan-group-account').addEventListener('change', (e) => {
  const val = e.target.value;
  if (val) {
    activeGroupAccountTab = val;
    filterState.groups = val;
    const bulkSel = document.getElementById('bulk-group-account');
    if (bulkSel) bulkSel.value = val;
  }
  if (state) renderGroups();
});
const groupsSearchEl = document.getElementById('groups-search-input');
if (groupsSearchEl) {
  groupsSearchEl.addEventListener('input', (e) => {
    filterState.groupsQuery = e.target.value || '';
    if (state) renderGroups();
  });
}
document.getElementById('posts-filter-account').addEventListener('change', (e) => {
  filterState.posts = e.target.value;
  if (state) renderPosts();
});
document.getElementById('comments-filter-account')?.addEventListener('change', (e) => {
  filterState.commentsAccount = e.target.value;
  if (state) renderComments();
});
document.getElementById('comments-search-input')?.addEventListener('input', (e) => {
  filterState.commentsQuery = e.target.value || '';
  if (state) renderComments();
});
const commentsTypeTabs = document.getElementById('comments-type-tabs');
if (commentsTypeTabs) {
  commentsTypeTabs.addEventListener('click', (e) => {
    const btn = e.target.closest('.pill-tab');
    if (!btn) return;
    filterState.commentsType = btn.dataset.type || '';
    commentsTypeTabs.querySelectorAll('.pill-tab').forEach((b) => b.classList.toggle('active', b === btn));
    if (state) renderComments();
  });
}
const commentsDateTabs = document.getElementById('comments-date-tabs');
const commentsDateInput = document.getElementById('comments-filter-date');
const commentsMonthInput = document.getElementById('comments-filter-month');
const clearCommentsDateBtn = document.getElementById('btn-clear-comments-date');
function syncCommentDateTabsUi(activeRange) {
  if (!commentsDateTabs) return;
  commentsDateTabs.querySelectorAll('.pill-tab').forEach((b) => {
    b.classList.toggle('active', (b.dataset.range || '') === activeRange);
  });
}
if (commentsDateTabs) {
  commentsDateTabs.addEventListener('click', (e) => {
    const btn = e.target.closest('.pill-tab');
    if (!btn) return;
    filterState.commentsDateRange = btn.dataset.range || '';
    filterState.commentsDate = '';
    filterState.commentsMonth = '';
    if (commentsDateInput) commentsDateInput.value = '';
    if (commentsMonthInput) commentsMonthInput.value = '';
    syncCommentDateTabsUi(filterState.commentsDateRange);
    if (state) renderComments();
  });
}
commentsDateInput?.addEventListener('change', (e) => {
  filterState.commentsDate = e.target.value || '';
  filterState.commentsMonth = '';
  filterState.commentsDateRange = '';
  if (commentsMonthInput) commentsMonthInput.value = '';
  syncCommentDateTabsUi(filterState.commentsDate ? '__custom__' : '');
  if (state) renderComments();
});
commentsMonthInput?.addEventListener('change', (e) => {
  filterState.commentsMonth = e.target.value || '';
  filterState.commentsDate = '';
  filterState.commentsDateRange = '';
  if (commentsDateInput) commentsDateInput.value = '';
  syncCommentDateTabsUi(filterState.commentsMonth ? '__custom__' : '');
  if (state) renderComments();
});
clearCommentsDateBtn?.addEventListener('click', () => {
  filterState.commentsDate = '';
  filterState.commentsMonth = '';
  filterState.commentsDateRange = '';
  if (commentsDateInput) commentsDateInput.value = '';
  if (commentsMonthInput) commentsMonthInput.value = '';
  syncCommentDateTabsUi('');
  if (state) renderComments();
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

function getActiveScanAccountId() {
  if (activeGroupAccountTab && activeGroupAccountTab !== '__ALL__') return activeGroupAccountTab;
  return document.getElementById('scan-group-account')?.value || '';
}

function openScanModal() {
  scanModalOpen = true;
  renderScannedGroups();
  const searchInput = document.getElementById('scanned-groups-search');
  if (searchInput) setTimeout(() => searchInput.focus(), 40);
}

function closeScanModal() {
  scanModalOpen = false;
  const panel = document.getElementById('scanned-groups-panel');
  if (panel) panel.classList.add('hidden');
}

function openTemplateModal() {
  const modal = document.getElementById('tpl-modal');
  if (!modal) return;
  if (['post', 'reply', 'bump', 'cross'].includes(filterState.templateType)) {
    syncTemplateTypeUi(filterState.templateType);
  }
  modal.classList.remove('hidden');
  const textarea = document.getElementById('tpl-text');
  if (textarea) setTimeout(() => textarea.focus(), 40);
}

function closeTemplateModal() {
  const modal = document.getElementById('tpl-modal');
  if (modal) modal.classList.add('hidden');
}

document.getElementById('btn-open-scan-modal')?.addEventListener('click', () => openScanModal());
document.getElementById('btn-close-scan-modal')?.addEventListener('click', () => closeScanModal());
document.getElementById('btn-close-scan-modal-2')?.addEventListener('click', () => closeScanModal());
document.getElementById('scanned-groups-panel')?.addEventListener('click', (e) => {
  if (e.target.id === 'scanned-groups-panel') closeScanModal();
});

document.getElementById('btn-open-tpl-modal')?.addEventListener('click', () => openTemplateModal());
document.getElementById('btn-close-tpl-modal')?.addEventListener('click', () => closeTemplateModal());
document.getElementById('btn-close-tpl-modal-2')?.addEventListener('click', () => closeTemplateModal());
document.getElementById('tpl-modal')?.addEventListener('click', (e) => {
  if (e.target.id === 'tpl-modal') closeTemplateModal();
});

document.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape') return;
  closeMobileDrawer();
  if (openAccountMenuId) {
    openAccountMenuId = null;
    if (state) renderAccounts();
  }
  if (scanModalOpen) closeScanModal();
  const tplModal = document.getElementById('tpl-modal');
  if (tplModal && !tplModal.classList.contains('hidden')) closeTemplateModal();
});

function getFilteredScannedGroups(scanState) {
  const query = (document.getElementById('scanned-groups-search')?.value || '').trim().toLowerCase();
  return scanState.groups.filter(
    (g) => !query || g.name.toLowerCase().includes(query) || g.url.toLowerCase().includes(query)
  );
}

function renderScannedGroups() {
  const accountId = getActiveScanAccountId();
  const scanState = getAccountScanState(accountId);
  const panel = document.getElementById('scanned-groups-panel');
  const openBtn = document.getElementById('btn-open-scan-modal');
  const listEl = document.getElementById('scanned-groups-list');
  const importBtn = document.getElementById('btn-scan-import');
  const selectAllBtn = document.getElementById('btn-scan-select-all');
  const scanBtn = document.getElementById('btn-scan-groups');
  const statusEl = document.getElementById('scan-groups-status');
  const modalTitle = document.getElementById('scan-modal-title');
  const modalCountInfo = document.getElementById('scan-modal-count-info');
  const query = (document.getElementById('scanned-groups-search')?.value || '').trim();

  if (scanBtn) scanBtn.disabled = !accountId || scanState.scanning;
  if (statusEl) {
    statusEl.textContent =
      scanState.status || 'Bấm nút bên phải để tool tự lấy danh sách nhóm từ Facebook';
  }
  if (openBtn) {
    if (scanState.groups.length > 0) {
      openBtn.classList.remove('hidden');
      openBtn.textContent = `Mở danh sách vừa quét (${scanState.groups.length})`;
    } else {
      openBtn.classList.add('hidden');
    }
  }

  if (scanState.groups.length === 0 || !scanModalOpen) {
    panel.classList.add('hidden');
    return;
  }
  panel.classList.remove('hidden');

  const filtered = getFilteredScannedGroups(scanState);
  const filteredUnaddedCount = filtered.filter((g) => !g.alreadyAdded).length;
  const accName = state?.accounts?.find((a) => a.id === accountId)?.name || 'nick này';

  if (modalTitle) modalTitle.textContent = `Chọn nhóm để thêm vào "${accName}"`;
  if (modalCountInfo) {
    modalCountInfo.textContent = `Đang hiển thị ${filtered.length}/${scanState.groups.length} nhóm • Đã tick ${scanState.selected.size} nhóm`;
  }
  if (selectAllBtn) {
    selectAllBtn.textContent = query
      ? `Tick ${filteredUnaddedCount} nhóm đang lọc`
      : `Tick tất cả chưa thêm (${filteredUnaddedCount})`;
    selectAllBtn.disabled = filteredUnaddedCount === 0;
  }
  importBtn.textContent = `Thêm (${scanState.selected.size}) nhóm vào ${accName}`;
  importBtn.disabled = scanState.selected.size === 0;

  if (filtered.length === 0) {
    listEl.innerHTML = '<div class="muted" style="grid-column:1/-1; text-align:center; padding:24px;">Không tìm thấy nhóm nào khớp từ khóa đang nhập.</div>';
    return;
  }

  listEl.innerHTML = filtered
    .map((g) => {
      const checked = scanState.selected.has(g.url);
      const others = Array.isArray(g.usedByOtherAccounts) ? g.usedByOtherAccounts : [];
      return `
      <label class="scanned-item ${checked ? 'selected' : ''} ${g.alreadyAdded ? 'added' : ''}" title="${esc(g.url)}">
        <input type="checkbox" ${checked ? 'checked' : ''} ${g.alreadyAdded ? 'disabled' : ''} data-acc="${esc(accountId)}" data-url="${esc(g.url)}" onchange="toggleScannedGroup(this.dataset.acc, this.dataset.url, this.checked)" />
        <div class="scanned-info">
          <div class="scanned-name">
            <span>${esc(g.name)}</span>
            ${g.alreadyAdded ? '<span class="badge badge-muted">Đã có</span>' : ''}
            ${others.length > 0 ? `<span class="badge-shared">🤝 Nhóm chung: ${esc(others.join(', '))}</span>` : ''}
          </div>
        </div>
      </label>`;
    })
    .join('');
}

window.toggleScannedGroup = (accountId, url, checked) => {
  const scanState = getAccountScanState(accountId);
  if (checked) scanState.selected.add(url);
  else scanState.selected.delete(url);
  renderScannedGroups();
};

document.getElementById('scanned-groups-search').oninput = () => renderScannedGroups();

document.getElementById('btn-scan-select-all').onclick = () => {
  const scanState = getAccountScanState(getActiveScanAccountId());
  const filtered = getFilteredScannedGroups(scanState);
  let added = 0;
  for (const g of filtered) {
    if (!g.alreadyAdded && !scanState.selected.has(g.url)) {
      scanState.selected.add(g.url);
      added += 1;
    }
  }
  renderScannedGroups();
  if (added > 0) showToast(`Đã tick ${added} nhóm khớp bộ lọc`);
};

document.getElementById('btn-scan-clear-all').onclick = () => {
  const scanState = getAccountScanState(getActiveScanAccountId());
  scanState.selected.clear();
  renderScannedGroups();
};

async function scanAccountGroups(accountId) {
  const acc = state?.accounts?.find((a) => a.id === accountId);
  if (!accountId || !acc) return showToast('Vui lòng thêm và đăng nhập tài khoản trước');
  const scanState = getAccountScanState(accountId);
  if (scanState.scanning) return;

  scanState.scanning = true;
  scanState.status = `Đang mở Chrome cuộn và quét toàn bộ nhóm của "${acc.name}"... (có thể mất 15–60 giây)`;
  renderGroupAccountTabs();
  renderScannedGroups();

  try {
    const res = await api(`/api/accounts/${encodeURIComponent(accountId)}/scan-groups`, 'POST');
    scanState.groups = res.groups || [];
    scanState.selected.clear();
    scanState.status = `Đã tìm thấy ${scanState.groups.length} nhóm của "${acc.name}". Bấm "Mở danh sách vừa quét" để chọn nhóm.`;
    if (scanState.groups.length === 0) {
      showToast(`Không tìm thấy nhóm nào cho "${acc.name}" — hãy kiểm tra nick đã đăng nhập chưa`);
    } else {
      showToast(`Đã quét xong ${scanState.groups.length} nhóm cho "${acc.name}"!`);
      if (getActiveScanAccountId() === accountId) {
        scanModalOpen = true;
      }
    }
  } catch (err) {
    scanState.status = `Lỗi quét nhóm: ${err.message}`;
    showToast(`[${acc.name}] ${err.message}`);
  } finally {
    scanState.scanning = false;
    renderGroupAccountTabs();
    renderScannedGroups();
  }
}

document.getElementById('btn-scan-groups').onclick = () => {
  const accountId = getActiveScanAccountId();
  if (!accountId) return showToast('Vui lòng thêm và đăng nhập tài khoản trước');
  scanAccountGroups(accountId);
};

document.getElementById('btn-scan-all-groups').onclick = async () => {
  const eligible = (state?.accounts || []).filter(
    (a) => a.enabled !== false && a.status !== 'NOT_LOGGED_IN' && a.status !== 'NEEDS_ATTENTION'
  );
  if (eligible.length === 0) {
    return showToast('Chưa có tài khoản nào sẵn sàng (đã đăng nhập) để quét song song');
  }
  const btn = document.getElementById('btn-scan-all-groups');
  btn.disabled = true;
  showToast(`Đang quét song song nhóm cho ${eligible.length} tài khoản...`);
  try {
    await Promise.allSettled(eligible.map((a) => scanAccountGroups(a.id)));
  } finally {
    btn.disabled = false;
  }
};

document.getElementById('btn-post-account-now').onclick = async () => {
  const accountId = getActiveScanAccountId();
  const acc = state?.accounts?.find((a) => a.id === accountId);
  if (!accountId || !acc) return showToast('Vui lòng chọn 1 tài khoản cụ thể');
  await api('/api/actions/post-now', 'POST', { accountId });
  showToast(`Đã đưa lệnh đăng bài riêng cho "${acc.name}" vào hàng đợi`);
};

document.getElementById('btn-scan-import').onclick = async () => {
  const accountId = getActiveScanAccountId();
  const scanState = getAccountScanState(accountId);
  const items = scanState.groups.filter((g) => scanState.selected.has(g.url));
  if (!accountId || items.length === 0) return;
  const res = await api('/api/groups/bulk', 'POST', { accountId, items });
  for (const g of scanState.groups) {
    if (scanState.selected.has(g.url)) g.alreadyAdded = true;
  }
  scanState.selected.clear();
  closeScanModal();
  renderScannedGroups();
  const accName = state?.accounts?.find((a) => a.id === accountId)?.name || 'tài khoản';
  showToast(`Đã thêm ${res.added.length} nhóm vào "${accName}"!`);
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
        <img src="/api/media/${encodeURIComponent(img)}" alt="Ảnh mẫu" title="Bấm để phóng to" />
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

async function handleDraftImageUpload(files) {
  try {
    const added = await uploadImageFiles(files);
    if (added.length > 0) {
      draftTemplateImages = [...draftTemplateImages, ...added];
      renderDraftTemplateThumbs();
      showToast(`Đã tải lên ${added.length} ảnh`);
    }
  } catch (err) {
    showToast(err.message);
  }
}

document.getElementById('btn-pick-tpl-images').onclick = (e) => {
  e.stopPropagation();
  const input = document.getElementById('tpl-images-input');
  input.value = '';
  input.click();
};

const dropzoneEl = document.getElementById('tpl-dropzone');
if (dropzoneEl) {
  dropzoneEl.addEventListener('click', (e) => {
    if (e.target.closest('button')) return;
    const input = document.getElementById('tpl-images-input');
    input.value = '';
    input.click();
  });
  ['dragenter', 'dragover'].forEach((ev) => {
    dropzoneEl.addEventListener(ev, (e) => {
      e.preventDefault();
      dropzoneEl.classList.add('is-dragover');
    });
  });
  ['dragleave', 'drop'].forEach((ev) => {
    dropzoneEl.addEventListener(ev, (e) => {
      e.preventDefault();
      dropzoneEl.classList.remove('is-dragover');
    });
  });
  dropzoneEl.addEventListener('drop', (e) => {
    const files = e.dataTransfer?.files;
    if (files && files.length > 0) handleDraftImageUpload(files);
  });
}

document.getElementById('tpl-images-input').onchange = async (e) => {
  try {
    await handleDraftImageUpload(e.target.files);
  } finally {
    e.target.value = '';
  }
};

document.getElementById('tpl-existing-image-input').onchange = async (e) => {
  const id = addingImageTemplateId;
  addingImageTemplateId = null;
  if (!id) {
    e.target.value = '';
    return;
  }
  const tpl = state?.templates?.find((t) => t.id === id);
  if (!tpl) {
    e.target.value = '';
    return;
  }
  try {
    const added = await uploadImageFiles(e.target.files);
    if (added.length > 0) {
      const nextImages = [...(tpl.images || []), ...added];
      await api(`/api/templates/${encodeURIComponent(id)}`, 'PUT', { images: nextImages });
      showToast(`Đã thêm ${added.length} ảnh vào mẫu`);
    }
  } catch (err) {
    showToast(err.message);
  } finally {
    e.target.value = '';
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
    closeTemplateModal();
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
      dailyBumpSlots: currentBumpSlots,
      dailyCrossCommentSlots: currentCrossSlots,
      slotJitterMinutes: Number(document.getElementById('set-jitter').value),
      activeHoursStart: document.getElementById('set-active-start').value,
      activeHoursEnd: document.getElementById('set-active-end').value,
      realtimeComments: document.getElementById('set-realtime').checked,
      notificationScanIntervalMinutes: Number(document.getElementById('set-scan-interval').value),
      bumpWindowHours: Number(document.getElementById('set-bump-window').value),
      bumpIdleHours: Number(document.getElementById('set-bump-idle').value),
      maxBumpsPerPost: Number(document.getElementById('set-max-bumps-post').value),
      crossCommentEnabled: document.getElementById('set-cross-enabled')?.checked !== false,
      crossCommentWindowHours: Number(document.getElementById('set-cross-window')?.value || 120),
      crossCommentDelayMinutes: Number(document.getElementById('set-cross-delay')?.value ?? 10),
      crossCommentMaxPerPost: Number(document.getElementById('set-cross-max-post')?.value || 2),
      crossCommentMaxPerDay: Number(document.getElementById('set-cross-max-day')?.value || 25),
      postDelayMinSec: Number(document.getElementById('set-post-min').value),
      postDelayMaxSec: Number(document.getElementById('set-post-max').value),
      commentDelayMinSec: Number(document.getElementById('set-cmt-min').value),
      commentDelayMaxSec: Number(document.getElementById('set-cmt-max').value),
      accountStaggerMinSec: Number(document.getElementById('set-stagger-min').value),
      accountStaggerMaxSec: Number(document.getElementById('set-stagger-max').value),
      strictIpIsolation: document.getElementById('set-strict-ip').checked,
      maxPostsPerGroupPerDay: document.getElementById('set-one-post-per-group-day')?.checked !== false ? 1 : 0,
      autoDisableModeratedGroups: document.getElementById('set-auto-disable-moderated')?.checked !== false,
      maxPostsPerDay: Number(document.getElementById('set-limit-posts').value),
      maxRepliesPerDay: Number(document.getElementById('set-limit-replies').value),
      maxBumpsPerDay: Number(document.getElementById('set-limit-bumps').value),
      headless: document.getElementById('set-headless').checked,
    });
    setSettingsDirty(false);
    showToast('Đã lưu cài đặt thành công!');
  } catch (err) {
    showToast(err.message);
  }
};

function connectEvents() {
  const sse = new EventSource('/api/events');
  const statusEl = document.getElementById('sse-status');
  sse.onopen = () => {
    statusEl.classList.remove('is-error');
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
    statusEl.classList.add('is-error');
    statusEl.textContent = 'Mất kết nối, đang thử lại...';
  };
}

api('/api/state').then((data) => {
  state = data;
  renderAll();
  connectEvents();
});
