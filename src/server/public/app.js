let state = null;
let currentSlots = ['08:30', '14:00', '19:30'];
let scannedGroups = [];
let scannedSelected = new Set();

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
    .replace(/"/g, '&quot;');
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
    <div class="stat-card"><div class="stat-label">Bài đã đăng hôm nay</div><div class="stat-value">${totals.posts}</div><div class="stat-sub">Lịch: ${(state.settings.dailyPostSlots || []).join(', ') || 'Chưa đặt'}</div></div>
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
            const pPct = Math.min(100, Math.round(((a.todayStats?.posts || 0) / (s.maxPostsPerDay || 45)) * 100));
            const rPct = Math.min(100, Math.round(((a.todayStats?.replies || 0) / (s.maxRepliesPerDay || 50)) * 100));
            const bPct = Math.min(100, Math.round(((a.todayStats?.bumps || 0) / (s.maxBumpsPerDay || 15)) * 100));
            return `
            <div class="card">
              <div class="card-head">
                <div>
                  <strong>${esc(a.name)}</strong>
                  <div class="muted">${esc(a.fbProfileName || 'Chưa liên kết tên Facebook')} ${a.realtimeListening ? '• <span style="color:var(--ok);font-weight:600;">Real-time đang lắng nghe</span>' : ''}</div>
                </div>
                <span class="badge ${cls}">${label}</span>
              </div>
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

function renderAccounts() {
  const el = document.getElementById('accounts-list');
  if (state.accounts.length === 0) {
    el.innerHTML = '<div class="card muted">Chưa có tài khoản Facebook nào.</div>';
  } else {
    el.innerHTML = state.accounts
      .map((a) => {
        const [label, cls] = STATUS_LABELS[a.status] || ['Không rõ', 'badge-muted'];
        return `
        <div class="card">
          <div class="card-head">
            <div>
              <strong>${esc(a.name)}</strong>
              <div class="muted">${esc(a.fbProfileName || '')} ${a.fbProfileUrl ? `• <a href="${esc(a.fbProfileUrl)}" target="_blank">Trang cá nhân</a>` : ''}</div>
            </div>
            <span class="badge ${cls}">${label}</span>
          </div>
          ${a.statusNote ? `<p class="muted" style="color:var(--danger);margin-bottom:10px;">${esc(a.statusNote)}</p>` : ''}
          <div class="actions-row">
            <button class="btn btn-primary btn-sm" onclick="accAction('${a.id}', 'login/open')">Mở Chrome đăng nhập</button>
            <button class="btn btn-ok btn-sm" onclick="accAction('${a.id}', 'login/finish')">Xác nhận đã đăng nhập</button>
            <button class="btn btn-outline btn-sm" onclick="accAction('${a.id}', 'check')">Kiểm tra</button>
            ${a.status === 'NEEDS_ATTENTION' || a.status === 'PAUSED' ? `<button class="btn btn-warn btn-sm" onclick="accAction('${a.id}', 'resume')">Tiếp tục</button>` : ''}
            <button class="btn btn-danger btn-sm" onclick="deleteAccount('${a.id}')">Xóa</button>
          </div>
        </div>`;
      })
      .join('');
  }

  const options = state.accounts.map((a) => `<option value="${esc(a.id)}">${esc(a.name)}</option>`).join('');
  const fallbackOpt = '<option value="">-- Thêm tài khoản trước --</option>';
  document.getElementById('scan-group-account').innerHTML = options || fallbackOpt;
  document.getElementById('bulk-group-account').innerHTML = options || fallbackOpt;
  document.getElementById('manual-post-account').innerHTML = options || fallbackOpt;
}

function renderGroups() {
  const accMap = new Map(state.accounts.map((a) => [a.id, a.name]));
  const tbody = document.getElementById('groups-tbody');
  if (state.groups.length === 0) {
    tbody.innerHTML = '<tr><td colspan="5" class="muted">Chưa có nhóm nào. Hãy dán link nhóm ở phía trên.</td></tr>';
    return;
  }
  tbody.innerHTML = state.groups
    .map(
      (g) => `
    <tr>
      <td><a href="${esc(g.url)}" target="_blank"><strong>${esc(g.name || g.url)}</strong></a><div class="muted">${esc(g.url)}</div></td>
      <td>${esc(accMap.get(g.accountId) || 'Chưa gán')}</td>
      <td>${fmtTime(g.lastPostedAt)}</td>
      <td><span class="badge ${g.enabled ? 'badge-ready' : 'badge-muted'}">${g.enabled ? 'Đang bật' : 'Đã tắt'}</span></td>
      <td>
        <div class="actions-row">
          <button class="btn btn-outline btn-sm" onclick="toggleGroup('${g.id}', ${!g.enabled})">${g.enabled ? 'Tắt' : 'Bật'}</button>
          <button class="btn btn-danger btn-sm" onclick="deleteGroup('${g.id}')">Xóa</button>
        </div>
      </td>
    </tr>`
    )
    .join('');
}

function renderTemplates() {
  const sections = [
    ['post', 'Mẫu bài đăng (chỉ chữ)'],
    ['reply', 'Mẫu trả lời bình luận khách (nhắn SĐT)'],
    ['bump', 'Mẫu bình luận đẩy bài cũ'],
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
                .map(
                  (t) => `
              <div style="border-top:1px solid var(--border); padding:12px 0; display:flex; justify-content:space-between; align-items:flex-start; gap:14px;">
                <div style="white-space:pre-wrap; flex:1;">${esc(t.text)}</div>
                <div class="actions-row">
                  <button class="btn btn-outline btn-sm" onclick="toggleTemplate('${t.id}', ${!t.enabled})">${t.enabled ? 'Đang bật' : 'Đang tắt'}</button>
                  <button class="btn btn-danger btn-sm" onclick="deleteTemplate('${t.id}')">Xóa</button>
                </div>
              </div>`
                )
                .join('')
        }
      </div>`;
    })
    .join('');
}

function renderPosts() {
  const tbody = document.getElementById('posts-tbody');
  if (state.posts.length === 0) {
    tbody.innerHTML = '<tr><td colspan="6" class="muted">Chưa có bài viết nào được ghi nhận.</td></tr>';
    return;
  }
  tbody.innerHTML = state.posts
    .map((p) => {
      const [label, cls] = POST_STATUS_LABELS[p.status] || ['Không rõ', 'badge-muted'];
      return `
      <tr>
        <td>
          <strong>${esc(p.groupName || 'Nhóm Facebook')}</strong>
          <div class="muted">${esc(p.contentSnippet || '')}</div>
          ${p.postUrl ? `<a href="${esc(p.postUrl)}" target="_blank">Mở bài viết ↗</a>` : '<span class="muted">Chưa có link công khai</span>'}
        </td>
        <td><span class="badge ${cls}">${label}</span></td>
        <td><strong>${p.replyCount || 0}</strong></td>
        <td><strong>${p.bumpCount || 0}</strong> / ${state.settings.maxBumpsPerPost || 1}</td>
        <td>
          <button class="btn btn-outline btn-sm" onclick="togglePostBump('${p.id}', ${!p.bumpEnabled})">${p.bumpEnabled ? 'Đang bật' : 'Đã tắt'}</button>
        </td>
        <td>
          <div class="actions-row">
            ${p.status === 'PENDING_APPROVAL' ? `<button class="btn btn-primary btn-sm" onclick="promptApprovePost('${p.id}')">Nhập link</button>` : ''}
            <button class="btn btn-outline btn-sm" onclick="togglePostStatus('${p.id}', '${p.status === 'STOPPED' ? 'TRACKED' : 'STOPPED'}')">${p.status === 'STOPPED' ? 'Theo dõi lại' : 'Ngừng'}</button>
            <button class="btn btn-danger btn-sm" onclick="deletePost('${p.id}')">Xóa</button>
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
          `<span class="slot-chip">${esc(slot)}<button type="button" onclick="removeSlot('${esc(slot)}')" title="Xóa khung giờ">×</button></span>`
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
  showToast('Đã điền cấu hình Chạy thử nhanh — nhớ chỉnh lại chậm hơn khi chạy thật');
};

function renderLogs(logs) {
  const box = document.getElementById('log-list');
  if (!logs.length) {
    box.innerHTML = '<div class="log-line">Chưa có nhật ký hoạt động nào.</div>';
    return;
  }
  box.innerHTML = [...logs]
    .reverse()
    .slice(0, 100)
    .map((l) => `<div class="log-line log-${esc(l.level)}">[${new Date(l.ts).toLocaleTimeString('vi-VN')}] ${esc(l.message)}</div>`)
    .join('');
}

// Actions
window.accAction = async (id, action) => {
  try {
    const res = await api(`/api/accounts/${id}/${action}`, 'POST');
    if (res.error) showToast(res.error);
    else showToast('Đã thực hiện xong.');
  } catch (err) {
    showToast(err.message);
  }
};
window.deleteAccount = async (id) => {
  if (!confirm('Xóa tài khoản này?')) return;
  await api(`/api/accounts/${id}`, 'DELETE');
  showToast('Đã xóa tài khoản');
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
  const input = document.getElementById('acc-name-input');
  await api('/api/accounts', 'POST', { name: input.value.trim() });
  input.value = '';
  showToast('Đã thêm tài khoản');
};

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
        <input type="checkbox" ${checked ? 'checked' : ''} ${g.alreadyAdded ? 'disabled' : ''} onchange="toggleScannedGroup('${esc(g.url)}', this.checked)" />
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

document.getElementById('form-add-template').onsubmit = async (e) => {
  e.preventDefault();
  const type = document.getElementById('tpl-type').value;
  const text = document.getElementById('tpl-text').value;
  await api('/api/templates', 'POST', { type, text });
  document.getElementById('tpl-text').value = '';
  document.getElementById('spintax-preview').classList.add('hidden');
  showToast('Đã lưu mẫu nội dung');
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
    maxPostsPerDay: Number(document.getElementById('set-limit-posts').value),
    maxRepliesPerDay: Number(document.getElementById('set-limit-replies').value),
    maxBumpsPerDay: Number(document.getElementById('set-limit-bumps').value),
    headless: document.getElementById('set-headless').checked,
  });
  showToast('Đã lưu cài đặt thành công!');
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
