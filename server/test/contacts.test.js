// find_contact: the question reaches the phone and the answer comes back as
// plain rows; a phone without the Contacts grant gets a how-to-fix message.
const test = require('node:test');
const assert = require('node:assert');
const { spawn } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const WebSocket = require('ws');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'phoneremote-contacts-'));
const port = 20000 + crypto.randomInt(30000);
const base = `http://127.0.0.1:${port}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let server, phone, token, granted = true;
const asked = [];

test.before(async () => {
  server = spawn(process.execPath, ['src/index.js'], {
    cwd: path.join(__dirname, '..'), stdio: 'ignore',
    env: { ...process.env, PORT: String(port), DATABASE_URL: '', SQLITE_PATH: path.join(dir, 't.db'), FILE_DIR: path.join(dir, 'f'), JWT_SECRET: crypto.randomBytes(24).toString('hex') },
  });
  for (let i = 0; ; i++) {
    try { if ((await fetch(`${base}/health`)).ok) break; } catch (_) {}
    if (i > 100) throw new Error('server did not start');
    await sleep(200);
  }
  const res = await fetch(`${base}/api/register`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email: 'c@example.com', password: crypto.randomBytes(9).toString('hex') }) });
  ({ token } = await res.json());
  phone = new WebSocket(`ws://127.0.0.1:${port}`);
  await new Promise((r) => phone.once('open', r));
  phone.on('message', (raw) => {
    const m = JSON.parse(raw);
    if (m.type !== 'contacts') return;
    asked.push(m);
    const reply = granted
      ? { contacts: [{ name: 'Utkarsh', numbers: ['+91 98765 43210', '098765 43210'] }], total: 1 }
      : { error: 'contacts_permission_not_granted' };
    phone.send(JSON.stringify({ type: 'contacts_result', id: m.id, ...reply }));
  });
  phone.send(JSON.stringify({ type: 'auth', token }));
  await sleep(200);
  phone.send(JSON.stringify({ type: 'register', role: 'phone', deviceId: 'c-phone', caps: ['contacts'] }));
  await sleep(500);
});

test.after(async () => {
  phone?.terminate();
  if (server.exitCode === null) { const gone = new Promise((r) => server.once('exit', r)); server.kill(); await gone; }
  fs.rmSync(dir, { recursive: true, force: true });
});

const call = async (args) => (await (await fetch(`${base}/mcp`, {
  method: 'POST',
  headers: { 'content-type': 'application/json', authorization: `Bearer ${token}`, accept: 'application/json, text/event-stream' },
  body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'find_contact', arguments: { deviceId: 'c-phone', ...args } } }),
})).text());

test('find_contact returns names and numbers', async () => {
  const text = await call({ query: 'utk' });
  assert.match(text, /Utkarsh \| \+91 98765 43210/);
  assert.strictEqual(asked.at(-1).query, 'utk');
});

test('a missing Contacts permission says how to grant it', async () => {
  granted = false;
  assert.match(await call({ query: 'utk' }), /Permissions → Contacts/);
});
