import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { BrowserManager } from '../src/browser/browser-manager.js';
import { FacebookAdapter } from '../src/browser/facebook-adapter.js';
import { Store } from '../src/storage/store.js';
import { AccountQueueManager } from '../src/engine/account-queue.js';
import { createHttpServer } from '../src/server/http-server.js';

function startGroupsFixtureServer() {
  const server = http.createServer((req, res) => {
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.end(`
      <html><body>
        <div role="main">
          <a href="/groups/feed/">Bảng feed</a>
          <a href="/groups/discover/">Khám phá</a>
          <a href="/groups/joins/">Nhóm của bạn</a>
          <div>
            <a href="https://www.facebook.com/groups/chotothanoi/?ref=bookmarks">Chợ Tốt Hà Nội</a>
            <a href="https://www.facebook.com/groups/chotothanoi/">Xem nhóm</a>
          </div>
          <div>
            <a href="/groups/9876543210/">Hội Mua Bán Đồ Cũ Sài Gòn\nHoạt động gần nhất 2 giờ trước</a>
          </div>
          <div>
            <a href="/groups/create/">Tạo nhóm mới</a>
          </div>
        </div>
      </body></html>
    `);
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve({ server, baseUrl: `http://127.0.0.1:${server.address().port}` });
    });
  });
}

test('FacebookAdapter.scanJoinedGroups extracts real group names, canonicalizes URLs, and skips Facebook nav links', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'fb-scan-grp-'));
  const { server, baseUrl } = await startGroupsFixtureServer();
  const bm = new BrowserManager({ profilesDir: dir });
  const adapter = new FacebookAdapter(bm);

  try {
    await bm.withAccountPage('acc1', { headless: true }, async (page) => {
      const groups = await adapter.scanJoinedGroups(page, baseUrl);
      assert.deepEqual(groups, [
        { url: 'https://www.facebook.com/groups/chotothanoi', name: 'Chợ Tốt Hà Nội' },
        { url: 'https://www.facebook.com/groups/9876543210', name: 'Hội Mua Bán Đồ Cũ Sài Gòn' },
      ]);
    });
  } finally {
    await bm.closeAll();
    server.close();
  }
});

test('HTTP API scans groups for an account, marks alreadyAdded, and imports ticked items with real names', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'fb-http-scan-'));
  const store = new Store(dir);
  await store.init();
  const acc = store.upsertAccount({ name: 'Nick 1', status: 'READY' });
  store.addGroup({ url: 'https://www.facebook.com/groups/chotothanoi', accountId: acc.id, name: 'Chợ Tốt Hà Nội' });

  const browserManager = {
    isManualLoginActive: () => false,
    withAccountPage: async (_id, _opts, fn) => fn({}),
  };
  const adapter = {
    scanJoinedGroups: async () => [
      { url: 'https://www.facebook.com/groups/chotothanoi', name: 'Chợ Tốt Hà Nội' },
      { url: 'https://www.facebook.com/groups/9876543210', name: 'Hội Mua Bán Đồ Cũ Sài Gòn' },
    ],
  };
  const queue = new AccountQueueManager({ store, browserManager });
  const server = createHttpServer({ store, browserManager, adapter, queue, workflows: {}, publicDir: dir });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;

  try {
    const scanRes = await fetch(`${base}/api/accounts/${acc.id}/scan-groups`, { method: 'POST' });
    assert.equal(scanRes.status, 200);
    const scanData = await scanRes.json();
    assert.equal(scanData.ok, true);
    assert.equal(scanData.groups.length, 2);
    assert.equal(scanData.groups[0].alreadyAdded, true);
    assert.equal(scanData.groups[1].alreadyAdded, false);

    const addRes = await fetch(`${base}/api/groups/bulk`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        accountId: acc.id,
        items: [scanData.groups[1]],
      }),
    });
    assert.equal(addRes.status, 201);
    const added = await addRes.json();
    assert.equal(added.added.length, 1);
    assert.equal(added.added[0].name, 'Hội Mua Bán Đồ Cũ Sài Gòn');
  } finally {
    server.close();
  }
});

test('FacebookAdapter.scanJoinedGroups captures lazy-loaded virtualized lists, See More sections, and GraphQL batches', async () => {
  const server = http.createServer((req, res) => {
    if (req.url === '/api/graphql/') {
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      const payload = {
        data: {
          viewer: {
            groups: [
              { __typename: 'Group', id: '7001', name: 'Nhóm GraphQL Một', url: 'https://www.facebook.com/groups/7001/', viewer_join_state: 'MEMBER' },
              { __typename: 'Group', id: '7002', name: 'Nhóm GraphQL Hai', url: 'https://www.facebook.com/groups/7002/', viewer_join_state: 'ADMIN' },
              { __typename: 'Group', id: '7003', name: 'Nhóm Gợi Ý Không Tham Gia', url: 'https://www.facebook.com/groups/7003/', viewer_join_state: 'CAN_REQUEST' },
              { __typename: 'Group', id: '999888777666' },
            ],
          },
        },
      };
      res.end(`for (;;);\n${JSON.stringify(payload)}`);
      return;
    }

    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.end(`
      <html><body style="margin:0;">
        <div role="navigation" style="height:200px; overflow-y:auto;">
          <a href="/groups/sidebarpinned/">Nhóm Ghim Cột Trái</a>
        </div>
        <div role="main">
          <h2>Tất cả nhóm bạn đã tham gia (35)</h2>
          <div id="managed">
            <button id="see-more" type="button">Xem thêm</button>
          </div>
          <div id="list"></div>
          <div id="spacer" style="height:1200px;"></div>
        </div>
        <script>
          const list = document.getElementById('list');
          let batch = 0;
          function renderBatch(b) {
            // Simulate DOM virtualization: keep only latest 2 batches in DOM
            if (list.children.length >= 10) {
              for (let k = 0; k < 5 && list.firstChild; k++) list.removeChild(list.firstChild);
            }
            for (let i = 1; i <= 5; i++) {
              const idx = b * 5 + i;
              const row = document.createElement('div');
              row.style.height = '260px';
              row.innerHTML = '<a href="/groups/lazygroup' + idx + '/">Nhóm Lazy Số ' + idx + '</a>';
              list.appendChild(row);
            }
          }
          renderBatch(0);
          batch = 1;

          document.getElementById('see-more').addEventListener('click', () => {
            const m = document.getElementById('managed');
            m.innerHTML = '<a href="/groups/managed1/">Nhóm Quản Lý 1</a><a href="/groups/managed2/">Nhóm Quản Lý 2</a>';
            fetch('/api/graphql/', { method: 'POST', body: '{}' });
          });

          window.addEventListener('scroll', () => {
            if (batch < 6 && window.scrollY + window.innerHeight >= document.documentElement.scrollHeight - 200) {
              renderBatch(batch);
              batch += 1;
            }
          });
        </script>
      </body></html>
    `);
  });

  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'fb-scan-deep-'));
  const bm = new BrowserManager({ profilesDir: dir });
  const adapter = new FacebookAdapter(bm);

  try {
    await bm.withAccountPage('acc1', { headless: true }, async (page) => {
      const groups = await adapter.scanJoinedGroups(page, baseUrl);
      const urls = new Set(groups.map((g) => g.url));
      // 30 lazy virtualized groups + 2 managed (Xem them) + 1 sidebar + 2 GraphQL MEMBER/ADMIN = 35
      assert.equal(groups.length, 35, `Expected 35 groups, got ${groups.length}`);
      assert.ok(urls.has('https://www.facebook.com/groups/lazygroup1'), 'Must retain early virtualized group #1');
      assert.ok(urls.has('https://www.facebook.com/groups/lazygroup30'), 'Must load final lazy group #30');
      assert.ok(urls.has('https://www.facebook.com/groups/managed1'), 'Must click Xem thêm to load managed groups');
      assert.ok(urls.has('https://www.facebook.com/groups/sidebarpinned'), 'Must capture sidebar joined group');
      assert.ok(urls.has('https://www.facebook.com/groups/7001'), 'Must capture GraphQL MEMBER group');
      assert.ok(urls.has('https://www.facebook.com/groups/7002'), 'Must capture GraphQL ADMIN group');
      assert.ok(!urls.has('https://www.facebook.com/groups/7003'), 'Must skip CAN_REQUEST non-member group');
      assert.ok(!urls.has('https://www.facebook.com/groups/999888777666'), 'Must skip nameless GraphQL Group stub');
    });
  } finally {
    await bm.closeAll();
    server.close();
  }
});

test('FacebookAdapter.scanJoinedGroups excludes groups pending join approval in DOM and JSON while keeping joined groups', async () => {
  const server = http.createServer((req, res) => {
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    const embeddedJson = {
      require: [
        {
          viewer: {
            pending_groups: {
              edges: [
                {
                  node: {
                    __typename: 'Group',
                    id: '555001',
                    name: 'Nhóm Chờ Duyệt Trong JSON Container',
                    url: 'https://www.facebook.com/groups/555001/',
                  },
                },
              ],
            },
            all_groups: [
              // Same group as DOM pending card, WITHOUT viewer_join_state in JSON -> must still stay excluded!
              { __typename: 'Group', id: '555002', name: 'Nhóm Có Nút Hủy Yêu Cầu', url: 'https://www.facebook.com/groups/555002/' },
              { __typename: 'Group', id: '555003', name: 'Nhóm Trạng Thái REQUESTED', url: 'https://www.facebook.com/groups/555003/', viewer_join_state: 'REQUESTED' },
              { __typename: 'Group', id: '555004', name: 'Nhóm Trạng Thái PENDING', url: 'https://www.facebook.com/groups/555004/', viewer_join_state: 'PENDING' },
              { __typename: 'Group', id: '555005', name: 'Nhóm Không Phải Thành Viên', url: 'https://www.facebook.com/groups/555005/', is_viewer_member: false },
              { __typename: 'Group', id: '555006', name: 'Nhóm Đang Có Yêu Cầu Chờ', url: 'https://www.facebook.com/groups/555006/', has_pending_join_request: true },
              // Legitimate admin group that has member_requests from other people -> MUST be kept!
              { __typename: 'Group', id: '555010', name: 'Nhóm Bạn Quản Lý Có Yêu Cầu Thành Viên', url: 'https://www.facebook.com/groups/555010/', viewer_join_state: 'ADMIN', member_requests: { count: 5 } },
            ],
          },
        },
      ],
    };

    res.end(`
      <html><body>
        <script type="application/json">${JSON.stringify(embeddedJson)}</script>
        <div role="main">
          <div>
            <h2>Yêu cầu đang chờ (2)</h2>
            <div>
              <a href="/groups/pendingsection1/">Nhóm Trong Mục Yêu Cầu Đang Chờ 1</a>
              <button type="button">Hủy yêu cầu</button>
            </div>
            <div>
              <a href="/groups/pendingsection2/">Nhóm Trong Mục Yêu Cầu Đang Chờ 2</a>
            </div>
          </div>

          <div>
            <h2>Tất cả nhóm bạn đã tham gia (3)</h2>
            <div>
              <a href="/groups/555002/">Nhóm Có Nút Hủy Yêu Cầu</a>
              <button type="button">Hủy yêu cầu</button>
            </div>
            <div>
              <a href="/groups/pendingstatuscard/">Nhóm Hiện Dòng Đang Chờ Phê Duyệt</a>
              <span>Đang chờ phê duyệt</span>
            </div>
            <div>
              <a href="/groups/cancelreqen/">English Pending Group</a>
              <div role="button">Cancel request</div>
            </div>
            <div>
              <a href="/groups/joinedvalid1/">Chợ Rao Vặt Không Cần Duyệt Bài</a>
              <a href="/groups/joinedvalid1/">Xem nhóm</a>
            </div>
            <div>
              <a href="/groups/joinedvalid2/">Hội Xe Ghép Hà Nội</a>
              <span>2 bài viết đang chờ duyệt</span>
              <a href="/groups/joinedvalid2/">Xem nhóm</a>
            </div>
          </div>
        </div>
      </body></html>
    `);
  });

  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'fb-scan-pending-'));
  const bm = new BrowserManager({ profilesDir: dir });
  const adapter = new FacebookAdapter(bm);

  try {
    await bm.withAccountPage('acc1', { headless: true }, async (page) => {
      const groups = await adapter.scanJoinedGroups(page, baseUrl);
      const urls = new Set(groups.map((g) => g.url));

      // Must KEEP legitimate joined/managed groups
      assert.ok(urls.has('https://www.facebook.com/groups/joinedvalid1'), 'Must keep joined group with "duyệt bài" in name');
      assert.ok(urls.has('https://www.facebook.com/groups/joinedvalid2'), 'Must keep joined group with pending posts text');
      assert.ok(urls.has('https://www.facebook.com/groups/555010'), 'Must keep managed ADMIN group with member_requests');

      // Must EXCLUDE all pending-join groups
      assert.ok(!urls.has('https://www.facebook.com/groups/pendingsection1'), 'Must exclude group under Yêu cầu đang chờ');
      assert.ok(!urls.has('https://www.facebook.com/groups/pendingsection2'), 'Must exclude 2nd group under Yêu cầu đang chờ');
      assert.ok(!urls.has('https://www.facebook.com/groups/555001'), 'Must exclude group inside pending_groups JSON container');
      assert.ok(!urls.has('https://www.facebook.com/groups/555002'), 'Must exclude group with Hủy yêu cầu button even when also in JSON');
      assert.ok(!urls.has('https://www.facebook.com/groups/pendingstatuscard'), 'Must exclude group card with Đang chờ phê duyệt status');
      assert.ok(!urls.has('https://www.facebook.com/groups/cancelreqen'), 'Must exclude group card with Cancel request button');
      assert.ok(!urls.has('https://www.facebook.com/groups/555003'), 'Must exclude REQUESTED group from JSON');
      assert.ok(!urls.has('https://www.facebook.com/groups/555004'), 'Must exclude PENDING group from JSON');
      assert.ok(!urls.has('https://www.facebook.com/groups/555005'), 'Must exclude is_viewer_member:false group from JSON');
      assert.ok(!urls.has('https://www.facebook.com/groups/555006'), 'Must exclude has_pending_join_request:true group from JSON');
      assert.equal(groups.length, 3, `Expected exactly 3 joined groups, got ${groups.length}: ${JSON.stringify(groups)}`);
    });
  } finally {
    await bm.closeAll();
    server.close();
  }
});
