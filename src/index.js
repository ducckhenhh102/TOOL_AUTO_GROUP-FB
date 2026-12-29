import os from 'node:os';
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

const VIRTUAL_IFACE_RE = /(vethernet|wsl|hyper-v|docker|vmware|virtualbox|vbox|loopback|isatap|teredo|br-|veth)/i;

function lanPriority(ip, ifaceName) {
  if (/^192\.168\./.test(ip)) return 1;
  if (/^10\./.test(ip)) return 2;
  if (/^172\.(1[6-9]|2\d|3[01])\./.test(ip)) return 3;
  if (/wi-?fi|wlan|ethernet/i.test(ifaceName)) return 4;
  return 5;
}

/**
 * Returns non-internal, non-virtual IPv4 LAN addresses sorted by likelihood of being the home/office Wi-Fi/Ethernet IP.
 * @returns {string[]}
 */
export function getLanIpv4Addresses() {
  const ifaces = os.networkInterfaces();
  const found = [];
  for (const [name, entries] of Object.entries(ifaces)) {
    if (VIRTUAL_IFACE_RE.test(name)) continue;
    for (const info of entries || []) {
      const fam = typeof info.family === 'string' ? info.family : String(info.family);
      if (fam !== 'IPv4' || info.internal) continue;
      if (!info.address || info.address.startsWith('127.') || info.address.startsWith('169.254.')) continue;
      found.push({ ip: info.address, prio: lanPriority(info.address, name) });
    }
  }
  found.sort((a, b) => a.prio - b.prio || a.ip.localeCompare(b.ip));
  return [...new Set(found.map((f) => f.ip))];
}

export async function startApp({
  dataDir = process.env.FB_DATA_DIR || path.join(rootDir, 'data'),
  port = Number(process.env.FB_PORT || 3456),
  host = process.env.FB_HOST || '0.0.0.0',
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

  let actualPort = port;
  const getLanUrls = () => {
    if (host === '127.0.0.1' || host === 'localhost') return [];
    return getLanIpv4Addresses().map((ip) => `http://${ip}:${actualPort}`);
  };

  const server = createHttpServer({
    store,
    browserManager,
    adapter,
    queue,
    workflows,
    realtimeWatcher,
    publicDir: path.join(__dirname, 'server', 'public'),
    getLanUrls,
  });

  await new Promise((resolve) => server.listen(port, host, resolve));
  actualPort = server.address().port;
  const lanUrls = getLanUrls();

  if (enableScheduler) {
    scheduler.start();
    realtimeWatcher.start();
  }

  store.addLog({
    level: 'info',
    message:
      lanUrls.length > 0
        ? `Hệ thống sẵn sàng tại http://127.0.0.1:${actualPort} (Xem trên điện thoại cùng Wi-Fi: ${lanUrls[0]})`
        : `Hệ thống đã sẵn sàng tại http://127.0.0.1:${actualPort}`,
  });

  const shutdown = async () => {
    scheduler.stop();
    await realtimeWatcher.stop();
    await browserManager.closeAll();
    await store.flush();
    server.close();
  };

  return { store, browserManager, adapter, queue, workflows, scheduler, realtimeWatcher, server, port: actualPort, lanUrls, shutdown };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  startApp()
    .then((app) => {
      console.log(`May tinh   : http://127.0.0.1:${app.port}`);
      if (app.lanUrls.length > 0) {
        console.log(`Dien thoai : ${app.lanUrls.join('  |  ')}  (cung mang Wi-Fi/LAN)`);
      }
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
