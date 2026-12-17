import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import tls from 'node:tls';

export const DEFAULT_ACCOUNT_NETWORK = Object.freeze({
  mode: 'direct',
  protocol: 'http',
  host: '',
  port: 0,
  username: '',
  password: '',
  lastCheckedIp: '',
  lastCheckedAt: null,
  lastCheckOk: null,
  lastCheckError: '',
});

const DEFAULT_IP_CHECK_ENDPOINTS = Object.freeze([
  Object.freeze({ url: 'https://api.ipify.org?format=json', mode: 'json' }),
  Object.freeze({ url: 'https://ipv4.icanhazip.com', mode: 'plain' }),
  Object.freeze({ url: 'https://ifconfig.me/ip', mode: 'plain' }),
]);

const EMPTY_CHECK_STATE = Object.freeze({
  lastCheckedIp: '',
  lastCheckedAt: null,
  lastCheckOk: null,
  lastCheckError: '',
});

const UNREACHABLE_ERR_CODES = new Set([
  'ECONNREFUSED',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'ENOTFOUND',
  'EAI_AGAIN',
  'ECONNRESET',
  'EPIPE',
  'ETIMEDOUT',
]);

class NetworkStepError extends Error {
  constructor(errorCode, message) {
    super(message);
    this.name = 'NetworkStepError';
    this.errorCode = errorCode;
  }
}

function parseStrictPort(rawPort) {
  const str = String(rawPort ?? '').trim();
  if (!/^\d+$/.test(str)) return null;
  const port = Number(str);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  return port;
}

function normalizeProtocolValue(rawProtocol) {
  const lower = String(rawProtocol ?? '').trim().toLowerCase();
  if (!lower || lower === 'http' || lower === 'https') return 'http';
  if (lower === 'socks5') return 'socks5';
  return null;
}

function isValidHost(host) {
  if (!host || typeof host !== 'string') return false;
  if (/\s/.test(host)) return false;
  if (/[/?#@]/.test(host)) return false;
  if (host.includes(':') && net.isIP(host) !== 6) return false;
  return true;
}

function isValidProxyConfig(network) {
  if (!network || network.mode !== 'proxy') return false;
  if (network.protocol !== 'http' && network.protocol !== 'socks5') return false;
  if (!isValidHost(network.host)) return false;
  return Number.isInteger(network.port) && network.port >= 1 && network.port <= 65535;
}

function parseHostPort(hostPortPart) {
  const cleaned = hostPortPart.replace(/\/+$/, '');
  if (!cleaned || /\s/.test(cleaned) || /[/?#@]/.test(cleaned)) return null;

  if (cleaned.startsWith('[')) {
    const m = cleaned.match(/^\[([^\]]+)\]:(\d+)$/);
    if (!m) return null;
    const host = m[1];
    const port = parseStrictPort(m[2]);
    if (net.isIP(host) !== 6 || !port) return null;
    return { host, port };
  }

  const parts = cleaned.split(':');
  if (parts.length !== 2) return null;
  const [host, portStr] = parts;
  const port = parseStrictPort(portStr);
  if (!isValidHost(host) || !port) return null;
  return { host, port };
}

/**
 * Parses quick-paste proxy strings (`host:port`, `host:port:user:pass`, `user:pass@host:port`, `http(s)|socks5://...`).
 * @param {string} rawInput
 * @param {'http' | 'socks5'} [defaultProtocol='http']
 * @returns {{ ok: true, proxy: { protocol: 'http' | 'socks5', host: string, port: number, username: string, password: string } } | { ok: false, error: string }}
 */
export function parseProxyInput(rawInput, defaultProtocol = 'http') {
  if (typeof rawInput !== 'string' || !rawInput.trim()) {
    return { ok: false, error: 'Vui lòng nhập thông tin proxy (ví dụ: ip:port hoặc ip:port:user:pass).' };
  }

  const trimmed = rawInput.trim();
  let protocol = normalizeProtocolValue(defaultProtocol);
  let rest = trimmed;

  const schemeMatch = trimmed.match(/^([a-zA-Z][a-zA-Z0-9+.-]*):\/\/(.*)$/s);
  if (schemeMatch) {
    protocol = normalizeProtocolValue(schemeMatch[1]);
    if (!protocol) {
      return { ok: false, error: 'Giao thức proxy không được hỗ trợ (chỉ hỗ trợ HTTP hoặc SOCKS5).' };
    }
    rest = schemeMatch[2];
  } else if (!protocol) {
    return { ok: false, error: 'Giao thức proxy mặc định không hợp lệ (chỉ hỗ trợ HTTP hoặc SOCKS5).' };
  }

  if (!rest) {
    return { ok: false, error: 'Thiếu địa chỉ máy chủ và cổng proxy.' };
  }

  // Detect `host:port:user:pass` first (preserving `:` and `@` inside password)
  const colonParts = rest.split(':');
  if (colonParts.length >= 4 && isValidHost(colonParts[0]) && parseStrictPort(colonParts[1]) && !colonParts[2].includes('@')) {
    return {
      ok: true,
      proxy: {
        protocol,
        host: colonParts[0],
        port: parseStrictPort(colonParts[1]),
        username: colonParts[2].trim(),
        password: colonParts.slice(3).join(':'),
      },
    };
  }

  const atIndex = rest.lastIndexOf('@');
  if (atIndex !== -1) {
    const authPart = rest.slice(0, atIndex);
    const hostPortPart = rest.slice(atIndex + 1);
    const hostPort = parseHostPort(hostPortPart);
    if (!hostPort) {
      return { ok: false, error: 'Địa chỉ host hoặc cổng proxy không hợp lệ (cổng phải từ 1 đến 65535).' };
    }
    const colonIdx = authPart.indexOf(':');
    const username = (colonIdx === -1 ? authPart : authPart.slice(0, colonIdx)).trim();
    const password = colonIdx === -1 ? '' : authPart.slice(colonIdx + 1);
    return {
      ok: true,
      proxy: {
        protocol,
        host: hostPort.host,
        port: hostPort.port,
        username,
        password,
      },
    };
  }

  const hostPort = parseHostPort(rest);
  if (!hostPort) {
    return { ok: false, error: 'Định dạng proxy không hợp lệ hoặc cổng ngoài phạm vi 1-65535.' };
  }

  return {
    ok: true,
    proxy: {
      protocol,
      host: hostPort.host,
      port: hostPort.port,
      username: '',
      password: '',
    },
  };
}

function sanitizeCheckState(primary, fallback = DEFAULT_ACCOUNT_NETWORK) {
  const src = primary && typeof primary === 'object' ? primary : {};
  const lastCheckedIp = typeof src.lastCheckedIp === 'string' ? src.lastCheckedIp : fallback.lastCheckedIp;
  const lastCheckedAt =
    typeof src.lastCheckedAt === 'number' && Number.isFinite(src.lastCheckedAt)
      ? src.lastCheckedAt
      : src.lastCheckedAt === null
        ? null
        : fallback.lastCheckedAt;
  const lastCheckOk =
    typeof src.lastCheckOk === 'boolean'
      ? src.lastCheckOk
      : src.lastCheckOk === null
        ? null
        : fallback.lastCheckOk;
  const lastCheckError = typeof src.lastCheckError === 'string' ? src.lastCheckError : fallback.lastCheckError;
  return { lastCheckedIp, lastCheckedAt, lastCheckOk, lastCheckError };
}

function sanitizeStandaloneNetwork(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const mode = src.mode === 'proxy' ? 'proxy' : 'direct';
  const checkState = sanitizeCheckState(src);
  if (mode === 'direct') {
    return { ...DEFAULT_ACCOUNT_NETWORK, ...checkState };
  }
  const protocol = normalizeProtocolValue(src.protocol) || 'http';
  const host = typeof src.host === 'string' ? src.host.trim() : '';
  const port = parseStrictPort(src.port) || 0;
  const username = typeof src.username === 'string' ? src.username.trim() : '';
  const password = typeof src.password === 'string' ? src.password : '';
  return {
    mode: 'proxy',
    protocol,
    host,
    port,
    username,
    password,
    ...checkState,
  };
}

/**
 * Normalizes a partial network patch onto `DEFAULT_ACCOUNT_NETWORK`, preserving/clearing credentials
 * and resetting cached IP check state whenever the connection tuple changes.
 * @param {object} input
 * @param {object | null} [existing=null]
 * @returns {object}
 */
export function normalizeNetworkConfig(input, existing = null) {
  if (!existing) {
    return sanitizeStandaloneNetwork(input);
  }

  const prev = sanitizeStandaloneNetwork(existing);
  const src = input && typeof input === 'object' ? input : {};
  const mode = (src.mode ?? prev.mode) === 'proxy' ? 'proxy' : 'direct';

  if (mode === 'direct') {
    const tupleChanged =
      prev.mode !== 'direct' ||
      prev.host !== '' ||
      prev.port !== 0 ||
      prev.username !== '' ||
      prev.password !== '';
    return {
      ...DEFAULT_ACCOUNT_NETWORK,
      ...(tupleChanged ? EMPTY_CHECK_STATE : sanitizeCheckState(src, prev)),
    };
  }

  const protocol = normalizeProtocolValue(src.protocol ?? prev.protocol) || 'http';
  const host = String(src.host !== undefined ? src.host : prev.host).trim();
  const port = src.port !== undefined ? parseStrictPort(src.port) || 0 : prev.port;
  const username = String(src.username !== undefined ? src.username : prev.username).trim();

  const sameEndpoint =
    prev.mode === 'proxy' &&
    prev.protocol === protocol &&
    prev.host.toLowerCase() === host.toLowerCase() &&
    prev.port === port;

  let password = '';
  if (sameEndpoint && (src.keepPassword === true || src.password === undefined)) {
    password = prev.password;
  } else if (typeof src.password === 'string') {
    password = src.password;
  }

  const tupleChanged =
    prev.mode !== 'proxy' ||
    prev.protocol !== protocol ||
    prev.host.toLowerCase() !== host.toLowerCase() ||
    prev.port !== port ||
    prev.username !== username ||
    prev.password !== password;

  return {
    mode: 'proxy',
    protocol,
    host,
    port,
    username,
    password,
    ...(tupleChanged ? EMPTY_CHECK_STATE : sanitizeCheckState(src, prev)),
  };
}

/**
 * Returns a canonical endpoint key (`'direct'` or `'protocol://host:port'`).
 * @param {object} network
 * @returns {string}
 */
export function getProxyEndpointKey(network) {
  if (!network || network.mode !== 'proxy') return 'direct';
  const protocol = normalizeProtocolValue(network.protocol) || 'http';
  const host = String(network.host || '').trim().toLowerCase();
  const port = parseStrictPort(network.port);
  if (!host || !port) return '';
  return `${protocol}://${host}:${port}`;
}

/**
 * Evaluates configuration and exit-IP conflicts for `targetAccountId` against enabled sibling accounts.
 * @param {Array<object>} accounts
 * @param {string} targetAccountId
 * @param {{ includeTargetIfDisabled?: boolean }} [options]
 * @returns {Array<{ code: 'INVALID_PROXY' | 'DUPLICATE_DIRECT' | 'DUPLICATE_PROXY' | 'DUPLICATE_EXIT_IP', message: string, conflictAccountId?: string, conflictAccountName?: string }>}
 */
export function findNetworkConflicts(accounts, targetAccountId, { includeTargetIfDisabled = false } = {}) {
  const list = Array.isArray(accounts) ? accounts : [];
  const target = list.find((a) => a && a.id === targetAccountId);
  if (!target) return [];
  if (target.enabled === false && !includeTargetIfDisabled) return [];

  const targetNet = normalizeNetworkConfig(target.network || {});
  const conflicts = [];

  if (targetNet.mode === 'proxy' && !isValidProxyConfig(targetNet)) {
    conflicts.push({
      code: 'INVALID_PROXY',
      message: 'Cấu hình proxy chưa đầy đủ hoặc không hợp lệ (kiểm tra lại host và cổng 1-65535).',
    });
  }

  const targetProxyKey = targetNet.mode === 'proxy' && isValidProxyConfig(targetNet) ? getProxyEndpointKey(targetNet) : '';
  const targetExitIp = targetNet.lastCheckOk === true && targetNet.lastCheckedIp ? targetNet.lastCheckedIp.trim().toLowerCase() : '';

  for (const other of list) {
    if (!other || other.id === target.id || other.enabled === false) continue;
    const otherNet = normalizeNetworkConfig(other.network || {});
    const otherLabel = other.name || other.id;

    if (targetNet.mode === 'direct' && otherNet.mode === 'direct') {
      conflicts.push({
        code: 'DUPLICATE_DIRECT',
        message: `Trùng IP mạng nhà với tài khoản "${otherLabel}". Chỉ được phép tối đa 1 tài khoản đang bật dùng IP mạng nhà.`,
        conflictAccountId: other.id,
        conflictAccountName: otherLabel,
      });
    }

    if (targetProxyKey && otherNet.mode === 'proxy' && isValidProxyConfig(otherNet)) {
      const otherProxyKey = getProxyEndpointKey(otherNet);
      if (otherProxyKey && otherProxyKey === targetProxyKey) {
        conflicts.push({
          code: 'DUPLICATE_PROXY',
          message: `Trùng cấu hình Proxy (${targetProxyKey}) với tài khoản "${otherLabel}".`,
          conflictAccountId: other.id,
          conflictAccountName: otherLabel,
        });
      }
    }

    if (targetExitIp && otherNet.lastCheckOk === true && otherNet.lastCheckedIp) {
      const otherExitIp = otherNet.lastCheckedIp.trim().toLowerCase();
      if (otherExitIp && otherExitIp === targetExitIp) {
        conflicts.push({
          code: 'DUPLICATE_EXIT_IP',
          message: `IP đầu ra thực tế (${targetNet.lastCheckedIp.trim()}) bị trùng với tài khoản "${otherLabel}".`,
          conflictAccountId: other.id,
          conflictAccountName: otherLabel,
        });
      }
    }
  }

  return conflicts;
}

function sanitizeMessageForSecrets(message, proxy) {
  let out = String(message || '');
  const secrets = [];
  if (proxy?.password) {
    secrets.push(proxy.password);
    try {
      secrets.push(encodeURIComponent(proxy.password));
    } catch {
      // ignore
    }
    if (proxy.username !== undefined) {
      secrets.push(Buffer.from(`${proxy.username || ''}:${proxy.password}`, 'utf8').toString('base64'));
    }
  }
  for (const secret of secrets) {
    if (secret && secret.length >= 4) {
      out = out.split(secret).join('***');
    }
  }
  return out;
}

function createSocketReader(socket) {
  const chunks = [];
  let totalLength = 0;
  let ended = false;
  let socketErr = null;
  let pendingWaiter = null;

  const flush = () => {
    if (!pendingWaiter) return;
    const { need, resolve, reject } = pendingWaiter;
    if (totalLength >= need) {
      pendingWaiter = null;
      const merged = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, totalLength);
      const out = merged.subarray(0, need);
      const rest = merged.subarray(need);
      chunks.length = 0;
      if (rest.length > 0) {
        chunks.push(rest);
        totalLength = rest.length;
      } else {
        totalLength = 0;
      }
      resolve(out);
      return;
    }
    if (socketErr) {
      pendingWaiter = null;
      reject(socketErr);
      return;
    }
    if (ended) {
      pendingWaiter = null;
      reject(new Error('EOF'));
    }
  };

  const onData = (chunk) => {
    if (!chunk?.length) return;
    chunks.push(chunk);
    totalLength += chunk.length;
    flush();
  };
  const onEnd = () => {
    ended = true;
    flush();
  };
  const onError = (err) => {
    socketErr = err;
    flush();
  };
  const onClose = () => {
    ended = true;
    flush();
  };

  socket.on('data', onData);
  socket.on('end', onEnd);
  socket.on('error', onError);
  socket.on('close', onClose);

  return {
    readExact(need) {
      if (need === 0) return Promise.resolve(Buffer.alloc(0));
      return new Promise((resolve, reject) => {
        pendingWaiter = { need, resolve, reject };
        flush();
      });
    },
    detach() {
      socket.off('data', onData);
      socket.off('end', onEnd);
      socket.off('error', onError);
      socket.off('close', onClose);
      if (totalLength > 0) {
        const leftover = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, totalLength);
        chunks.length = 0;
        totalLength = 0;
        socket.unshift(leftover);
      }
    },
  };
}

/**
 * Opens a TCP tunnel to `targetHost:targetPort` via an upstream SOCKS5 server (RFC 1928 + RFC 1929 + ATYP=0x03).
 */
async function dialSocks5({ proxy, targetHost, targetPort, timeoutMs = 10000 }) {
  const hostBuf = Buffer.from(String(targetHost), 'utf8');
  if (!hostBuf.length || hostBuf.length > 255) {
    throw new NetworkStepError('INVALID_PROXY', 'Tên miền đích không hợp lệ cho SOCKS5.');
  }
  const hasAuth = Boolean(proxy.username || proxy.password);
  const userBuf = Buffer.from(proxy.username || '', 'utf8');
  const passBuf = Buffer.from(proxy.password || '', 'utf8');
  if (hasAuth && (userBuf.length > 255 || passBuf.length > 255)) {
    throw new NetworkStepError('INVALID_PROXY', 'Tên đăng nhập hoặc mật khẩu proxy SOCKS5 vượt quá 255 byte.');
  }

  const socket = net.createConnection({ host: proxy.host, port: proxy.port });
  socket.setNoDelay(true);
  socket.on('error', () => {});

  let timedOut = false;
  let stage = 'connect';
  const timer = setTimeout(() => {
    timedOut = true;
    socket.destroy();
  }, timeoutMs);
  const cleanupTimer = () => clearTimeout(timer);

  try {
    await new Promise((resolve, reject) => {
      const onConnect = () => {
        socket.off('error', onErr);
        socket.off('close', onPrematureClose);
        resolve();
      };
      const onErr = (err) => {
        socket.off('connect', onConnect);
        socket.off('close', onPrematureClose);
        const code = err?.code;
        if (UNREACHABLE_ERR_CODES.has(code) || stage === 'connect') {
          reject(new NetworkStepError('PROXY_UNREACHABLE', 'Không thể kết nối tới máy chủ proxy SOCKS5.'));
        } else {
          reject(err);
        }
      };
      const onPrematureClose = () => {
        socket.off('connect', onConnect);
        socket.off('error', onErr);
        reject(new NetworkStepError('PROXY_UNREACHABLE', 'Kết nối tới proxy SOCKS5 bị đóng sớm.'));
      };

      socket.once('connect', onConnect);
      socket.once('error', onErr);
      socket.once('close', onPrematureClose);
    });

    const reader = createSocketReader(socket);
    try {
      stage = 'greeting';
      const greeting = hasAuth ? Buffer.from([0x05, 0x02, 0x00, 0x02]) : Buffer.from([0x05, 0x01, 0x00]);
      socket.write(greeting);
      const methodReply = await reader.readExact(2);
      if (methodReply[0] !== 0x05) {
        throw new NetworkStepError('PROXY_UNREACHABLE', 'Máy chủ proxy SOCKS5 phản hồi giao thức không hợp lệ.');
      }

      const chosenMethod = methodReply[1];
      if (chosenMethod === 0xff || (chosenMethod === 0x02 && !hasAuth)) {
        throw new NetworkStepError('PROXY_AUTH_FAILED', 'Proxy SOCKS5 yêu cầu xác thực hoặc từ chối phương thức đăng nhập.');
      }

      if (chosenMethod === 0x02) {
        stage = 'auth';
        const authPacket = Buffer.concat([
          Buffer.from([0x01, userBuf.length]),
          userBuf,
          Buffer.from([passBuf.length]),
          passBuf,
        ]);
        socket.write(authPacket);
        const authReply = await reader.readExact(2);
        if (authReply[0] !== 0x01 || authReply[1] !== 0x00) {
          throw new NetworkStepError('PROXY_AUTH_FAILED', 'Xác thực proxy SOCKS5 thất bại (sai tài khoản hoặc mật khẩu).');
        }
      } else if (chosenMethod !== 0x00) {
        throw new NetworkStepError('PROXY_AUTH_FAILED', 'Proxy SOCKS5 chọn phương thức xác thực không được hỗ trợ.');
      }

      stage = 'request';
      const portBuf = Buffer.allocUnsafe(2);
      portBuf.writeUInt16BE(targetPort, 0);
      const connectReq = Buffer.concat([
        Buffer.from([0x05, 0x01, 0x00, 0x03, hostBuf.length]),
        hostBuf,
        portBuf,
      ]);
      socket.write(connectReq);

      const headReply = await reader.readExact(4);
      if (headReply[0] !== 0x05) {
        throw new NetworkStepError('IP_CHECK_FAILED', 'Phản hồi SOCKS5 CONNECT không hợp lệ.');
      }
      if (headReply[1] !== 0x00) {
        throw new NetworkStepError('IP_CHECK_FAILED', `Proxy SOCKS5 không thể kết nối tới đích (mã ${headReply[1]}).`);
      }

      const atyp = headReply[3];
      if (atyp === 0x01) {
        await reader.readExact(6);
      } else if (atyp === 0x03) {
        const lenBuf = await reader.readExact(1);
        await reader.readExact(lenBuf[0] + 2);
      } else if (atyp === 0x04) {
        await reader.readExact(18);
      } else {
        throw new NetworkStepError('IP_CHECK_FAILED', 'Proxy SOCKS5 trả về kiểu địa chỉ không xác định.');
      }

      reader.detach();
      cleanupTimer();
      return socket;
    } catch (err) {
      reader.detach();
      throw err;
    }
  } catch (err) {
    cleanupTimer();
    socket.destroy();
    if (timedOut) {
      throw new NetworkStepError('PROXY_TIMEOUT', 'Kết nối tới proxy SOCKS5 quá thời gian chờ.');
    }
    if (err instanceof NetworkStepError) throw err;
    if (stage === 'auth') {
      throw new NetworkStepError('PROXY_AUTH_FAILED', 'Xác thực proxy SOCKS5 thất bại.');
    }
    if (UNREACHABLE_ERR_CODES.has(err?.code)) {
      throw new NetworkStepError('PROXY_UNREACHABLE', 'Không thể kết nối tới máy chủ proxy SOCKS5.');
    }
    throw new NetworkStepError('IP_CHECK_FAILED', 'Lỗi kết nối qua proxy SOCKS5.');
  }
}

function upgradeToTls(socket, servername, timeoutMs) {
  return new Promise((resolve, reject) => {
    const tlsSocket = tls.connect({ socket, servername });
    tlsSocket.on('error', () => {});
    const timer = setTimeout(() => {
      tlsSocket.destroy();
      reject(new NetworkStepError('IP_CHECK_FAILED', 'Bắt tay TLS với dịch vụ kiểm tra IP qua proxy quá thời gian chờ.'));
    }, timeoutMs);

    const onSecure = () => {
      clearTimeout(timer);
      tlsSocket.off('error', onErr);
      resolve(tlsSocket);
    };
    const onErr = () => {
      clearTimeout(timer);
      tlsSocket.off('secureConnect', onSecure);
      tlsSocket.destroy();
      reject(new NetworkStepError('IP_CHECK_FAILED', 'Không thể thiết lập kết nối TLS qua proxy.'));
    };

    tlsSocket.once('secureConnect', onSecure);
    tlsSocket.once('error', onErr);
  });
}

async function requestOverTransportSocket(transportSocket, targetUrl, timeoutMs, errorMessage) {
  const targetPort = Number(targetUrl.port || (targetUrl.protocol === 'https:' ? 443 : 80));
  const req = http.request({
    createConnection: () => transportSocket,
    hostname: targetUrl.hostname,
    port: targetPort,
    method: 'GET',
    path: `${targetUrl.pathname}${targetUrl.search}`,
    headers: {
      Host: targetUrl.host,
      'User-Agent': 'fb-group-tool/1.0',
      Accept: 'application/json, text/plain',
      Connection: 'close',
    },
  });
  try {
    return await readHttpResponseBody(req, timeoutMs);
  } catch (err) {
    if (err instanceof NetworkStepError) throw err;
    throw new NetworkStepError('IP_CHECK_FAILED', errorMessage);
  }
}

function readHttpResponseBody(req, timeoutMs, getTimeoutError = null) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (err, val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) reject(err);
      else resolve(val);
    };

    const timer = setTimeout(() => {
      req.destroy();
      const timeoutErr =
        typeof getTimeoutError === 'function'
          ? getTimeoutError()
          : new NetworkStepError('IP_CHECK_FAILED', 'Dịch vụ kiểm tra IP quá thời gian chờ.');
      finish(timeoutErr);
    }, timeoutMs);

    req.on('response', (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        finish(null, { statusCode: res.statusCode || 0, body: Buffer.concat(chunks).toString('utf8') });
      });
      res.on('error', () => {
        finish(new NetworkStepError('IP_CHECK_FAILED', 'Lỗi đọc phản hồi từ máy chủ kiểm tra IP.'));
      });
    });

    req.on('error', (err) => {
      finish(err);
    });

    req.end();
  });
}

function extractIpFromBody(body, mode) {
  const trimmed = String(body || '').trim();
  if (!trimmed) return null;

  let candidate = '';
  if (mode === 'json' || (!mode && trimmed.startsWith('{'))) {
    try {
      const parsed = JSON.parse(trimmed);
      candidate = typeof parsed?.ip === 'string' ? parsed.ip.trim() : '';
    } catch {
      if (mode === 'json') return null;
      candidate = trimmed.split(/\r?\n/)[0].trim();
    }
  } else {
    candidate = trimmed.split(/\r?\n/)[0].trim();
  }

  return net.isIP(candidate) !== 0 ? candidate : null;
}

async function requestDirectEndpoint(targetUrl, timeoutMs) {
  const transport = targetUrl.protocol === 'https:' ? https : http;
  const req = transport.request(targetUrl, {
    method: 'GET',
    agent: false,
    headers: {
      'User-Agent': 'fb-group-tool/1.0',
      Accept: 'application/json, text/plain',
      Connection: 'close',
    },
  });
  try {
    return await readHttpResponseBody(req, timeoutMs);
  } catch (err) {
    if (err instanceof NetworkStepError) throw err;
    throw new NetworkStepError('IP_CHECK_FAILED', 'Không thể kết nối tới dịch vụ kiểm tra IP.');
  }
}

async function requestViaHttpProxy(proxy, targetUrl, timeoutMs) {
  const targetPort = Number(targetUrl.port || (targetUrl.protocol === 'https:' ? 443 : 80));
  const hasAuth = Boolean(proxy.username || proxy.password);
  const authHeader = hasAuth
    ? `Basic ${Buffer.from(`${proxy.username}:${proxy.password}`, 'utf8').toString('base64')}`
    : undefined;

  if (targetUrl.protocol === 'http:') {
    const headers = {
      Host: targetUrl.host,
      'User-Agent': 'fb-group-tool/1.0',
      Accept: 'application/json, text/plain',
      Connection: 'close',
      ...(authHeader ? { 'Proxy-Authorization': authHeader } : {}),
    };
    const req = http.request({
      host: proxy.host,
      port: proxy.port,
      method: 'GET',
      path: targetUrl.href,
      agent: false,
      headers,
    });
    let proxySocketConnected = false;
    req.on('socket', (sock) => {
      if (!sock.connecting) {
        proxySocketConnected = true;
      } else {
        sock.once('connect', () => {
          proxySocketConnected = true;
        });
      }
    });
    let res;
    try {
      res = await readHttpResponseBody(req, timeoutMs, () =>
        proxySocketConnected
          ? new NetworkStepError('IP_CHECK_FAILED', 'Dịch vụ kiểm tra IP qua proxy HTTP quá thời gian chờ.')
          : new NetworkStepError('PROXY_TIMEOUT', 'Kết nối tới proxy HTTP quá thời gian chờ.')
      );
    } catch (err) {
      if (err instanceof NetworkStepError) throw err;
      if (UNREACHABLE_ERR_CODES.has(err?.code)) {
        throw new NetworkStepError('PROXY_UNREACHABLE', 'Không thể kết nối tới máy chủ proxy HTTP.');
      }
      throw new NetworkStepError('IP_CHECK_FAILED', 'Lỗi kết nối qua proxy HTTP.');
    }
    if (res.statusCode === 407) {
      throw new NetworkStepError('PROXY_AUTH_FAILED', 'Xác thực proxy HTTP thất bại (sai tài khoản hoặc mật khẩu).');
    }
    return res;
  }

  // HTTPS via HTTP CONNECT tunnel
  const startedAt = Date.now();
  const authority = `${targetUrl.hostname}:${targetPort}`;
  const socket = await new Promise((resolve, reject) => {
    let settled = false;
    const finish = (err, sock) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) reject(err);
      else resolve(sock);
    };

    const connectReq = http.request({
      host: proxy.host,
      port: proxy.port,
      method: 'CONNECT',
      path: authority,
      agent: false,
      headers: {
        Host: authority,
        Connection: 'close',
        ...(authHeader ? { 'Proxy-Authorization': authHeader } : {}),
      },
    });

    const timer = setTimeout(() => {
      connectReq.destroy();
      finish(new NetworkStepError('PROXY_TIMEOUT', 'Kết nối CONNECT qua proxy HTTP quá thời gian chờ.'));
    }, timeoutMs);

    connectReq.on('connect', (proxyRes, sock, head) => {
      sock.on('error', () => {});
      if (proxyRes.statusCode === 407) {
        sock.destroy();
        finish(new NetworkStepError('PROXY_AUTH_FAILED', 'Xác thực proxy HTTP thất bại (sai tài khoản hoặc mật khẩu).'));
        return;
      }
      if (proxyRes.statusCode !== 200) {
        sock.destroy();
        finish(new NetworkStepError('IP_CHECK_FAILED', `Proxy HTTP trả về mã lỗi ${proxyRes.statusCode}.`));
        return;
      }
      if (head?.length) sock.unshift(head);
      finish(null, sock);
    });

    connectReq.on('response', (proxyRes) => {
      proxyRes.resume();
      if (proxyRes.statusCode === 407) {
        finish(new NetworkStepError('PROXY_AUTH_FAILED', 'Xác thực proxy HTTP thất bại (sai tài khoản hoặc mật khẩu).'));
      } else {
        finish(new NetworkStepError('IP_CHECK_FAILED', `Proxy HTTP trả về mã lỗi ${proxyRes.statusCode}.`));
      }
    });

    connectReq.on('error', (err) => {
      if (UNREACHABLE_ERR_CODES.has(err?.code)) {
        finish(new NetworkStepError('PROXY_UNREACHABLE', 'Không thể kết nối tới máy chủ proxy HTTP.'));
      } else {
        finish(new NetworkStepError('IP_CHECK_FAILED', 'Lỗi kết nối tới proxy HTTP.'));
      }
    });

    connectReq.end();
  });

  const remainingMs = () => Math.max(200, timeoutMs - (Date.now() - startedAt));
  let tlsSocket;
  try {
    tlsSocket = await upgradeToTls(socket, targetUrl.hostname, remainingMs());
    return await requestOverTransportSocket(
      tlsSocket,
      targetUrl,
      remainingMs(),
      'Lỗi đọc dữ liệu HTTPS qua proxy HTTP.'
    );
  } finally {
    tlsSocket?.destroy();
    socket.destroy();
  }
}

async function requestViaSocks5Proxy(proxy, targetUrl, timeoutMs) {
  const startedAt = Date.now();
  const targetPort = Number(targetUrl.port || (targetUrl.protocol === 'https:' ? 443 : 80));
  const sock = await dialSocks5({
    proxy,
    targetHost: targetUrl.hostname,
    targetPort,
    timeoutMs,
  });

  const remainingMs = () => Math.max(200, timeoutMs - (Date.now() - startedAt));
  let transportSocket = sock;
  try {
    if (targetUrl.protocol === 'https:') {
      transportSocket = await upgradeToTls(sock, targetUrl.hostname, remainingMs());
    }
    return await requestOverTransportSocket(
      transportSocket,
      targetUrl,
      remainingMs(),
      'Lỗi truy vấn dịch vụ IP qua proxy SOCKS5.'
    );
  } finally {
    transportSocket.destroy();
    sock.destroy();
  }
}

function normalizeEndpointList(endpoints) {
  const rawList = Array.isArray(endpoints) && endpoints.length > 0 ? endpoints : DEFAULT_IP_CHECK_ENDPOINTS;
  return rawList.map((entry) =>
    typeof entry === 'string' ? { url: entry, mode: undefined } : { url: entry.url, mode: entry.mode }
  );
}

/**
 * Verifies the live exit IP of an account network config (`direct`, `http` proxy, or `socks5` proxy).
 * Never includes proxy passwords in error messages.
 * @param {object} network
 * @param {{ timeoutMs?: number, endpoints?: Array<string | { url: string, mode?: 'json' | 'plain' }> }} [options]
 * @returns {Promise<{ ok: true, ip: string, latencyMs: number } | { ok: false, errorCode: 'INVALID_PROXY' | 'PROXY_AUTH_FAILED' | 'PROXY_UNREACHABLE' | 'PROXY_TIMEOUT' | 'IP_CHECK_FAILED', message: string }>}
 */
export async function checkAccountIp(network, { timeoutMs = 10000, endpoints } = {}) {
  const startedAt = Date.now();
  const netCfg = normalizeNetworkConfig(network || {});

  if (netCfg.mode === 'proxy') {
    const rawProto = network?.protocol;
    const explicitProtoValid = rawProto === undefined || rawProto === '' || normalizeProtocolValue(rawProto) !== null;
    if (!explicitProtoValid || !isValidProxyConfig(netCfg)) {
      return {
        ok: false,
        errorCode: 'INVALID_PROXY',
        message: 'Cấu hình proxy không hợp lệ (kiểm tra giao thức, host và cổng 1-65535).',
      };
    }
  }

  const endpointList = normalizeEndpointList(endpoints);
  let lastError = new NetworkStepError('IP_CHECK_FAILED', 'Không thể kiểm tra IP công khai.');

  for (const ep of endpointList) {
    let targetUrl;
    try {
      targetUrl = new URL(ep.url);
    } catch {
      lastError = new NetworkStepError('IP_CHECK_FAILED', 'URL dịch vụ kiểm tra IP không hợp lệ.');
      continue;
    }

    try {
      const response =
        netCfg.mode === 'direct'
          ? await requestDirectEndpoint(targetUrl, timeoutMs)
          : netCfg.protocol === 'socks5'
            ? await requestViaSocks5Proxy(netCfg, targetUrl, timeoutMs)
            : await requestViaHttpProxy(netCfg, targetUrl, timeoutMs);

      if (response.statusCode >= 200 && response.statusCode < 300) {
        const ip = extractIpFromBody(response.body, ep.mode);
        if (ip) {
          return {
            ok: true,
            ip,
            latencyMs: Date.now() - startedAt,
          };
        }
      }
      lastError = new NetworkStepError('IP_CHECK_FAILED', `Dịch vụ kiểm tra IP phản hồi không hợp lệ (HTTP ${response.statusCode}).`);
    } catch (err) {
      lastError =
        err instanceof NetworkStepError
          ? err
          : new NetworkStepError('IP_CHECK_FAILED', 'Không thể kiểm tra IP công khai.');

      if (
        lastError.errorCode === 'PROXY_AUTH_FAILED' ||
        lastError.errorCode === 'PROXY_UNREACHABLE' ||
        lastError.errorCode === 'PROXY_TIMEOUT'
      ) {
        break;
      }
    }
  }

  return {
    ok: false,
    errorCode: lastError.errorCode,
    message: sanitizeMessageForSecrets(lastError.message, netCfg),
  };
}

/**
 * Manages lightweight per-account local HTTP proxies on `127.0.0.1:0` that tunnel
 * HTTP requests and HTTPS `CONNECT` streams through authenticated upstream SOCKS5 servers.
 */
export class Socks5BridgeManager {
  constructor({ dialTimeoutMs = 15000 } = {}) {
    this.dialTimeoutMs = dialTimeoutMs;
    this._bridges = new Map();
    this._locks = new Map();
  }

  _buildConfigKey(proxyConfig) {
    const host = String(proxyConfig?.host || '').trim().toLowerCase();
    const port = parseStrictPort(proxyConfig?.port) || 0;
    const username = String(proxyConfig?.username || '').trim();
    const password = String(proxyConfig?.password || '');
    return `${host}:${port}:${username}:${password}`;
  }

  async _withAccountLock(accountId, fn) {
    const prev = this._locks.get(accountId) || Promise.resolve();
    let release;
    const current = new Promise((resolve) => {
      release = resolve;
    });
    const tail = prev.then(() => current);
    this._locks.set(accountId, tail);

    await prev;
    try {
      return await fn();
    } finally {
      release();
      if (this._locks.get(accountId) === tail) {
        this._locks.delete(accountId);
      }
    }
  }

  async ensureBridge(accountId, proxyConfig) {
    return this._withAccountLock(accountId, async () => {
      const normalized = normalizeNetworkConfig({
        mode: 'proxy',
        protocol: 'socks5',
        host: proxyConfig?.host,
        port: proxyConfig?.port,
        username: proxyConfig?.username,
        password: proxyConfig?.password,
      });
      if (!isValidProxyConfig(normalized)) {
        throw new Error('Cấu hình SOCKS5 không hợp lệ để mở cầu nối cục bộ.');
      }

      const configKey = this._buildConfigKey(normalized);
      const existing = this._bridges.get(accountId);
      if (existing && existing.configKey === configKey && existing.server.listening) {
        return { server: existing.url, port: existing.port };
      }

      if (existing) {
        await this._teardownBridge(accountId, existing);
      }

      const sockets = new Set();
      const trackSocket = (sock) => {
        sockets.add(sock);
        sock.on('close', () => sockets.delete(sock));
      };

      const server = http.createServer();
      const bridgeRecord = { configKey, server, port: 0, url: '', sockets };

      server.on('connection', (sock) => {
        trackSocket(sock);
        sock.on('error', () => {});
      });

      server.on('connect', async (req, clientSocket, head) => {
        clientSocket.on('error', () => {});
        trackSocket(clientSocket);

        const target = parseHostPort(String(req.url || ''));
        if (!target) {
          clientSocket.write('HTTP/1.1 400 Bad Request\r\n\r\n');
          clientSocket.destroy();
          return;
        }

        let upstreamSocket;
        try {
          upstreamSocket = await dialSocks5({
            proxy: normalized,
            targetHost: target.host,
            targetPort: target.port,
            timeoutMs: this.dialTimeoutMs,
          });
        } catch {
          if (!clientSocket.destroyed) {
            clientSocket.write('HTTP/1.1 502 Bad Gateway\r\n\r\n');
            clientSocket.destroy();
          }
          return;
        }

        if (clientSocket.destroyed || this._bridges.get(accountId) !== bridgeRecord) {
          upstreamSocket.destroy();
          clientSocket.destroy();
          return;
        }

        trackSocket(upstreamSocket);
        clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        if (head?.length) {
          upstreamSocket.write(head);
        }

        clientSocket.pipe(upstreamSocket);
        upstreamSocket.pipe(clientSocket);

        const abortBoth = () => {
          clientSocket.destroy();
          upstreamSocket.destroy();
        };
        clientSocket.on('error', abortBoth);
        upstreamSocket.on('error', abortBoth);
        clientSocket.on('close', () => upstreamSocket.destroy());
        upstreamSocket.on('close', () => clientSocket.destroy());
      });

      server.on('request', async (req, res) => {
        req.on('error', () => {});
        res.on('error', () => {});

        let targetUrl;
        try {
          targetUrl =
            req.url && /^https?:\/\//i.test(req.url)
              ? new URL(req.url)
              : new URL(`http://${req.headers.host || ''}${req.url || '/'}`);
        } catch {
          res.writeHead(400);
          res.end('Bad Request');
          return;
        }

        const targetPort = Number(targetUrl.port || (targetUrl.protocol === 'https:' ? 443 : 80));
        let upstreamSocket;
        try {
          upstreamSocket = await dialSocks5({
            proxy: normalized,
            targetHost: targetUrl.hostname,
            targetPort,
            timeoutMs: this.dialTimeoutMs,
          });
        } catch {
          if (!res.headersSent) res.writeHead(502);
          res.end('Bad Gateway');
          return;
        }

        if (req.destroyed || res.destroyed || this._bridges.get(accountId) !== bridgeRecord) {
          upstreamSocket.destroy();
          return;
        }

        trackSocket(upstreamSocket);
        const forwardHeaders = { ...req.headers };
        delete forwardHeaders['proxy-connection'];
        delete forwardHeaders['proxy-authorization'];
        forwardHeaders.host = targetUrl.host;
        forwardHeaders.connection = 'close';

        let responseFinished = false;
        const abortOrFail = () => {
          if (responseFinished) return;
          responseFinished = true;
          upstreamSocket.destroy();
          if (!res.headersSent) {
            res.writeHead(502);
            res.end('Bad Gateway');
          } else {
            res.destroy();
          }
        };

        const proxyReq = http.request(
          {
            createConnection: () => upstreamSocket,
            hostname: targetUrl.hostname,
            port: targetPort,
            method: req.method,
            path: `${targetUrl.pathname}${targetUrl.search}`,
            headers: forwardHeaders,
          },
          (proxyRes) => {
            res.writeHead(proxyRes.statusCode || 502, proxyRes.headers);
            proxyRes.on('error', abortOrFail);
            proxyRes.on('aborted', abortOrFail);
            proxyRes.on('close', () => {
              if (!proxyRes.complete) abortOrFail();
            });
            proxyRes.on('end', () => {
              responseFinished = true;
              upstreamSocket.destroy();
            });
            proxyRes.pipe(res);
          }
        );

        proxyReq.on('error', abortOrFail);
        res.on('close', () => {
          if (!res.writableFinished) upstreamSocket.destroy();
        });
        req.pipe(proxyReq);
      });

      await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', () => {
          server.off('error', reject);
          resolve();
        });
      });

      const addr = server.address();
      bridgeRecord.port = addr.port;
      bridgeRecord.url = `http://127.0.0.1:${addr.port}`;
      this._bridges.set(accountId, bridgeRecord);

      return { server: bridgeRecord.url, port: bridgeRecord.port };
    });
  }

  async _teardownBridge(accountId, record) {
    if (this._bridges.get(accountId) === record) {
      this._bridges.delete(accountId);
    }
    for (const sock of record.sockets) {
      sock.destroy();
    }
    record.sockets.clear();
    record.server.closeAllConnections?.();
    await new Promise((resolve) => record.server.close(() => resolve()));
  }

  async closeBridge(accountId) {
    return this._withAccountLock(accountId, async () => {
      const existing = this._bridges.get(accountId);
      if (!existing) return;
      await this._teardownBridge(accountId, existing);
    });
  }

  async closeAll() {
    const accountIds = [...new Set([...this._bridges.keys(), ...this._locks.keys()])];
    await Promise.all(accountIds.map((id) => this.closeBridge(id)));
  }
}
