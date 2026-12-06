// The server's side of end-to-end encryption: it relays sealed messages between
// one browser tab and the phone, and respects the phone's Private mode.
const test = require('node:test');
const assert = require('node:assert');
const { spawn } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const WebSocket = require('ws');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'phoneremote-e2e-'));
const port = 20000 + crypto.randomInt(30000);
const base = `http://127.0.0.1:${port}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const sockets = [];
let server;

test.before(async () => {
  server = spawn(process.execPath, ['src/index.js'], {
    cwd: path.join(__dirname, '..'),
    stdio: 'ignore',
    env: {
      ...process.env, PORT: String(port), DATABASE_URL: '', SQLITE_PATH: path.join(dir, 'test.db'),
      FILE_DIR: path.join(dir, 'files'), JWT_SECRET: crypto.randomBytes(24).toString('hex'), MIN_FREE_MB: '0',
    },
  });
  for (let i = 0; ; i++) {
    try { if ((await fetch(`${base}/health`)).ok) break; } catch (_) {}
    if (i > 150) throw new Error('server did not start');
    await sleep(200);
  }
});

test.after(async () => {
  sockets.forEach((s) => s.terminate());
  if (server.exitCode === null) {
    const gone = new Promise((r) => server.once('exit', r));
    server.kill();
    await gone;
  }
  fs.rmSync(dir, { recursive: true, force: true });
});

const post = (url, body, headers = {}) => fetch(base + url, {
  method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body),
});
async function account(email) {
  return (await (await post('/api/register', { email, password: crypto.randomBytes(9).toString('hex') })).json()).token;
}
async function tool(token, name, args = {}) {
  const res = await post('/mcp', { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } },
    { authorization: `Bearer ${token}`, accept: 'application/json, text/event-stream' });
  return res.text();
}

async function connect(token, register) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}`);
  sockets.push(ws);
  const got = [];
  ws.on('message', (raw, binary) => { if (!binary) got.push(JSON.parse(raw)); });
  await new Promise((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject); });
  const c = {
    got,
    send: (m) => ws.send(JSON.stringify(m)),
    of: (type) => got.filter((m) => m.type === type),
    async wait(type, n = 1) {
      for (let i = 0; i < 60; i++) {
        const found = c.of(type);
        if (found.length >= n) return found[n - 1];
        await sleep(50);
      }
      throw new Error(`no ${type}; got ${got.map((m) => m.type)}`);
    },
  };
  c.send({ type: 'auth', token });
  await c.wait('auth_ok');
  c.send({ type: 'register', ...register });
  await sleep(200);
  return c;
}
const phone = (token, deviceId, extra = {}) =>
  connect(token, { role: 'phone', agent: 'service', deviceId, caps: ['e2e1'], ...extra });
const tab = (token, deviceId) => connect(token, { role: 'browser', deviceId });

test('sealed messages reach the phone, and only the tab they are for', async () => {
  const token = await account('relay@example.com');
  const p = await phone(token, 'relay-phone');
  const a = await tab(token, 'relay-phone');
  const b = await tab(token, 'relay-phone');
  assert.strictEqual((await a.wait('phone_connected')).e2e, true);

  a.send({ type: 'e2e_hs', step: 'hello', sid: 's1', from: 'forged' });
  const hello = await p.wait('e2e_hs');
  assert.notStrictEqual(hello.from, 'forged', 'a tab must not choose its own address');

  a.send({ type: 'e2e', sid: 's1', n: 1, box: 'AAAA' });
  const sealed = await p.wait('e2e');
  assert.deepStrictEqual({ ...sealed, from: 0 }, { type: 'e2e', sid: 's1', n: 1, box: 'AAAA', from: 0 });
  assert.strictEqual(sealed.from, hello.from);

  p.send({ type: 'e2e', to: hello.from, sid: 's1', n: 1, box: 'BBBB' });
  assert.deepStrictEqual(await a.wait('e2e'), { type: 'e2e', sid: 's1', n: 1, box: 'BBBB' });
  await sleep(200);
  assert.strictEqual(b.of('e2e').length, 0, 'the other tab must not get it');
});

test('one account cannot reach another account’s tabs or phone', async () => {
  const mine = await account('mine@example.com');
  const theirs = await account('theirs@example.com');
  const p = await phone(mine, 'mine-phone');
  const a = await tab(mine, 'mine-phone');
  a.send({ type: 'e2e_hs', step: 'hello', sid: 's1' });
  const { from } = await p.wait('e2e_hs');

  const evilPhone = await phone(theirs, 'evil-phone');
  evilPhone.send({ type: 'e2e', to: from, sid: 's1', n: 1, box: 'XXXX' });
  const evilTab = await tab(theirs, 'mine-phone');
  evilTab.send({ type: 'e2e', sid: 's1', n: 1, box: 'XXXX' });
  await sleep(400);
  assert.strictEqual(a.of('e2e').length, 0);
  assert.strictEqual(p.of('e2e').length, 0);
});

test('a phone without encryption says so instead of leaving the tab waiting', async () => {
  const token = await account('old@example.com');
  await phone(token, 'old-phone', { caps: ['control_ack'] });
  const a = await tab(token, 'old-phone');
  a.send({ type: 'e2e_hs', step: 'pair_start', pid: 'p1' });
  const r = await a.wait('e2e_hs');
  assert.deepStrictEqual([r.step, r.reason, r.pid], ['error', 'unsupported', 'p1']);
});

test('Private mode: AI tools are told why, and the cached location is forgotten', async () => {
  const token = await account('private@example.com');
  const p = await phone(token, 'private-phone');
  const args = { deviceId: 'private-phone' };
  p.send({ type: 'location', lat: 12.5, lng: 77.25, accuracy: 5, timestamp: Date.now() });
  await sleep(200);
  assert.match(await tool(token, 'get_location', args), /12\.5/);

  const a = await tab(token, 'private-phone');
  p.send({ type: 'private_mode', on: true });
  assert.strictEqual((await a.wait('private_mode')).on, true);
  for (const name of ['get_location', 'get_device_status', 'take_screenshot', 'get_ui_tree']) {
    assert.match(await tool(token, name, args), /Private mode/, name);
  }
  assert.match(await tool(token, 'list_devices'), /privateMode/);
  const up = await fetch(`${base}/api/phone-files/upload?deviceId=private-phone&path=/storage/emulated/0/x.txt`, {
    method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/octet-stream' }, body: 'hello',
  });
  assert.ok(up.status >= 400, `upload answered ${up.status}`);
  assert.strictEqual(p.of('pf_upload_start').length, 0);

  // Off again: usable, but what was cached before is gone.
  p.send({ type: 'private_mode', on: false });
  await sleep(200);
  assert.doesNotMatch(await tool(token, 'get_location', args), /Private mode|12\.5/);

  // Only the phone may say so.
  a.send({ type: 'private_mode', on: true });
  await sleep(200);
  assert.doesNotMatch(await tool(token, 'get_location', args), /Private mode/);
});

test('a paired phone: AI tools still work, but its location is no longer here', async () => {
  const token = await account('paired@example.com');
  const p = await phone(token, 'paired-phone');
  const args = { deviceId: 'paired-phone' };
  p.send({ type: 'location', lat: 12.5, lng: 77.25, accuracy: 5, timestamp: Date.now() });
  await sleep(200);
  p.send({ type: 'private_mode', on: false, locationSealed: true });
  await sleep(200);
  assert.match(await tool(token, 'get_location', args), /paired with a browser/);
  assert.doesNotMatch(await tool(token, 'get_ui_tree', args), /Private mode/);

  // The last browser was removed: it is shared again.
  p.send({ type: 'private_mode', on: false, locationSealed: false });
  p.send({ type: 'location', lat: 13.5, lng: 77.25, accuracy: 5, timestamp: Date.now() });
  await sleep(200);
  assert.match(await tool(token, 'get_location', args), /13\.5/);
});

test('Private mode survives the phone reconnecting', async () => {
  const token = await account('again@example.com');
  await phone(token, 'again-phone', { privateMode: true });
  const a = await tab(token, 'again-phone');
  assert.strictEqual((await a.wait('phone_connected')).privateMode, true);
  assert.match(await tool(token, 'get_ui_tree', { deviceId: 'again-phone' }), /Private mode/);
});
