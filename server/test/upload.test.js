// The two upload routes, against the real server and a simulated phone:
// refused callers are answered before they send a file, accepted ones reach
// the phone.
const test = require('node:test');
const assert = require('node:assert');
const { spawn } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const WebSocket = require('ws');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'phoneremote-up-'));
const port = 20000 + crypto.randomInt(20000);
const base = `http://127.0.0.1:${port}`;
const received = new Map(); // destination path → bytes the phone got
let server, phone, token;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const json = (url, body, headers = {}) => fetch(base + url, {
  method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body),
});

const upload = (url, bytes, headers = {}) => fetch(base + url, {
  method: 'POST', headers: { 'content-type': 'application/octet-stream', ...headers }, body: bytes,
});

// Announce a 50 MB body and send none of it: only a server that decides before
// reading the file can answer.
const statusWithoutBody = (url, headers = {}) => new Promise((resolve, reject) => {
  const req = http.request(base + url, {
    method: 'POST',
    headers: { 'content-type': 'application/octet-stream', 'content-length': 50 * 1024 * 1024, ...headers },
  }, (res) => { resolve(res.statusCode); req.destroy(); });
  req.setTimeout(5000, () => req.destroy(new Error('no answer until the file is sent')));
  req.on('error', reject);
  req.flushHeaders();
});

function answerAsPhone(raw) {
  const msg = JSON.parse(raw);
  if (msg.type === 'pf_upload_start') received.set(msg.id, { path: msg.path, parts: [] });
  if (msg.type !== 'pf_upload_chunk') return;
  const file = received.get(msg.id);
  file.parts.push(Buffer.from(msg.data, 'base64'));
  if (msg.done) received.set(file.path, Buffer.concat(file.parts));
  phone.send(JSON.stringify({ type: msg.done ? 'pf_upload_ok' : 'pf_upload_chunk_ack', id: msg.id, index: msg.index }));
}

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
  const res = await json('/api/register', { email: 'up@example.com', password: crypto.randomBytes(9).toString('hex') });
  ({ token } = await res.json());
});

test.after(async () => {
  phone?.terminate();
  if (server.exitCode === null) {
    const gone = new Promise((r) => server.once('exit', r));
    server.kill();
    await gone;
  }
  fs.rmSync(dir, { recursive: true, force: true });
});

test('refused uploads are answered without reading the file', async () => {
  const url = '/api/phone-files/upload?deviceId=test-phone&path=/storage/emulated/0/Download/a.bin';
  assert.strictEqual(await statusWithoutBody(url), 401);
  assert.strictEqual(await statusWithoutBody(url, { authorization: 'Bearer not-a-token' }), 401);
  assert.strictEqual(await statusWithoutBody(`${url}&token=${token}`), 401); // never from the URL
  assert.strictEqual(await statusWithoutBody(url, { authorization: `Bearer ${token}` }), 503); // phone offline
  assert.strictEqual(await statusWithoutBody('/mcp/upload/not-a-link'), 410);
});

test('a signed-in upload reaches the phone', async () => {
  phone = new WebSocket(`ws://127.0.0.1:${port}`);
  await new Promise((resolve, reject) => { phone.once('open', resolve); phone.once('error', reject); });
  phone.on('message', answerAsPhone);
  phone.send(JSON.stringify({ type: 'auth', token }));
  await sleep(200);
  phone.send(JSON.stringify({ type: 'register', role: 'phone', deviceId: 'test-phone' }));
  await sleep(500);

  const bytes = crypto.randomBytes(150 * 1024); // three chunks
  const dest = '/storage/emulated/0/Download/a.bin';
  const res = await upload(`/api/phone-files/upload?deviceId=test-phone&path=${dest}`, bytes, { authorization: `Bearer ${token}` });
  assert.strictEqual(res.status, 200);
  assert.deepStrictEqual(received.get(dest), bytes);
});

test('a one-time upload link works once', async () => {
  const call = await json('/mcp', {
    jsonrpc: '2.0', id: 1, method: 'tools/call',
    params: { name: 'send_local_file', arguments: { deviceId: 'test-phone', name: 'b.txt' } },
  }, { authorization: `Bearer ${token}`, accept: 'application/json, text/event-stream' });
  const link = (await call.text()).match(/\/mcp\/upload\/[\w-]+/);
  assert.ok(link, 'no upload link returned');

  const res = await upload(link[0], Buffer.from('hello'));
  assert.strictEqual(res.status, 200);
  assert.strictEqual(String(received.get('/storage/emulated/0/Download/b.txt')), 'hello');
  assert.strictEqual(await statusWithoutBody(link[0]), 410);
});
