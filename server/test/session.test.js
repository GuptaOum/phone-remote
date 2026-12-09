// Sign-in limits and "sign out everywhere", against the real server.
const test = require('node:test');
const assert = require('node:assert');
const { spawn } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const jwt = require('jsonwebtoken');
const WebSocket = require('ws');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'phoneremote-session-'));
const port = 50000 + crypto.randomInt(10000);
const base = `http://127.0.0.1:${port}`;
const secret = crypto.randomBytes(24).toString('hex');
const password = crypto.randomBytes(9).toString('hex');
let server;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const post = (url, body, headers = {}) => fetch(base + url, {
  method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body),
});
const bearer = (token) => ({ authorization: `Bearer ${token}` });
const from = (ip) => ({ 'x-forwarded-for': ip }); // what nginx adds
const account = async (email) => (await (await post('/api/register', { email, password })).json()).token;

// A socket that sends "auth" and "register" back to back, as one burst.
function connect(token, register) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}`);
  const seen = [];
  const closed = new Promise((r) => ws.on('close', (code) => r(code)));
  ws.on('message', (raw) => seen.push(JSON.parse(raw)));
  ws.on('open', () => {
    ws.send(JSON.stringify({ type: 'auth', token }));
    if (register) ws.send(JSON.stringify({ type: 'register', ...register }));
  });
  return { ws, seen, closed, types: () => seen.map((m) => m.type) };
}

test.before(async () => {
  server = spawn(process.execPath, ['src/index.js'], {
    cwd: path.join(__dirname, '..'),
    stdio: 'ignore',
    env: {
      ...process.env, PORT: String(port), DATABASE_URL: '', SQLITE_PATH: path.join(dir, 'test.db'),
      FILE_DIR: path.join(dir, 'files'), JWT_SECRET: secret,
    },
  });
  for (let i = 0; ; i++) {
    try { if ((await fetch(`${base}/health`)).ok) break; } catch (_) {}
    if (i > 100) throw new Error('server did not start');
    await sleep(200);
  }
});

test.after(async () => {
  if (server.exitCode === null) {
    const gone = new Promise((r) => server.once('exit', r));
    server.kill();
    await gone;
  }
  fs.rmSync(dir, { recursive: true, force: true });
});

test('signing out everywhere ends every token of that account only', async () => {
  const mine = await account('me@example.com');
  const other = await account('other@example.com');
  const uid = jwt.decode(mine).uid;
  // A token from before versions existed keeps working until a sign-out.
  const legacy = jwt.sign({ uid, email: 'me@example.com' }, secret, { expiresIn: '1h' });
  const me = (token) => fetch(`${base}/api/me`, { headers: bearer(token) }).then((r) => r.status);
  assert.strictEqual(await me(legacy), 200);

  const redirect_uri = 'https://claude.ai/api/mcp/auth_callback';
  const { client_id } = await (await post('/oauth/register', { redirect_uris: [redirect_uri] })).json();
  const verifier = crypto.randomBytes(32).toString('base64url');
  const code_challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
  const approved = await (await post('/oauth/authorize', { client_id, redirect_uri, code_challenge }, bearer(mine))).json();
  const code = new URL(approved.redirect).searchParams.get('code');

  const phone = connect(mine, { role: 'phone', deviceId: 'session-phone' });
  const browser = connect(mine, { role: 'browser' });
  const bystander = connect(other, { role: 'browser' });
  await sleep(700);
  assert.ok(phone.types().includes('auth_ok'));
  const devices = await (await fetch(`${base}/api/devices`, { headers: bearer(mine) })).json();
  assert.strictEqual(devices.devices[0]?.online, true, 'register sent with auth was not lost');

  assert.strictEqual((await post('/api/logout-all', {})).status, 401);
  assert.strictEqual((await fetch(`${base}/api/logout-all?token=${mine}`, { method: 'POST' })).status, 401);
  assert.strictEqual((await post('/api/logout-all', {}, bearer(mine))).status, 200);

  assert.strictEqual(await phone.closed, 4001);
  assert.strictEqual(await browser.closed, 4001);
  assert.ok(phone.types().includes('auth_error'));
  assert.strictEqual(bystander.ws.readyState, WebSocket.OPEN);
  bystander.ws.terminate();

  for (const token of [mine, legacy]) {
    assert.strictEqual(await me(token), 401);
    assert.strictEqual((await fetch(`${base}/api/files?token=${token}`)).status, 401);
    assert.strictEqual((await post('/mcp', { jsonrpc: '2.0', id: 1, method: 'tools/list' }, bearer(token))).status, 401);
    assert.strictEqual((await post('/oauth/authorize', { client_id, redirect_uri, code_challenge }, bearer(token))).status, 401);
  }
  assert.strictEqual(await connect(mine).closed, 4001);
  assert.strictEqual(await me(other), 200);

  const exchange = await post('/oauth/token', { grant_type: 'authorization_code', client_id, redirect_uri, code, code_verifier: verifier });
  assert.strictEqual(exchange.status, 400, 'a code issued before the sign-out is dead');

  const again = await (await post('/api/login', { email: 'me@example.com', password })).json();
  assert.strictEqual(await me(again.token), 200);
});

test('an AI connector token works only on /mcp', async () => {
  const mine = await account('ai-only@example.com');
  const redirect_uri = 'https://claude.ai/api/mcp/auth_callback';
  const { client_id } = await (await post('/oauth/register', { redirect_uris: [redirect_uri] })).json();
  const verifier = crypto.randomBytes(32).toString('base64url');
  const code_challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
  const approved = await (await post('/oauth/authorize', { client_id, redirect_uri, code_challenge }, bearer(mine))).json();
  const code = new URL(approved.redirect).searchParams.get('code');
  const { access_token } = await (await post('/oauth/token',
    { grant_type: 'authorization_code', client_id, redirect_uri, code, code_verifier: verifier })).json();

  const tools = await post('/mcp', { jsonrpc: '2.0', id: 1, method: 'tools/list' },
    { ...bearer(access_token), accept: 'application/json, text/event-stream' });
  assert.notStrictEqual(tools.status, 401, 'works for the AI tools');
  assert.strictEqual((await fetch(`${base}/api/me`, { headers: bearer(access_token) })).status, 401);
  assert.strictEqual((await fetch(`${base}/api/devices`, { headers: bearer(access_token) })).status, 401);
  assert.strictEqual((await fetch(`${base}/api/files?token=${access_token}`)).status, 401);
  assert.strictEqual((await post('/api/logout-all', {}, bearer(access_token))).status, 401);
  assert.strictEqual((await post('/oauth/authorize', { client_id, redirect_uri, code_challenge }, bearer(access_token))).status, 401);
  assert.strictEqual(await connect(access_token, { role: 'phone', deviceId: 'ai-phone' }).closed, 4001, 'cannot pose as the phone');
});

test('a socket cannot switch to another account and dodge "sign out everywhere"', async () => {
  const a = await account('victim@example.com');
  const b = await account('attacker@example.com');
  const sock = connect(a, { role: 'browser' });
  await sleep(500);
  assert.ok(sock.types().includes('auth_ok'));
  sock.ws.send(JSON.stringify({ type: 'auth', token: b }));
  assert.strictEqual(await sock.closed, 4001);
  // Signing in again as the same account is harmless and still allowed.
  const same = connect(a, { role: 'browser' });
  await sleep(500);
  same.ws.send(JSON.stringify({ type: 'auth', token: a }));
  await sleep(500);
  assert.strictEqual(same.ws.readyState, WebSocket.OPEN);
  same.ws.terminate();
});

test('a device live under one account cannot be taken over by another', async () => {
  const owner = await account('device-owner@example.com');
  const other = await account('device-taker@example.com');
  const real = connect(owner, { role: 'phone', deviceId: 'shared-device-id', agent: 'service' });
  await sleep(600);
  assert.ok(real.types().includes('auth_ok'));

  const taker = connect(other, { role: 'phone', deviceId: 'shared-device-id', agent: 'service' });
  assert.strictEqual(await taker.closed, 4009, 'refused while the real phone is connected');
  const list = (token) => fetch(`${base}/api/devices`, { headers: bearer(token) }).then((r) => r.json());
  assert.strictEqual((await list(other)).devices.length, 0, 'it did not move to the other account');
  assert.strictEqual((await list(owner)).devices[0]?.online, true);

  // Once the real phone is gone, signing in as someone else on that phone works.
  real.ws.terminate();
  await sleep(500);
  const next = connect(other, { role: 'phone', deviceId: 'shared-device-id', agent: 'service' });
  await sleep(700);
  assert.strictEqual(next.ws.readyState, WebSocket.OPEN);
  next.ws.terminate();
});

test('failed sign-ins are limited per address, successful ones are not', async () => {
  const email = 'limit@example.com';
  await account(email);
  const login = (pass, ip) => post('/api/login', { email, password: pass }, from(ip));

  for (let i = 0; i < 12; i++) assert.strictEqual((await login(password, '203.0.113.5')).status, 200);
  // Different accounts each time, so only the per-address count rises.
  for (let i = 0; i < 10; i++) {
    const wrong = await post('/api/login', { email: `nobody${i}@example.com`, password: 'wrong-password' }, from('203.0.113.5'));
    assert.strictEqual(wrong.status, 401);
  }
  const blocked = await login(password, '203.0.113.5');
  assert.strictEqual(blocked.status, 429);
  assert.match((await blocked.json()).error, /Too many/);
  assert.strictEqual((await login(password, '203.0.113.6')).status, 200);
  // A forged header cannot move an attacker to a fresh count: only the entry
  // nginx appends (the last one) is believed.
  assert.strictEqual((await login(password, '198.51.100.1, 203.0.113.5')).status, 429);
});

test('one account locks after repeated failures, whatever the address', async () => {
  const email = 'lockme@example.com';
  await account(email);
  const login = (pass, ip) => post('/api/login', { email, password: pass }, from(ip));
  // Eight wrong tries from eight different addresses.
  for (let i = 0; i < 8; i++) assert.strictEqual((await login('wrong-password', `198.51.100.${10 + i}`)).status, 401);
  // Now even the right password is refused, from a fresh address.
  const locked = await login(password, '198.51.100.99');
  assert.strictEqual(locked.status, 429);
  assert.match((await locked.json()).error, /this account/);
  // Other accounts are untouched.
  assert.strictEqual((await post('/api/login', { email: 'me@example.com', password }, from('198.51.100.98'))).status, 200);
});

test('sign-ups and client registrations are limited per address', async () => {
  const signUp = (i, ip) => post('/api/register', { email: `many-${i}@example.com`, password }, from(ip));
  for (let i = 0; i < 10; i++) assert.strictEqual((await signUp(i, '203.0.113.7')).status, 200);
  assert.strictEqual((await signUp(10, '203.0.113.7')).status, 429);
  assert.strictEqual((await signUp(11, '203.0.113.8')).status, 200);

  const client = () => post('/oauth/register', { redirect_uris: ['https://client.example/cb'] }, from('203.0.113.9'));
  for (let i = 0; i < 60; i++) assert.strictEqual((await client()).status, 201);
  assert.strictEqual((await client()).status, 429);
});
