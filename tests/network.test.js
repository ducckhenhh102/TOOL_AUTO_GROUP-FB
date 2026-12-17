import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import {
  DEFAULT_ACCOUNT_NETWORK,
  parseProxyInput,
  normalizeNetworkConfig,
  getProxyEndpointKey,
  findNetworkConflicts,
  checkAccountIp,
  Socks5BridgeManager,
} from '../src/core/network.js';

/**
 * Starts an HTTP server on 127.0.0.1:0 and tracks sockets for clean teardown.
 */
async function startHttpServer(handler) {
  const sockets = new Set();
  const server = http.createServer(handler);
  server.on('connection', (sock) => {
    sockets.add(sock);
    sock.on('close', () => sockets.delete(sock));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    port,
    server,
    async close() {
      for (const s of sockets) s.destroy();
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(() => resolve()));
    },
  };
}

/**
 * Starts a local HTTP forward/CONNECT proxy requiring Basic auth.
 */
async function startMockHttpProxy({ expectedUser, expectedPass, hostMap = {} }) {
  const sockets = new Set();
  const seenAuth = [];
  const server = http.createServer((req, res) => {
    const auth = req.headers['proxy-authorization'] || '';
    seenAuth.push(auth);
    const expectedHeader = `Basic ${Buffer.from(`${expectedUser}:${expectedPass}`, 'utf8').toString('base64')}`;
    if (auth !== expectedHeader) {
      res.writeHead(407, { 'Proxy-Authenticate': 'Basic realm="MockProxy"' });
      res.end('Proxy Authentication Required');
      return;
    }

    const targetUrl = new URL(req.url);
    const connectHost = hostMap[targetUrl.hostname] || targetUrl.hostname;
    const upstream = http.request(
      {
        hostname: connectHost,
        port: Number(targetUrl.port || 80),
        path: targetUrl.pathname + targetUrl.search,
        method: req.method,
        headers: { ...req.headers, host: targetUrl.host },
      },
      (upRes) => {
        res.writeHead(upRes.statusCode || 502, upRes.headers);
        upRes.pipe(res);
      }
    );
    upstream.on('error', (err) => {
      if (!res.headersSent) res.writeHead(502);
      res.end(err.message);
    });
    req.pipe(upstream);
  });

  server.on('connection', (sock) => {
    sockets.add(sock);
    sock.on('close', () => sockets.delete(sock));
  });

  server.on('connect', (req, clientSock, head) => {
    const auth = req.headers['proxy-authorization'] || '';
    seenAuth.push(auth);
    const expectedHeader = `Basic ${Buffer.from(`${expectedUser}:${expectedPass}`, 'utf8').toString('base64')}`;
    if (auth !== expectedHeader) {
      clientSock.write('HTTP/1.1 407 Proxy Authentication Required\r\n\r\n');
      clientSock.destroy();
      return;
    }
    const [rawHost, rawPort] = req.url.split(':');
    const connectHost = hostMap[rawHost] || rawHost;
    const upstream = net.createConnection({ host: connectHost, port: Number(rawPort) }, () => {
      clientSock.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head?.length) upstream.write(head);
      upstream.pipe(clientSock);
      clientSock.pipe(upstream);
    });
    sockets.add(upstream);
    upstream.on('close', () => sockets.delete(upstream));
    upstream.on('error', () => clientSock.destroy());
    clientSock.on('error', () => upstream.destroy());
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    port: server.address().port,
    seenAuth,
    async close() {
      for (const s of sockets) s.destroy();
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(() => resolve()));
    },
  };
}

/**
 * Starts a local RFC 1928 + RFC 1929 SOCKS5 server requiring username/password auth.
 */
async function startMockSocks5Server({ expectedUser, expectedPass, hostMap = {} }) {
  const sockets = new Set();
  const seenTargets = [];
  const server = net.createServer((client) => {
    sockets.add(client);
    client.on('close', () => sockets.delete(client));
    let stage = 'greeting';
    let buf = Buffer.alloc(0);
    let upstream = null;

    const failAndClose = (bytes) => {
      if (bytes) client.write(Buffer.from(bytes));
      client.destroy();
    };

    const processBuf = () => {
      if (stage === 'tunnel') return;

      if (stage === 'greeting') {
        if (buf.length < 2) return;
        const ver = buf[0];
        const nMethods = buf[1];
        if (buf.length < 2 + nMethods) return;
        const methods = buf.subarray(2, 2 + nMethods);
        buf = buf.subarray(2 + nMethods);
        if (ver !== 0x05 || !methods.includes(0x02)) {
          return failAndClose([0x05, 0xff]);
        }
        client.write(Buffer.from([0x05, 0x02]));
        stage = 'auth';
      }

      if (stage === 'auth') {
        if (buf.length < 2) return;
        const authVer = buf[0];
        const uLen = buf[1];
        if (buf.length < 2 + uLen + 1) return;
        const uName = buf.subarray(2, 2 + uLen).toString('utf8');
        const pLen = buf[2 + uLen];
        if (buf.length < 3 + uLen + pLen) return;
        const pWord = buf.subarray(3 + uLen, 3 + uLen + pLen).toString('utf8');
        buf = buf.subarray(3 + uLen + pLen);

        if (authVer !== 0x01 || uName !== expectedUser || pWord !== expectedPass) {
          client.write(Buffer.from([0x01, 0x01]));
          client.destroy();
          return;
        }
        client.write(Buffer.from([0x01, 0x00]));
        stage = 'request';
      }

      if (stage === 'request') {
        if (buf.length < 4) return;
        const ver = buf[0];
        const cmd = buf[1];
        const atyp = buf[3];
        if (ver !== 0x05 || cmd !== 0x01) {
          return failAndClose([0x05, 0x07, 0x00, 0x01, 0, 0, 0, 0, 0, 0]);
        }

        let targetHost = '';
        let offset = 4;
        if (atyp === 0x01) {
          if (buf.length < offset + 6) return;
          targetHost = `${buf[4]}.${buf[5]}.${buf[6]}.${buf[7]}`;
          offset += 4;
        } else if (atyp === 0x03) {
          if (buf.length < offset + 1) return;
          const len = buf[offset];
          if (buf.length < offset + 1 + len + 2) return;
          targetHost = buf.subarray(offset + 1, offset + 1 + len).toString('utf8');
          offset += 1 + len;
        } else {
          return failAndClose([0x05, 0x08, 0x00, 0x01, 0, 0, 0, 0, 0, 0]);
        }
        const targetPort = buf.readUInt16BE(offset);
        buf = buf.subarray(offset + 2);
        seenTargets.push({ atyp, targetHost, targetPort });
        stage = 'connecting';

        const connectHost = hostMap[targetHost] || targetHost;
        upstream = net.createConnection({ host: connectHost, port: targetPort }, () => {
          stage = 'tunnel';
          client.write(Buffer.from([0x05, 0x00, 0x00, 0x01, 127, 0, 0, 1, 0, 0]));
          if (buf.length > 0) {
            upstream.write(buf);
            buf = Buffer.alloc(0);
          }
          client.pipe(upstream);
          upstream.pipe(client);
        });
        sockets.add(upstream);
        upstream.on('close', () => sockets.delete(upstream));
        upstream.on('error', () => {
          if (stage !== 'tunnel') {
            failAndClose([0x05, 0x05, 0x00, 0x01, 0, 0, 0, 0, 0, 0]);
          } else {
            client.destroy();
          }
        });
      }
    };

    client.on('data', (chunk) => {
      if (stage === 'tunnel') return;
      buf = Buffer.concat([buf, chunk]);
      processBuf();
    });
    client.on('error', () => upstream?.destroy());
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    port: server.address().port,
    seenTargets,
    async close() {
      for (const s of sockets) s.destroy();
      await new Promise((resolve) => server.close(() => resolve()));
    },
  };
}

/**
 * Reserves an ephemeral port and immediately closes it so connections fail with ECONNREFUSED.
 */
async function getClosedPort() {
  const srv = net.createServer();
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const { port } = srv.address();
  await new Promise((resolve) => srv.close(() => resolve()));
  return port;
}

test('DEFAULT_ACCOUNT_NETWORK is frozen and matches required schema', () => {
  assert.equal(Object.isFrozen(DEFAULT_ACCOUNT_NETWORK), true);
  assert.deepEqual(DEFAULT_ACCOUNT_NETWORK, {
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
});

test('parseProxyInput parses supported formats including passwords with : and @, and rejects invalid inputs', () => {
  assert.deepEqual(parseProxyInput('103.1.2.3:8080'), {
    ok: true,
    proxy: { protocol: 'http', host: '103.1.2.3', port: 8080, username: '', password: '' },
  });

  assert.deepEqual(parseProxyInput('103.1.2.3:8080:u1:p@ss:123'), {
    ok: true,
    proxy: { protocol: 'http', host: '103.1.2.3', port: 8080, username: 'u1', password: 'p@ss:123' },
  });

  assert.deepEqual(parseProxyInput('http://u1:p1@103.1.2.3:8080'), {
    ok: true,
    proxy: { protocol: 'http', host: '103.1.2.3', port: 8080, username: 'u1', password: 'p1' },
  });

  assert.deepEqual(parseProxyInput('https://u1:p1@103.1.2.3:8443'), {
    ok: true,
    proxy: { protocol: 'http', host: '103.1.2.3', port: 8443, username: 'u1', password: 'p1' },
  });

  assert.deepEqual(parseProxyInput('socks5://u1:p1@103.1.2.3:1080'), {
    ok: true,
    proxy: { protocol: 'socks5', host: '103.1.2.3', port: 1080, username: 'u1', password: 'p1' },
  });

  assert.deepEqual(parseProxyInput('u1:p1@103.1.2.3:8080'), {
    ok: true,
    proxy: { protocol: 'http', host: '103.1.2.3', port: 8080, username: 'u1', password: 'p1' },
  });

  assert.deepEqual(parseProxyInput('u1:p@ss:123@103.1.2.3:8080', 'socks5'), {
    ok: true,
    proxy: { protocol: 'socks5', host: '103.1.2.3', port: 8080, username: 'u1', password: 'p@ss:123' },
  });

  for (const bad of ['', '   ', ':8080', 'u1:p1@:8080', '103.1.2.3:0', '103.1.2.3:70000', '103.1.2.3:abc', '103.1 2.3:8080', 'ftp://103.1.2.3:21']) {
    const res = parseProxyInput(bad);
    assert.equal(res.ok, false, `Expected failure for "${bad}"`);
    assert.equal(typeof res.error, 'string');
    assert.ok(res.error.length > 0);
  }

  const secretFail = parseProxyInput('ftp://u1:SuperSecret99@103.1.2.3:21');
  assert.equal(secretFail.ok, false);
  assert.equal(secretFail.error.includes('SuperSecret99'), false);
});

test('normalizeNetworkConfig preserves/resets password and IP check status properly, and getProxyEndpointKey formats keys', () => {
  const existing = normalizeNetworkConfig({
    mode: 'proxy',
    protocol: 'socks5',
    host: '103.1.2.3',
    port: 1080,
    username: 'u1',
    password: 'p@ss:123',
    lastCheckedIp: '103.1.2.3',
    lastCheckedAt: 1700000000000,
    lastCheckOk: true,
    lastCheckError: '',
  });
  assert.equal(existing.lastCheckedIp, '103.1.2.3');
  assert.equal(existing.lastCheckOk, true);
  assert.equal(getProxyEndpointKey(existing), 'socks5://103.1.2.3:1080');

  // Same endpoint + keepPassword preserves password and cached IP check
  const same = normalizeNetworkConfig(
    { mode: 'proxy', protocol: 'socks5', host: '103.1.2.3', port: 1080, username: 'u1', password: '', keepPassword: true },
    existing
  );
  assert.equal(same.password, 'p@ss:123');
  assert.equal(same.lastCheckedIp, '103.1.2.3');
  assert.equal(same.lastCheckOk, true);

  // Changing host clears cached IP check and does NOT leak old password onto new endpoint
  const changedHost = normalizeNetworkConfig(
    { mode: 'proxy', protocol: 'socks5', host: '103.9.9.9', port: 1080, username: 'u1', keepPassword: true },
    existing
  );
  assert.equal(changedHost.password, '');
  assert.equal(changedHost.lastCheckedIp, '');
  assert.equal(changedHost.lastCheckedAt, null);
  assert.equal(changedHost.lastCheckOk, null);
  assert.equal(changedHost.lastCheckError, '');

  // Changing username on same endpoint clears cached IP check
  const changedUser = normalizeNetworkConfig(
    { mode: 'proxy', protocol: 'socks5', host: '103.1.2.3', port: 1080, username: 'u2', keepPassword: true },
    existing
  );
  assert.equal(changedUser.password, 'p@ss:123');
  assert.equal(changedUser.lastCheckedIp, '');
  assert.equal(changedUser.lastCheckOk, null);

  // Switching to direct clears proxy fields and cached IP check
  const switchedDirect = normalizeNetworkConfig({ mode: 'direct' }, existing);
  assert.deepEqual(switchedDirect, DEFAULT_ACCOUNT_NETWORK);
  assert.equal(getProxyEndpointKey(switchedDirect), 'direct');
});

test('findNetworkConflicts enforces INVALID_PROXY, DUPLICATE_DIRECT, DUPLICATE_PROXY, DUPLICATE_EXIT_IP and ignores disabled siblings', () => {
  const accounts = [
    {
      id: 'a1',
      name: 'Nick 1',
      enabled: true,
      network: { mode: 'direct', lastCheckedIp: '113.1.1.1', lastCheckOk: true },
    },
    {
      id: 'a2',
      name: 'Nick 2',
      enabled: true,
      network: { mode: 'direct', lastCheckedIp: '113.1.1.1', lastCheckOk: true },
    },
    {
      id: 'a3',
      name: 'Nick 3',
      enabled: true,
      network: { mode: 'proxy', protocol: 'http', host: 'Proxy.Host.Com', port: 8080, lastCheckedIp: '103.2.2.2', lastCheckOk: true },
    },
    {
      id: 'a4',
      name: 'Nick 4',
      enabled: true,
      network: { mode: 'proxy', protocol: 'http', host: 'proxy.host.com', port: 8080, lastCheckedIp: '103.2.2.2', lastCheckOk: true },
    },
    {
      id: 'a5',
      name: 'Nick 5 (tắt)',
      enabled: false,
      network: { mode: 'direct', lastCheckedIp: '103.2.2.2', lastCheckOk: true },
    },
    {
      id: 'a6',
      name: 'Nick 6 (lỗi proxy)',
      enabled: true,
      network: { mode: 'proxy', protocol: 'http', host: '', port: 0 },
    },
  ];

  const c1 = findNetworkConflicts(accounts, 'a1');
  assert.deepEqual(c1.map((c) => c.code), ['DUPLICATE_DIRECT', 'DUPLICATE_EXIT_IP']);
  assert.equal(c1[0].conflictAccountId, 'a2');

  const c3 = findNetworkConflicts(accounts, 'a3');
  assert.deepEqual(c3.map((c) => c.code), ['DUPLICATE_PROXY', 'DUPLICATE_EXIT_IP']);
  assert.equal(c3[0].conflictAccountId, 'a4');

  // Disabled sibling a5 must be ignored by enabled accounts, and disabled target only checked when includeTargetIfDisabled=true
  assert.deepEqual(findNetworkConflicts(accounts, 'a5'), []);
  const c5Included = findNetworkConflicts(accounts, 'a5', { includeTargetIfDisabled: true });
  assert.equal(c5Included.some((c) => c.code === 'DUPLICATE_DIRECT'), true);
  assert.equal(c5Included.some((c) => c.code === 'DUPLICATE_EXIT_IP'), true);

  const c6 = findNetworkConflicts(accounts, 'a6');
  assert.deepEqual(c6.map((c) => c.code), ['INVALID_PROXY']);
});

test('checkAccountIp succeeds in direct mode with fallback endpoints', async (t) => {
  const srv = await startHttpServer((req, res) => {
    if (req.url === '/fail') {
      res.writeHead(500);
      res.end('Internal Error');
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ip: '113.55.66.77' }));
  });
  t.after(() => srv.close());

  const res = await checkAccountIp(
    { mode: 'direct' },
    {
      endpoints: [
        { url: `http://127.0.0.1:${srv.port}/fail`, mode: 'plain' },
        { url: `http://127.0.0.1:${srv.port}/json`, mode: 'json' },
      ],
    }
  );
  assert.equal(res.ok, true);
  assert.equal(res.ip, '113.55.66.77');
  assert.equal(typeof res.latencyMs, 'number');
});

test('checkAccountIp falls back on endpoint timeout and returns IP_CHECK_FAILED (not PROXY_TIMEOUT) in direct mode', async (t) => {
  const srv = await startHttpServer((req, res) => {
    if (req.url === '/stall') {
      // Never respond so endpoint read times out
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end('113.77.88.99');
  });
  const socks = await startMockSocks5Server({
    expectedUser: 'u1',
    expectedPass: 'p1',
    hostMap: { 'ep.local': '127.0.0.1' },
  });
  const proxy = await startMockHttpProxy({ expectedUser: 'u1', expectedPass: 'p1', hostMap: { 'ep.local': '127.0.0.1' } });
  t.after(async () => {
    await proxy.close();
    await socks.close();
    await srv.close();
  });

  // 1) Direct mode: ep1 stalls -> falls back to ep2
  const directFallback = await checkAccountIp(
    { mode: 'direct' },
    {
      timeoutMs: 120,
      endpoints: [
        { url: `http://127.0.0.1:${srv.port}/stall`, mode: 'plain' },
        { url: `http://127.0.0.1:${srv.port}/ok`, mode: 'plain' },
      ],
    }
  );
  assert.equal(directFallback.ok, true);
  assert.equal(directFallback.ip, '113.77.88.99');

  // 2) Direct mode: all endpoints stall -> IP_CHECK_FAILED (no proxy configured)
  const directAllStall = await checkAccountIp(
    { mode: 'direct' },
    {
      timeoutMs: 100,
      endpoints: [{ url: `http://127.0.0.1:${srv.port}/stall`, mode: 'plain' }],
    }
  );
  assert.equal(directAllStall.ok, false);
  assert.equal(directAllStall.errorCode, 'IP_CHECK_FAILED');

  // 3) Proxy mode (SOCKS5 & HTTP): tunnel succeeds, ep1 stalls -> falls back to ep2
  const socksFallback = await checkAccountIp(
    { mode: 'proxy', protocol: 'socks5', host: '127.0.0.1', port: socks.port, username: 'u1', password: 'p1' },
    {
      timeoutMs: 120,
      endpoints: [
        { url: `http://ep.local:${srv.port}/stall`, mode: 'plain' },
        { url: `http://ep.local:${srv.port}/ok`, mode: 'plain' },
      ],
    }
  );
  assert.equal(socksFallback.ok, true);
  assert.equal(socksFallback.ip, '113.77.88.99');

  const httpProxyFallback = await checkAccountIp(
    { mode: 'proxy', protocol: 'http', host: '127.0.0.1', port: proxy.port, username: 'u1', password: 'p1' },
    {
      timeoutMs: 120,
      endpoints: [
        { url: `http://ep.local:${srv.port}/stall`, mode: 'plain' },
        { url: `http://ep.local:${srv.port}/ok`, mode: 'plain' },
      ],
    }
  );
  assert.equal(httpProxyFallback.ok, true);
  assert.equal(httpProxyFallback.ip, '113.77.88.99');
});

test('checkAccountIp authenticates via local mock HTTP proxy and hides password on auth failure', async (t) => {
  const ipSrv = await startHttpServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end('103.88.99.11\n');
  });
  const proxy = await startMockHttpProxy({ expectedUser: 'u1', expectedPass: 'p@ss:123' });
  t.after(async () => {
    await proxy.close();
    await ipSrv.close();
  });

  const okRes = await checkAccountIp(
    { mode: 'proxy', protocol: 'http', host: '127.0.0.1', port: proxy.port, username: 'u1', password: 'p@ss:123' },
    { endpoints: [{ url: `http://127.0.0.1:${ipSrv.port}/ip`, mode: 'plain' }] }
  );
  assert.equal(okRes.ok, true);
  assert.equal(okRes.ip, '103.88.99.11');

  const secret = 'WrongSecret:p@ss';
  const badRes = await checkAccountIp(
    { mode: 'proxy', protocol: 'http', host: '127.0.0.1', port: proxy.port, username: 'u1', password: secret },
    { endpoints: [{ url: `http://127.0.0.1:${ipSrv.port}/ip`, mode: 'plain' }] }
  );
  assert.equal(badRes.ok, false);
  assert.equal(badRes.errorCode, 'PROXY_AUTH_FAILED');
  assert.equal(badRes.message.includes(secret), false);
});

test('checkAccountIp authenticates via local mock SOCKS5 server (RFC 1929) and hides password on auth failure', async (t) => {
  const ipSrv = await startHttpServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end('104.22.33.44');
  });
  const socks = await startMockSocks5Server({
    expectedUser: 'u_socks',
    expectedPass: 'p@ss:456',
    hostMap: { 'ip.local': '127.0.0.1' },
  });
  t.after(async () => {
    await socks.close();
    await ipSrv.close();
  });

  const okRes = await checkAccountIp(
    { mode: 'proxy', protocol: 'socks5', host: '127.0.0.1', port: socks.port, username: 'u_socks', password: 'p@ss:456' },
    { endpoints: [{ url: `http://ip.local:${ipSrv.port}/ip`, mode: 'plain' }] }
  );
  assert.equal(okRes.ok, true);
  assert.equal(okRes.ip, '104.22.33.44');
  assert.equal(socks.seenTargets[0].atyp, 0x03);
  assert.equal(socks.seenTargets[0].targetHost, 'ip.local');

  const secret = 'BadSocksSecret@123';
  const badRes = await checkAccountIp(
    { mode: 'proxy', protocol: 'socks5', host: '127.0.0.1', port: socks.port, username: 'u_socks', password: secret },
    { endpoints: [{ url: `http://ip.local:${ipSrv.port}/ip`, mode: 'plain' }] }
  );
  assert.equal(badRes.ok, false);
  assert.equal(badRes.errorCode, 'PROXY_AUTH_FAILED');
  assert.equal(badRes.message.includes(secret), false);
});

test('checkAccountIp returns INVALID_PROXY, PROXY_UNREACHABLE, PROXY_TIMEOUT, and IP_CHECK_FAILED on non-IP body', async (t) => {
  const badCfg = await checkAccountIp({ mode: 'proxy', protocol: 'http', host: '', port: 0 });
  assert.equal(badCfg.ok, false);
  assert.equal(badCfg.errorCode, 'INVALID_PROXY');

  const htmlSrv = await startHttpServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html' });
    res.end('<html><body>Not an IP</body></html>');
  });
  t.after(() => htmlSrv.close());

  const badBody = await checkAccountIp(
    { mode: 'direct' },
    { endpoints: [{ url: `http://127.0.0.1:${htmlSrv.port}/`, mode: 'plain' }] }
  );
  assert.equal(badBody.ok, false);
  assert.equal(badBody.errorCode, 'IP_CHECK_FAILED');

  const closedPort = await getClosedPort();
  const unreachable = await checkAccountIp(
    { mode: 'proxy', protocol: 'http', host: '127.0.0.1', port: closedPort },
    { endpoints: [{ url: 'http://127.0.0.1:1/ip', mode: 'plain' }] }
  );
  assert.equal(unreachable.ok, false);
  assert.equal(unreachable.errorCode, 'PROXY_UNREACHABLE');

  const hangSockets = new Set();
  const hangingSrv = net.createServer((sock) => {
    hangSockets.add(sock);
    sock.on('error', () => {});
    sock.on('close', () => hangSockets.delete(sock));
    // Intentionally never respond
  });
  await new Promise((resolve) => hangingSrv.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    for (const s of hangSockets) s.destroy();
    await new Promise((resolve) => hangingSrv.close(() => resolve()));
  });

  const timedOut = await checkAccountIp(
    { mode: 'proxy', protocol: 'socks5', host: '127.0.0.1', port: hangingSrv.address().port, username: 'u', password: 'p' },
    { timeoutMs: 120, endpoints: [{ url: 'http://ip.local:80/ip', mode: 'plain' }] }
  );
  assert.equal(timedOut.ok, false);
  assert.equal(timedOut.errorCode, 'PROXY_TIMEOUT');
});

test('Socks5BridgeManager tunnels HTTP and CONNECT over authenticated SOCKS5, reuses/replaces bridge, and shuts down cleanly', async (t) => {
  const targetSrv = await startHttpServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end(`ok:${req.url}`);
  });
  const socks = await startMockSocks5Server({
    expectedUser: 'bridge_u',
    expectedPass: 'b@ss:789',
    hostMap: { 'target.local': '127.0.0.1' },
  });
  const bridgeMgr = new Socks5BridgeManager();
  t.after(async () => {
    await bridgeMgr.closeAll();
    await socks.close();
    await targetSrv.close();
  });

  const cfg1 = { protocol: 'socks5', host: '127.0.0.1', port: socks.port, username: 'bridge_u', password: 'b@ss:789' };
  const b1 = await bridgeMgr.ensureBridge('acc_1', cfg1);
  assert.equal(b1.server, `http://127.0.0.1:${b1.port}`);

  // Reuse identical config -> same port
  const b1Same = await bridgeMgr.ensureBridge('acc_1', { ...cfg1 });
  assert.equal(b1Same.port, b1.port);

  // 1) Plain HTTP request via bridge
  const httpBody = await new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port: b1.port,
        path: `http://target.local:${targetSrv.port}/hello`,
        method: 'GET',
        headers: { Host: `target.local:${targetSrv.port}` },
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
      }
    );
    req.on('error', reject);
    req.end();
  });
  assert.equal(httpBody, 'ok:/hello');

  // 2) CONNECT tunnel via bridge
  const connectBody = await new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1',
      port: b1.port,
      method: 'CONNECT',
      path: `target.local:${targetSrv.port}`,
    });
    req.on('connect', (res, socket) => {
      assert.equal(res.statusCode, 200);
      socket.write(`GET /via-connect HTTP/1.1\r\nHost: target.local:${targetSrv.port}\r\nConnection: close\r\n\r\n`);
      const chunks = [];
      socket.on('data', (c) => chunks.push(c));
      socket.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
      socket.on('error', reject);
    });
    req.on('error', reject);
    req.end();
  });
  assert.match(connectBody, /ok:\/via-connect/);

  // Changing password replaces bridge with a new listening port and closes old port
  const socks2 = await startMockSocks5Server({
    expectedUser: 'bridge_u',
    expectedPass: 'newpass:999',
    hostMap: { 'target.local': '127.0.0.1' },
  });
  t.after(() => socks2.close());

  const b2 = await bridgeMgr.ensureBridge('acc_1', {
    protocol: 'socks5',
    host: '127.0.0.1',
    port: socks2.port,
    username: 'bridge_u',
    password: 'newpass:999',
  });
  assert.notEqual(b2.port, b1.port);

  await assert.rejects(
    () =>
      new Promise((resolve, reject) => {
        const s = net.createConnection({ host: '127.0.0.1', port: b1.port }, () => {
          s.destroy();
          resolve();
        });
        s.on('error', reject);
      })
  );

  await bridgeMgr.closeBridge('acc_1');
  await assert.rejects(
    () =>
      new Promise((resolve, reject) => {
        const s = net.createConnection({ host: '127.0.0.1', port: b2.port }, () => {
          s.destroy();
          resolve();
        });
        s.on('error', reject);
      })
  );
});

test('Socks5BridgeManager aborts downstream response on mid-stream upstream error without appending Bad Gateway', async (t) => {
  const targetSrv = await startHttpServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.write('partial-data-');
    setTimeout(() => res.socket?.destroy(), 25);
  });
  const socks = await startMockSocks5Server({
    expectedUser: 'bridge_u',
    expectedPass: 'p@ss:123',
    hostMap: { 'target.local': '127.0.0.1' },
  });
  const bridgeMgr = new Socks5BridgeManager();
  t.after(async () => {
    await bridgeMgr.closeAll();
    await socks.close();
    await targetSrv.close();
  });

  const bridge = await bridgeMgr.ensureBridge('acc_stream', {
    protocol: 'socks5',
    host: '127.0.0.1',
    port: socks.port,
    username: 'bridge_u',
    password: 'p@ss:123',
  });

  const outcome = await new Promise((resolve) => {
    const chunks = [];
    const req = http.request(
      {
        host: '127.0.0.1',
        port: bridge.port,
        path: `http://target.local:${targetSrv.port}/mid-crash`,
        method: 'GET',
        headers: { Host: `target.local:${targetSrv.port}` },
      },
      (res) => {
        res.on('data', (c) => chunks.push(c));
        res.on('error', (err) => {
          resolve({ aborted: true, timedOut: false, err, body: Buffer.concat(chunks).toString('utf8'), complete: res.complete });
        });
        res.on('close', () => {
          resolve({ aborted: !res.complete, timedOut: false, body: Buffer.concat(chunks).toString('utf8'), complete: res.complete });
        });
        res.on('end', () => {
          resolve({ aborted: false, timedOut: false, body: Buffer.concat(chunks).toString('utf8'), complete: res.complete });
        });
      }
    );
    req.setTimeout(1500, () => {
      req.destroy();
      resolve({ aborted: false, timedOut: true, body: Buffer.concat(chunks).toString('utf8'), complete: false });
    });
    req.on('error', (err) => {
      resolve({ aborted: true, timedOut: false, err, body: Buffer.concat(chunks).toString('utf8'), complete: false });
    });
    req.end();
  });

  assert.equal(outcome.timedOut, false);
  assert.equal(outcome.body.includes('Bad Gateway'), false);
  assert.equal(outcome.aborted || !outcome.complete, true);
});
