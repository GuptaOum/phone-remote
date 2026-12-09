/**
 * The dashboard served from this computer.
 *
 * The page's code comes from client/dist on your disk, built from this repo,
 * never from the server. A server that was taken over can then no longer swap
 * the page for one that steals the encrypted line: it only ever sees sealed
 * messages, exactly as with the helper.
 *
 * This process is a plain pipe to the server for the JSON API (/api) and the
 * WebSocket (/ws). Nothing else is passed through: a page or script from the
 * server would run here with this origin's keys.
 */
import http from 'node:http';
import https from 'node:https';
import { createReadStream, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { extname, join, normalize, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(new URL('../server/package.json', import.meta.url));
const { WebSocketServer, WebSocket } = require('ws');

const DIST = fileURLToPath(new URL('../client/dist/', import.meta.url));
const TYPES = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.json': 'application/json',
  '.woff2': 'font/woff2', '.webmanifest': 'application/manifest+json', '.txt': 'text/plain; charset=utf-8',
};

/** What the page may load. The map library is pinned by hash in index.html. */
const policy = (host) => [
  "default-src 'self'",
  "script-src 'self' https://unpkg.com",
  "style-src 'self' 'unsafe-inline' https://unpkg.com",
  "img-src 'self' data: blob: https://unpkg.com https://*.tile.openstreetmap.org",
  "media-src 'self' blob:",
  `connect-src 'self' ws://${host}`,
  "worker-src 'self' blob:",
  "object-src 'none'", "base-uri 'none'", "frame-ancestors 'none'",
].join('; ');

function proxyHttp(req, res, target) {
  const headers = { ...req.headers, host: target.host };
  delete headers['x-forwarded-for']; // nginx adds the real one
  const lib = target.protocol === 'https:' ? https : http;
  const up = lib.request({
    hostname: target.hostname, port: target.port || undefined, method: req.method, path: req.url, headers,
  }, (answer) => {
    // Whatever the server sends can be read as data here, never run.
    res.writeHead(answer.statusCode, {
      ...answer.headers, 'content-security-policy': "default-src 'none'; sandbox", 'x-content-type-options': 'nosniff',
    });
    answer.pipe(res);
  });
  up.on('error', (e) => {
    if (!res.headersSent) res.writeHead(502, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: `Cannot reach the server: ${e.message}` }));
  });
  res.on('close', () => up.destroy());
  req.pipe(up);
}

function serveFile(req, res, host) {
  let path;
  try { path = decodeURIComponent(new URL(req.url, 'http://x').pathname); } catch { path = '/'; }
  const file = normalize(join(DIST, path));
  let found = file.startsWith(DIST) ? file : null;
  try { if (found && !statSync(found).isFile()) found = null; } catch { found = null; }
  // Pages of the app are "/files", "/location" ...: they get index.html.
  // Anything with a file extension that does not exist is a real 404.
  if (!found && !extname(path)) found = join(DIST, 'index.html');
  if (!found) { res.writeHead(404); return res.end('Not found'); }
  res.writeHead(200, {
    'content-type': TYPES[extname(found)] || 'application/octet-stream',
    'content-security-policy': policy(host), 'x-content-type-options': 'nosniff',
    'referrer-policy': 'strict-origin-when-cross-origin', 'cache-control': 'no-cache',
  });
  createReadStream(found).pipe(res);
}

/** Start the local dashboard. Resolves with the running server. */
export function startDashboard({ serverUrl, port = 8787, log = console.error }) {
  const target = new URL(serverUrl);
  const hostOk = (req) => ['127.0.0.1', 'localhost'].some((h) => req.headers.host === `${h}:${server.address().port}`);

  const server = http.createServer((req, res) => {
    // Another website cannot reach this through DNS tricks: only our own name.
    if (!hostOk(req)) { res.writeHead(421); return res.end('Wrong host'); }
    if (req.url === '/api' || req.url.startsWith('/api/')) return proxyHttp(req, res, target);
    if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405); return res.end(); }
    serveFile(req, res, req.headers.host);
  });

  const sockets = new WebSocketServer({ noServer: true, maxPayload: 32 * 1024 * 1024 });
  server.on('upgrade', (req, socket, head) => {
    const same = req.headers.origin === `http://${req.headers.host}`;
    if (!hostOk(req) || !same || new URL(req.url, 'http://x').pathname !== '/ws') {
      socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      return socket.destroy();
    }
    sockets.handleUpgrade(req, socket, head, (client) => {
      const remote = new WebSocket(`${target.protocol === 'https:' ? 'wss' : 'ws'}://${target.host}/ws`, {
        maxPayload: 32 * 1024 * 1024,
      });
      const waiting = [];
      client.on('message', (data, isBinary) => {
        if (remote.readyState === WebSocket.OPEN) remote.send(data, { binary: isBinary });
        else waiting.push([data, isBinary]);
      });
      remote.on('open', () => { for (const [d, b] of waiting.splice(0)) remote.send(d, { binary: b }); });
      remote.on('message', (data, isBinary) => { if (client.readyState === WebSocket.OPEN) client.send(data, { binary: isBinary }); });
      const end = (code) => (ws) => { try { ws.close(code >= 4000 && code < 5000 ? code : 1000); } catch { /* closed */ } };
      client.on('close', () => end(1000)(remote));
      remote.on('close', (code) => end(code)(client));
      remote.on('error', () => end(1011)(client));
      client.on('error', () => end(1011)(remote));
    });
  });

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => {
      log(`Dashboard: http://127.0.0.1:${server.address().port}  (talks to ${target.origin})`);
      resolve(server);
    });
  });
}
