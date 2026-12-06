// Regression tests for the server's outer boundary: what a caller without an
// account, or with their own account, can send.
const test = require('node:test');
const assert = require('node:assert');
const { spawn } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const WebSocket = require('ws');
const { isBlockedLiteralHost, isBlockedIp, isSafeRedirectUri } = require('../src/services/urlGuard');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'phoneremote-sec-'));
const port = 40000 + crypto.randomInt(10000);
const base = `http://127.0.0.1:${port}`;
let server, token;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const alive = async () => assert.strictEqual((await fetch(`${base}/health`)).status, 200);
const post = (url, body, headers = {}) => fetch(base + url, {
  method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body),
});

test.before(async () => {
  server = spawn(process.execPath, ['src/index.js'], {
    cwd: path.join(__dirname, '..'),
    stdio: 'ignore',
    env: {
      ...process.env, PORT: String(port), DATABASE_URL: '', SQLITE_PATH: path.join(dir, 'test.db'),
      FILE_DIR: path.join(dir, 'files'), JWT_SECRET: crypto.randomBytes(24).toString('hex'),
    },
  });
  for (let i = 0; ; i++) {
    try { if ((await fetch(`${base}/health`)).ok) break; } catch (_) {}
    if (i > 100) throw new Error('server did not start');
    await sleep(200);
  }
  const res = await post('/api/register', { email: 'sec@example.com', password: crypto.randomBytes(9).toString('hex') });
  ({ token } = await res.json());
});

test.after(async () => {
  if (server.exitCode === null) {
    const gone = new Promise((r) => server.once('exit', r));
    server.kill();
    await gone;
  }
  fs.rmSync(dir, { recursive: true, force: true });
});

test('private addresses are refused however they are written', () => {
  const host = (u) => new URL(u).hostname;
  for (const url of [
    'http://127.0.0.1/', 'http://2130706433/', 'http://169.254.169.254/', 'http://10.1.2.3/', 'http://[::1]/',
    'http://[::ffff:127.0.0.1]/', 'http://[::ffff:169.254.169.254]/', 'http://[fd00:ec2::254]/', 'http://[fe90::1]/',
    'http://[64:ff9b::a9fe:a9fe]/', 'http://[2002:a9fe:a9fe::1]/',
  ]) assert.ok(isBlockedLiteralHost(host(url)), url);
  for (const url of ['http://93.184.216.34/', 'http://[2606:4700:4700::1111]/', 'http://example.com/']) {
    assert.ok(!isBlockedLiteralHost(host(url)), url);
  }
  assert.ok(isBlockedIp('::ffff:7f00:1'));
});

test('redirect URIs that would run script are refused', async () => {
  assert.ok(isSafeRedirectUri('https://claude.ai/api/mcp/auth_callback'));
  assert.ok(isSafeRedirectUri('cursor://anysphere.cursor-mcp/oauth/callback'));
  for (const uri of ['javascript:alert(1)//', ' JavaScript:alert(1)', 'data:text/html,x', 'not a url']) {
    assert.ok(!isSafeRedirectUri(uri), uri);
    assert.strictEqual((await post('/oauth/register', { redirect_uris: [uri] })).status, 400, uri);
  }
});

test('odd WebSocket messages do not stop the server', async () => {
  const ws = new WebSocket(`ws://127.0.0.1:${port}`);
  await new Promise((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject); });
  for (const raw of ['null', '7', '"x"', 'not json', 'x'.repeat(100000)]) ws.send(raw);
  ws.send(JSON.stringify({ type: 'auth', token }));
  ws.send(JSON.stringify({ type: 'register', role: 'phone', deviceId: { toString: null } }));
  await sleep(500);
  await alive();
  ws.terminate();
});

test('bad input to /qr and the token exchange gets an error, not a crash', async () => {
  assert.strictEqual((await fetch(`${base}/qr?url=${'a'.repeat(5000)}`)).status, 400);
  assert.strictEqual((await fetch(`${base}/qr?url=a&url=b`)).status, 400);

  const redirect_uri = 'https://claude.ai/api/mcp/auth_callback';
  const { client_id } = await (await post('/oauth/register', { redirect_uris: [redirect_uri] })).json();
  const auth = await post('/oauth/authorize', { client_id, redirect_uri, code_challenge: 'x' }, { authorization: `Bearer ${token}` });
  const code = new URL((await auth.json()).redirect).searchParams.get('code');
  const res = await post('/oauth/token', { grant_type: 'authorization_code', client_id, redirect_uri, code, code_verifier: 123 });
  assert.strictEqual(res.status, 400);
  await alive();
});

test('large bodies are only parsed for a signed-in MCP caller', async () => {
  const status = await new Promise((resolve, reject) => {
    const req = http.request(`${base}/mcp`, {
      method: 'POST', headers: { 'content-type': 'application/json', 'content-length': 20 * 1024 * 1024 },
    }, (res) => { resolve(res.statusCode); req.destroy(); });
    req.setTimeout(5000, () => req.destroy(new Error('no answer until the body is sent')));
    req.on('error', reject);
    req.flushHeaders();
  });
  assert.strictEqual(status, 401);
  const big = { email: 'a@example.com', password: 'x'.repeat(200 * 1024) };
  assert.strictEqual((await post('/api/login', big)).status, 413);

  // A signed-in caller still gets the large limit.
  const call = await post('/mcp', {
    jsonrpc: '2.0', id: 1, method: 'tools/list', params: { padding: 'x'.repeat(1024 * 1024) },
  }, { authorization: `Bearer ${token}`, accept: 'application/json, text/event-stream' });
  assert.strictEqual(call.status, 200);
});

test('a bad path in a multi-file download is refused before the zip starts', async () => {
  for (const query of ['paths=&paths=../..', 'paths=a&paths[x][y]=1']) {
    const res = await fetch(`${base}/api/files/download-zip?${query}`, { headers: { authorization: `Bearer ${token}` } });
    assert.strictEqual(res.status, 400, query);
    assert.match(res.headers.get('content-type'), /json/, query);
  }
  const ok = await fetch(`${base}/api/files/download-zip?paths=.`, { headers: { authorization: `Bearer ${token}` } });
  assert.strictEqual(ok.status, 200);
  assert.strictEqual(Buffer.from(await ok.arrayBuffer()).subarray(0, 2).toString(), 'PK');
});
