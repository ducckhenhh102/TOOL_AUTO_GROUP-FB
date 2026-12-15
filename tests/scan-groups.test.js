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
