// Limits on what one signed-up account can make the server hold or store, and
// the OAuth consent rule, against the real server and a simulated phone.
const test = require('node:test');
const assert = require('node:assert');
const { spawn } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const WebSocket = require('ws');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'phoneremote-limits-'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const servers = [];
const sockets = [];

async function start(extraEnv = {}) {
  const port = 20000 + crypto.randomInt(30000);
  const sub = fs.mkdtempSync(path.join(dir, 's-'));
  const child = spawn(process.execPath, ['src/index.js'], {
    cwd: path.join(__dirname, '..'),
    stdio: 'ignore',
    env: {
      ...process.env, PORT: String(port), DATABASE_URL: '', SQLITE_PATH: path.join(sub, 'test.db'),
      FILE_DIR: path.join(sub, 'files'), JWT_SECRET: crypto.randomBytes(24).toString('hex'),
      TRANSFER_TOTAL_TIMEOUT_MS: '3000', USER_QUOTA_MB: '5', MIN_FREE_MB: '0', WS_AUTH_TIMEOUT_MS: '1500',
      ...extraEnv,
    },
  });
  servers.push(child);
  const base = `http://127.0.0.1:${port}`;
  for (let i = 0; ; i++) {
    try { if ((await fetch(`${base}/health`)).ok) break; } catch (_) {}
    if (i > 100) throw new Error('server did not start');
    await sleep(200);
  }
  return { port, base };
}

const json = (base, url, body, headers = {}) => fetch(base + url, {
  method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body),
});
const bearer = (t) => ({ authorization: `Bearer ${t}` });
async function account(base, email) {
  const res = await json(base, '/api/register', { email, password: crypto.randomBytes(9).toString('hex') });
  return (await res.json()).token;
}
const mcp = (base, token, name, args) => json(base, '/mcp', {
  jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args },
}, { ...bearer(token), accept: 'application/json, text/event-stream' });

// A phone that answers file pulls, and never acknowledges file pushes.
async function fakePhone(port, token, deviceId) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}`);
  sockets.push(ws);
  await new Promise((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject); });
  ws.on('message', (raw) => {
    const msg = JSON.parse(raw);
    if (msg.type !== 'pf_download') return;
    ws.send(JSON.stringify({ type: 'pf_chunk', id: msg.id, index: 0, total: 1, done: true, data: Buffer.from('hello phone file').toString('base64') }));
  });
  ws.send(JSON.stringify({ type: 'auth', token }));
  await sleep(200);
  ws.send(JSON.stringify({ type: 'register', role: 'phone', deviceId }));
  await sleep(500);
  return ws;
}

// Start an upload and report when (and how) the server answers.
function startUpload(base, token, deviceId, body = Buffer.alloc(4096, 1)) {
  const out = { status: null, text: '', req: null };
  out.done = new Promise((resolve) => {
    out.req = http.request(`${base}/api/phone-files/upload?deviceId=${deviceId}&path=/storage/emulated/0/Download/x.bin`, {
      method: 'POST', headers: { 'content-type': 'application/octet-stream', 'content-length': body.length, ...bearer(token) },
    }, (res) => {
      out.status = res.statusCode;
      res.on('data', (c) => { out.text += c; });
      res.on('end', resolve);
    });
    out.req.on('error', resolve);
    out.req.end(body);
  });
  return out;
}

test.after(async () => {
  sockets.forEach((s) => s.terminate());
  for (const s of servers) {
    if (s.exitCode === null) {
      const gone = new Promise((r) => s.once('exit', r));
      s.kill();
      await gone;
    }
  }
  fs.rmSync(dir, { recursive: true, force: true });
});

test('file transfers held in memory are bounded per account', async () => {
  const { port, base } = await start();
  const token = await account(base, 'mem@example.com');
  await fakePhone(port, token, 'phone-a');

  // get_file keeps each pulled file in memory until it is fetched: an account
  // that never fetches them must not be able to keep adding more.
  const links = [];
  for (let i = 0; i < 4; i++) {
    const res = await mcp(base, token, 'get_file', { deviceId: 'phone-a', path: `/storage/emulated/0/Download/f${i}.bin` });
    const found = (await res.text()).match(/\/mcp\/download\/[\w-]+/);
    assert.ok(found, `get_file #${i + 1} gave no link`);
    links.push(found[0]);
  }
  const first = await fetch(base + links[0]);
  const last = await fetch(base + links[3]);
  assert.strictEqual(first.status, 410, 'the oldest unfetched file should have been dropped');
  assert.strictEqual(last.status, 200);
  assert.strictEqual(await last.text(), 'hello phone file');
});

test('uploads in flight are capped, and none can be held for long', async () => {
  const { port, base } = await start();
  const token = await account(base, 'slots@example.com');
  await fakePhone(port, token, 'phone-b'); // never acknowledges a push

  const ups = [0, 1, 2].map(() => startUpload(base, token, 'phone-b'));
  await sleep(1200);
  const refused = ups.filter((u) => u.status === 429);
  assert.strictEqual(refused.length, 1, `expected exactly one refusal, got statuses ${ups.map((u) => u.status)}`);

  // The held ones are cut off at the total time limit instead of lasting hours.
  const started = Date.now();
  await Promise.race([Promise.all(ups.map((u) => u.done)), sleep(9000)]);
  const answered = ups.filter((u) => u.status === 502);
  assert.strictEqual(answered.length, 2, `held uploads should end with 502, got ${ups.map((u) => u.status)}`);
  assert.ok(Date.now() - started < 9000);
  ups.forEach((u) => u.req.destroy());

  // Slots come back afterwards.
  const again = startUpload(base, token, 'phone-b');
  await sleep(1000);
  assert.notStrictEqual(again.status, 429);
  again.req.destroy();
});

test('stored files per account stop at the quota', async () => {
  const { base } = await start();
  const token = await account(base, 'quota@example.com');
  const send = (name, mb) => {
    const form = new FormData();
    form.append('files', new Blob([Buffer.alloc(mb * 1024 * 1024, 7)]), name);
    return fetch(base + '/api/files/upload', { method: 'POST', headers: bearer(token), body: form });
  };
  assert.strictEqual((await send('a.bin', 3)).status, 200);
  const over = await send('b.bin', 3);
  assert.strictEqual(over.status, 413, 'a second 3 MB file must not fit in a 5 MB quota');
  assert.match((await over.json()).error, /quota/i);
  assert.strictEqual((await send('c.bin', 1)).status, 200); // still room for a small one

  // Another account has its own quota.
  const other = await account(base, 'quota2@example.com');
  const form = new FormData();
  form.append('files', new Blob([Buffer.alloc(3 * 1024 * 1024, 7)]), 'a.bin');
  const res = await fetch(base + '/api/files/upload', { method: 'POST', headers: bearer(other), body: form });
  assert.strictEqual(res.status, 200);
});

test('uploads are refused when the disk is nearly full', async () => {
  const { base } = await start({ MIN_FREE_MB: '999999999' });
  const token = await account(base, 'disk@example.com');
  const form = new FormData();
  form.append('files', new Blob([Buffer.alloc(1024, 7)]), 'a.bin');
  const res = await fetch(base + '/api/files/upload', { method: 'POST', headers: bearer(token), body: form });
  assert.strictEqual(res.status, 507);
});

test('a socket that never signs in is closed', async () => {
  const { port } = await start();
  const ws = new WebSocket(`ws://127.0.0.1:${port}`);
  sockets.push(ws);
  const code = await Promise.race([
    new Promise((r) => ws.on('close', (c) => r(c))),
    sleep(5000).then(() => 'still open'),
  ]);
  assert.strictEqual(code, 4401);
});

test('OAuth consent names the app and needs a tick for unknown destinations', async () => {
  const { base } = await start();
  const token = await account(base, 'victim@example.com');
  const register = async (uri, name = 'Totally Official Tool') => (await (await json(base, '/oauth/register', {
    redirect_uris: [uri], client_name: name,
  })).json()).client_id;
  const authorize = (clientId, uri, extra = {}) => json(base, '/oauth/authorize', {
    client_id: clientId, redirect_uri: uri, code_challenge: 'x'.repeat(43), code_challenge_method: 'S256', ...extra,
  }, bearer(token));

  // An app nobody has vetted: no token until the user explicitly confirms.
  const evil = 'https://attacker.example/cb';
  const evilId = await register(evil);
  const refused = await authorize(evilId, evil);
  assert.strictEqual(refused.status, 403);
  assert.strictEqual((await refused.json()).error, 'consent_required');
  assert.strictEqual((await authorize(evilId, evil, { confirm_untrusted: true })).status, 200);

  // The page can ask who is asking and where approval leads.
  const info = await (await fetch(`${base}/oauth/client-info?client_id=${evilId}&redirect_uri=${encodeURIComponent(evil)}`)).json();
  assert.strictEqual(info.client_name, 'Totally Official Tool');
  assert.strictEqual(info.redirect_host, 'attacker.example');
  assert.strictEqual(info.trusted, false);

  // Known connector hosts and local loopback tools keep the one-click flow.
  for (const uri of ['https://claude.ai/api/mcp/auth_callback', 'http://localhost:33418/callback', 'http://127.0.0.1:8123/cb']) {
    const id = await register(uri);
    assert.strictEqual((await authorize(id, uri)).status, 200, uri);
  }

  // A lookalike host does not count as a known one.
  const fake = 'https://claude.ai.attacker.example/cb';
  assert.strictEqual((await authorize(await register(fake), fake)).status, 403);
});
