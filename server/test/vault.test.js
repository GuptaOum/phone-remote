// Encrypted storage, the server's side: it keeps each account's vault, and
// refuses plain files from an account that encrypts.
const test = require('node:test');
const assert = require('node:assert');
const { spawn } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'phoneremote-vault-'));
const port = 20000 + crypto.randomInt(30000);
const base = `http://127.0.0.1:${port}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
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
  if (server.exitCode === null) {
    const gone = new Promise((r) => server.once('exit', r));
    server.kill();
    await gone;
  }
  fs.rmSync(dir, { recursive: true, force: true });
});

const call = (token, method, url, body) => fetch(base + url, {
  method, headers: { 'content-type': 'application/json', ...(token && { authorization: `Bearer ${token}` }) }, body: body && JSON.stringify(body),
});
async function account(email) {
  return (await (await call(null, 'POST', '/api/register', { email, password: crypto.randomBytes(9).toString('hex') })).json()).token;
}
const hex = () => crypto.randomBytes(16).toString('hex');
const b64 = (n) => crypto.randomBytes(n).toString('base64');
const vault = (over = {}) => ({
  v: 1, id: hex(), rev: hex(), salt: b64(16), iterations: 600000, key: b64(60), recoverySalt: b64(16), recoveryKey: b64(60), ...over,
});
const get = async (token) => (await (await call(token, 'GET', '/api/files/vault')).json()).vault;
const put = async (token, v, replaces) => (await call(token, 'PUT', '/api/files/vault', { vault: v, replaces })).status;
async function upload(token, name) {
  const form = new FormData();
  form.append('files', new Blob(['data']), name);
  return (await fetch(`${base}/api/files/upload?path=`, { method: 'POST', headers: { authorization: `Bearer ${token}` }, body: form })).status;
}
const list = async (token) => (await (await call(token, 'GET', '/api/files?path=')).json()).entries.map((e) => e.name);

test('a vault can be made once, and then only changed by whoever knows its version', async () => {
  const a = await account('a@example.com');
  const b = await account('b@example.com');
  assert.strictEqual(await get(a), null);
  const first = vault();
  assert.strictEqual(await put(a, first), 200);
  assert.deepStrictEqual(await get(a), first);
  assert.strictEqual(await get(b), null, 'accounts are separate');

  assert.strictEqual(await put(a, vault()), 409, 'a second vault would orphan every file');
  assert.strictEqual(await put(a, vault({ id: first.id }), hex()), 409, 'wrong version');
  assert.strictEqual(await put(a, vault(), first.rev), 409, 'another key');
  assert.deepStrictEqual(await get(a), first);

  const second = vault({ id: first.id });
  assert.strictEqual(await put(a, second, first.rev), 200);
  assert.deepStrictEqual(await get(a), second);
  const kept = fs.readdirSync(path.join(dir, 'files', '.vaults'));
  assert.strictEqual(kept.length, 1, `the old password must not stay around: ${kept}`);
  assert.strictEqual((await call(null, 'GET', '/api/files/vault')).status, 401);
});

test('two browsers setting it up at once: one wins', async () => {
  const t = await account('race@example.com');
  const got = await Promise.all([1, 2, 3, 4].map(() => put(t, vault())));
  assert.strictEqual(got.filter((s) => s === 200).length, 1, `${got}`);
});

test('junk is refused', async () => {
  const t = await account('junk@example.com');
  for (const bad of [null, {}, vault({ id: '../../x' }), vault({ key: '<script>' }), vault({ iterations: '9' }), vault({ salt: 'A'.repeat(5000) })]) {
    assert.strictEqual(await put(t, bad), 400);
  }
  assert.strictEqual(await get(t), null);
});

test('an account that encrypts cannot store a plain file by mistake', async () => {
  const t = await account('files@example.com');
  assert.strictEqual(await upload(t, 'before.txt'), 200);
  await put(t, vault());
  assert.strictEqual(await upload(t, 'plain.txt'), 409);
  assert.strictEqual(await upload(t, 'e1~abc/../x.txt'), 409);
  assert.strictEqual(await upload(t, 'e1~AbC-_123'), 200);
  assert.deepStrictEqual((await list(t)).sort(), ['before.txt', 'e1~AbC-_123']);
});
