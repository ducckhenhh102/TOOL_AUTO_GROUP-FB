import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../src/storage/store.js';
import { AccountQueueManager, PRIORITY } from '../src/engine/account-queue.js';
import { CheckpointError } from '../src/browser/browser-manager.js';

async function createSetup() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'fb-queue-'));
  const store = new Store(dir);
  await store.init();
  store.upsertAccount({ id: 'a1', name: 'Nick 1', status: 'READY' });
  store.upsertAccount({ id: 'a2', name: 'Nick 2', status: 'READY' });
  let manualLocked = false;
  const browserManager = {
    isManualLoginActive: (id) => manualLocked && id === 'a1',
    setManualLocked: (val) => {
      manualLocked = val;
    },
  };
  const queue = new AccountQueueManager({ store, browserManager });
  return { store, browserManager, queue };
}

test('executes higher-priority reply before post and bump sequentially per account', async () => {
  const { queue } = await createSetup();
  const order = [];
  let releaseFirst;
  const firstGate = new Promise((r) => (releaseFirst = r));

  const p0 = queue.enqueue('a1', {
    kind: 'post',
    label: 'init',
    run: async () => {
      order.push('first');
      await firstGate;
    },
  });
  const pBump = queue.enqueue('a1', {
    kind: 'bump',
    priority: PRIORITY.BUMP,
    label: 'bump',
    run: async () => order.push('bump'),
  });
  const pPost = queue.enqueue('a1', {
    kind: 'post',
    priority: PRIORITY.POST,
    label: 'post',
    run: async () => order.push('post'),
  });
  const pReply = queue.enqueue('a1', {
    kind: 'reply',
    priority: PRIORITY.REPLY,
    label: 'reply',
    run: async () => order.push('reply'),
  });

  await new Promise((r) => setTimeout(r, 15));
  releaseFirst();
  await Promise.all([p0, pBump, pPost, pReply]);

  assert.deepEqual(order, ['first', 'reply', 'post', 'bump']);
});

test('defers execution when browserManager reports manual login active without crashing', async () => {
  const { browserManager, queue } = await createSetup();
  browserManager.setManualLocked(true);
  let ran = false;
  const res = await queue.enqueue('a1', {
    kind: 'post',
    label: 'deferred',
    run: async () => {
      ran = true;
      return 'done';
    },
  });
  assert.equal(ran, false);
  assert.equal(res?.skipped, 'manual_login_active');
});

test('CheckpointError halts only affected account and marks NEEDS_ATTENTION while account 2 keeps running', async () => {
  const { store, queue } = await createSetup();
  let secondA1Ran = false;
  let a2Ran = false;

  const p1 = queue.enqueue('a1', {
    kind: 'post',
    label: 'a1-fail',
    run: async () => {
      throw new CheckpointError('Checkpoint!', 'CHECKPOINT');
    },
  });
  const p1b = queue.enqueue('a1', {
    kind: 'bump',
    label: 'a1-should-clear',
    run: async () => {
      secondA1Ran = true;
    },
  });
  const p2 = queue.enqueue('a2', {
    kind: 'post',
    label: 'a2-ok',
    run: async () => {
      a2Ran = true;
      return 'ok';
    },
  });

  await Promise.all([p1, p1b, p2]);
  assert.equal(store.getAccount('a1').status, 'NEEDS_ATTENTION');
  assert.equal(secondA1Ran, false);
  assert.equal(a2Ran, true);
  assert.equal(store.getAccount('a2').status, 'READY');
});
