let state = null;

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

document.getElementById('nav-tabs').addEventListener('click', (e) => {
  const btn = e.target.closest('.nav-btn');
  if (!btn) return;
  document.querySelectorAll('.nav-btn').forEach((b) => b.classList.remove('active'));
  document.querySelectorAll('.tab-panel').forEach((p) => p.classList.remove('active'));
  btn.classList.add('active');
  document.getElementById(`tab-${btn.dataset.tab}`).classList.add('active');
});

function renderAll() {
  if (!state) return;
  const pauseBtn = document.getElementById('btn-master-pause');
  pauseBtn.textContent = state.settings.masterPaused ? 'Tiếp tục chạy' : 'Tạm dừng toàn bộ';
  pauseBtn.className = `btn full ${state.settings.masterPaused ? 'btn-ok' : 'btn-warn'}`;

  renderOverview();
  renderAccounts();
  renderGroups();
  renderTemplates();
  renderPosts();
  renderSettings();
  renderLogs(state.logs || []);
}

function renderOverview() {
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
    <div class="stat-card"><div class="stat-label">Bài đã đăng hôm nay</div><div class="stat-value">${totals.posts}</div></div>
    <div class="stat-card"><div class="stat-label">Khách đã trả lời hôm nay</div><div class="stat-value">${totals.replies}</div></div>
    <div class="stat-card"><div class="stat-label">Bài cũ đã đẩy hôm nay</div><div class="stat-value">${totals.bumps}</div></div>
    <div class="stat-card"><div class="stat-label">Bài đang theo dõi</div><div class="stat-value">${trackedCount}</div></div>
  `;

  document.getElementById('overview-accounts').innerHTML =
    state.accounts.length === 0
      ? '<div class="card muted">Chưa có tài khoản nào. Hãy sang mục <b>Tài khoản</b> để thêm 2 nick Facebook của bạn.</div>'
      : state.accounts
          .map((a) => {
            const [label, cls] = STATUS_LABELS[a.status] || ['Không rõ', 'badge-muted'];
            return `
            <div class="card">
              <div class="card-head">
                <strong>${esc(a.name)}</strong>
                <span class="badge ${cls}">${label}</span>
              </div>
              <div class="muted">${esc(a.fbProfileName || 'Chưa liên kết tên Facebook')}</div>
              ${a.statusNote ? `<p class="muted">${esc(a.statusNote)}</p>` : ''}
              <p class="muted">Hôm nay: Đăng ${a.todayStats?.posts || 0} • Trả lời ${a.todayStats?.replies || 0} • Đẩy ${a.todayStats?.bumps || 0}</p>
            </div>`;
          })
          .join('');
}

function renderAccounts() {
  const el = document.getElementById('accounts-list');
  if (state.accounts.length === 0) {
    el.innerHTML = '<div class="card muted">Chưa có tài khoản Facebook nào.</div>';
    return;
  }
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
        ${a.statusNote ? `<p class="muted">${esc(a.statusNote)}</p>` : ''}
        <div class="actions-row">
          <button class="btn btn-primary btn-sm" onclick="accAction('${a.id}', 'login/open')">Mở Chrome đăng nhập / xử lý</button>
          <button class="btn btn-ok btn-sm" onclick="accAction('${a.id}', 'login/finish')">Xác nhận đã đăng nhập</button>
          <button class="btn btn-secondary btn-sm" onclick="accAction('${a.id}', 'check')">Kiểm tra kết nối</button>
          ${a.status === 'NEEDS_ATTENTION' || a.status === 'PAUSED' ? `<button class="btn btn-warn btn-sm" onclick="accAction('${a.id}', 'resume')">Tiếp tục chạy</button>` : ''}
          <button class="btn btn-danger btn-sm" onclick="deleteAccount('${a.id}')">Xóa</button>
        </div>
      </div>`;
    })
    .join('');

  const options = state.accounts.map((a) => `<option value="${esc(a.id)}">${esc(a.name)}</option>`).join('');
  document.getElementById('bulk-group-account').innerHTML = options || '<option value="">-- Thêm tài khoản trước --</option>';
  document.getElementById('manual-post-account').innerHTML = options || '<option value="">-- Thêm tài khoản trước --</option>';
}

function renderGroups() {
  const accMap = new Map(state.accounts.map((a) => [a.id, a.name]));
  const tbody = document.getElementById('groups-tbody');
  if (state.groups.length === 0) {
    tbody.innerHTML = '<tr><td colspan="5" class="muted">Chưa có nhóm nào. Hãy dán link nhóm ở trên.</td></tr>';
    return;
  }
  tbody.innerHTML = state.groups
    .map(
      (g) => `
    <tr>
      <td><a href="${esc(g.url)}" target="_blank">${esc(g.name || g.url)}</a><div class="muted">${esc(g.url)}</div></td>
      <td>${esc(accMap.get(g.accountId) || 'Chưa gán')}</td>
      <td>${fmtTime(g.lastPostedAt)}</td>
      <td><span class="badge ${g.enabled ? 'badge-ready' : 'badge-muted'}">${g.enabled ? 'Đang bật' : 'Đã tắt'}</span></td>
      <td class="actions-row">
        <button class="btn btn-secondary btn-sm" onclick="toggleGroup('${g.id}', ${!g.enabled})">${g.enabled ? 'Tắt' : 'Bật'}</button>
        <button class="btn btn-danger btn-sm" onclick="deleteGroup('${g.id}')">Xóa</button>
      </td>
    </tr>`
    )
    .join('');
}

function renderTemplates() {
  const sections = [
    ['post', 'Mẫu bài đăng (chỉ chữ)'],
    ['reply', 'Mẫu trả lời bình luận khách (liên hệ SĐT)'],
    ['bump', 'Mẫu bình luận đẩy bài cũ'],
  ];
  document.getElementById('templates-sections').innerHTML = sections
    .map(([type, title]) => {
      const items = state.templates.filter((t) => t.type === type);
      return `
      <div class="card">
        <h2>${title} (${items.length})</h2>
        ${
          items.length === 0
            ? '<p class="muted">Chưa có mẫu nào.</p>'
            : items
                .map(
                  (t) => `
              <div style="border-top:1px solid var(--border); padding:10px 0; display:flex; justify-content:space-between; gap:12px;">
                <div style="white-space:pre-wrap; flex:1;">${esc(t.text)}</div>
                <div class="actions-row">
                  <button class="btn btn-secondary btn-sm" onclick="toggleTemplate('${t.id}', ${!t.enabled})">${t.enabled ? 'Đang bật' : 'Đang tắt'}</button>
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
          ${p.postUrl ? `<a href="${esc(p.postUrl)}" target="_blank">Mở bài viết</a>` : '<span class="muted">Chưa có link công khai</span>'}
        </td>
        <td><span class="badge ${cls}">${label}</span></td>
        <td>${p.replyCount || 0}</td>
        <td>${p.bumpCount || 0}/${state.settings.maxBumpsPerPost || 1}</td>
        <td>
          <button class="btn btn-secondary btn-sm" onclick="togglePostBump('${p.id}', ${!p.bumpEnabled})">${p.bumpEnabled ? 'Đang bật' : 'Đã tắt'}</button>
        </td>
        <td class="actions-row">
          ${p.status === 'PENDING_APPROVAL' ? `<button class="btn btn-primary btn-sm" onclick="promptApprovePost('${p.id}')">Nhập link đã duyệt</button>` : ''}
          <button class="btn btn-secondary btn-sm" onclick="togglePostStatus('${p.id}', '${p.status === 'STOPPED' ? 'TRACKED' : 'STOPPED'}')">${p.status === 'STOPPED' ? 'Theo dõi lại' : 'Ngừng'}</button>
          <button class="btn btn-danger btn-sm" onclick="deletePost('${p.id}')">Xóa</button>
        </td>
      </tr>`;
    })
    .join('');
}

function renderSettings() {
  if (renderSettings._loaded) return;
  renderSettings._loaded = true;
  const s = state.settings;
  document.getElementById('set-slots').value = (s.dailyPostSlots || []).join(', ');
  document.getElementById('set-jitter').value = s.slotJitterMinutes ?? 10;
  document.getElementById('set-active-start').value = s.activeHoursStart || '07:00';
  document.getElementById('set-active-end').value = s.activeHoursEnd || '22:00';
  document.getElementById('set-scan-interval').value = s.notificationScanIntervalMinutes ?? 15;
  document.getElementById('set-bump-window').value = s.bumpWindowHours ?? 24;
  document.getElementById('set-bump-idle').value = s.bumpIdleHours ?? 6;
  document.getElementById('set-max-bumps-post').value = s.maxBumpsPerPost ?? 1;
  document.getElementById('set-post-min').value = s.postDelayMinSec ?? 90;
  document.getElementById('set-post-max').value = s.postDelayMaxSec ?? 240;
  document.getElementById('set-cmt-min').value = s.commentDelayMinSec ?? 15;
  document.getElementById('set-cmt-max').value = s.commentDelayMaxSec ?? 45;
  document.getElementById('set-limit-posts').value = s.maxPostsPerDay ?? 30;
  document.getElementById('set-limit-replies').value = s.maxRepliesPerDay ?? 50;
  document.getElementById('set-limit-bumps').value = s.maxBumpsPerDay ?? 15;
  document.getElementById('set-headless').checked = Boolean(s.headless);
}

function renderLogs(logs) {
  const box = document.getElementById('log-list');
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
  const slots = document
    .getElementById('set-slots')
    .value.split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  await api('/api/settings', 'PUT', {
    dailyPostSlots: slots,
    slotJitterMinutes: Number(document.getElementById('set-jitter').value),
    activeHoursStart: document.getElementById('set-active-start').value,
    activeHoursEnd: document.getElementById('set-active-end').value,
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
  showToast('Đã lưu cài đặt');
};

function connectEvents() {
  const sse = new EventSource('/api/events');
  const statusEl = document.getElementById('sse-status');
  sse.onopen = () => {
    statusEl.textContent = 'Đang kết nối trực tiếp';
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
