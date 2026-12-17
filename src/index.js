import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { BrowserManager } from './browser/browser-manager.js';
import { FacebookAdapter } from './browser/facebook-adapter.js';
import { AccountQueueManager } from './engine/account-queue.js';
import { RealtimeWatcher } from './engine/realtime-watcher.js';
import { Scheduler } from './engine/scheduler.js';
import { WorkflowRunner } from './engine/workflows.js';
import { createHttpServer } from './server/http-server.js';
import { Store } from './storage/store.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');

export async function startApp({
  dataDir = process.env.FB_DATA_DIR || path.join(rootDir, 'data'),
  port = Number(process.env.FB_PORT || 3456),
  enableScheduler = true,
} = {}) {
  const store = new Store(dataDir);
  await store.init();

  const browserManager = new BrowserManager({ profilesDir: store.profilesDir, store });
  const adapter = new FacebookAdapter(browserManager);
  const queue = new AccountQueueManager({ store, browserManager });
  const workflows = new WorkflowRunner({ store, browserManager, adapter, queue });
  const scheduler = new Scheduler({ store, workflows });
  const realtimeWatcher = new RealtimeWatcher({ store, browserManager, workflows });

  const server = createHttpServer({
    store,
    browserManager,
    adapter,
    queue,
    workflows,
    realtimeWatcher,
    publicDir: path.join(__dirname, 'server', 'public'),
  });

  await new Promise((resolve) => server.listen(port, '127.0.0.1', resolve));
  const actualPort = server.address().port;

  if (enableScheduler) {
    scheduler.start();
    realtimeWatcher.start();
  }

  store.addLog({ level: 'info', message: `Hệ thống đã sẵn sàng tại http://127.0.0.1:${actualPort}` });

  const shutdown = async () => {
    scheduler.stop();
    await realtimeWatcher.stop();
    await browserManager.closeAll();
    await store.flush();
    server.close();
  };

  return { store, browserManager, adapter, queue, workflows, scheduler, realtimeWatcher, server, port: actualPort, shutdown };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  startApp()
    .then((app) => {
      console.log(`Facebook Group Automation Dashboard: http://127.0.0.1:${app.port}`);
      const handleSignal = async () => {
        await app.shutdown();
        process.exit(0);
      };
      process.on('SIGINT', handleSignal);
      process.on('SIGTERM', handleSignal);
    })
    .catch((err) => {
      console.error('Lỗi khởi động tool:', err);
      process.exit(1);
    });
}
