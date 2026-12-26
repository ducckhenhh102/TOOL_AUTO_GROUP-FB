import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../src/storage/store.js';
import { AccountQueueManager } from '../src/engine/account-queue.js';
import { WorkflowRunner } from '../src/engine/workflows.js';

async function createEnv() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'fb-nodup-'));
  const store = new Store(dir);
  await store.init();
  store.upsertAccount({ id: 'a1', name: 'Nick 1', status: 'READY' });
  store.addTemplate({ type: 'post', text: 'Nội dung bài đăng' });
  const g1 = store.addGroup({ url: 'https://www.facebook.com/groups/nhom1', accountId: 'a1', name: 'Nhóm 1' });

  const browserManager = {
    isManualLoginActive: () => false,
    withAccountPage: async (_id, _opts, fn) => fn({}),
  };
  const queue = new AccountQueueManager({ store, browserManager });
  let postCalls = 0;
  const adapter = {
    postDiscussionToGroup: async (_page, groupUrl) => {
      postCalls += 1;
      return { status: 'TRACKED', postUrl: `${groupUrl}/posts/${postCalls}` };
    },
  };
  return { store, browserManager, queue, adapter, g1, getCalls: () => postCalls };
}

test('Strictly blocks 2 posts to same group in same slot even across concurrent calls, manual clicks, and group re-add', async () => {
  const { store, browserManager, queue, adapter, g1, getCalls } = await createEnv();
  let fakeNow = new Date(2026, 11, 16, 8, 32, 0).getTime();

  const wf = new WorkflowRunner({
    store,
    browserManager,
    adapter,
    queue,
    sleep: async () => {},
    rng: () => 0.5,
    now: () => fakeNow,
  });

  // 1. Concurrent scheduled calls for 08:30
  await Promise.all([wf.runDailyPostSlot('08:30'), wf.runDailyPostSlot('08:30')]);
  assert.equal(getCalls(), 1);

  // 2. Manual "Đăng bài ngay" right after 08:30 slot (08:35) -> must NOT post again
  fakeNow = new Date(2026, 11, 16, 8, 35, 0).getTime();
  await wf.runDailyPostSlot('manual', { manual: true });
  assert.equal(getCalls(), 1);

  // 3. Delete and re-add same group URL (new groupId) in same 08:30 slot -> must NOT post again
  store.deleteGroup(g1.id);
  store.addGroup({ url: 'https://www.facebook.com/groups/nhom1', accountId: 'a1', name: 'Nhóm 1' });
  await wf.runDailyPostSlot('08:30');
  assert.equal(getCalls(), 1);

  // 4. Next slot (14:00) on the SAME day -> skipped because maxPostsPerGroupPerDay defaults to 1!
  fakeNow = new Date(2026, 11, 16, 14, 2, 0).getTime();
  await wf.runDailyPostSlot('14:00');
  assert.equal(getCalls(), 1);

  // 5. Next day (2026-12-17 08:30) -> allowed to post 1 time again!
  fakeNow = new Date(2026, 11, 17, 8, 30, 0).getTime();
  await wf.runDailyPostSlot('08:30');
  assert.equal(getCalls(), 2);

  // 6. If user explicitly disables 1-post/group/day (maxPostsPerGroupPerDay: 0), afternoon slot is allowed
  store.updateSettings({ maxPostsPerGroupPerDay: 0 });
  fakeNow = new Date(2026, 11, 17, 14, 2, 0).getTime();
  await wf.runDailyPostSlot('14:00');
  assert.equal(getCalls(), 3);
});

test('Manual post at 08:25 binds to 08:30 slot so scheduled 08:30 does not double-post', async () => {
  const { store, browserManager, queue, adapter, getCalls } = await createEnv();
  let fakeNow = new Date(2026, 11, 16, 8, 25, 0).getTime();

  const wf = new WorkflowRunner({
    store,
    browserManager,
    adapter,
    queue,
    sleep: async () => {},
    rng: () => 0.5,
    now: () => fakeNow,
  });

  await wf.runDailyPostSlot('manual', { manual: true });
  assert.equal(getCalls(), 1);

  // Manual click again at 08:27 -> blocked
  fakeNow = new Date(2026, 11, 16, 8, 27, 0).getTime();
  await wf.runDailyPostSlot('manual', { manual: true });
  assert.equal(getCalls(), 1);

  // Scheduled 08:30 fires -> blocked
  fakeNow = new Date(2026, 11, 16, 8, 30, 0).getTime();
  await wf.runDailyPostSlot('08:30');
  assert.equal(getCalls(), 1);
});
