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
