// Database layer against a throwaway SQLite file, or against Postgres when
// TEST_DATABASE_URL is set. DATABASE_URL is deliberately ignored.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'phoneremote-db-'));
process.env.DATABASE_URL = process.env.TEST_DATABASE_URL || '';
process.env.SQLITE_PATH = path.join(dir, 'test.db');
const db = require('../src/services/db');

const email = `Test-${Date.now()}@Example.com`;
const phone = `phone-${Date.now()}`;
let user;

test.before(() => db.init());
test.after(async () => {
  await db.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('the health ping reads the database and fails when the table is gone', async (t) => {
  await db.ping();
  if (process.env.TEST_DATABASE_URL) return t.diagnostic('failure case is checked on SQLite only');

  const Database = require('better-sqlite3');
  const other = new Database(process.env.SQLITE_PATH);
  try {
    other.exec('ALTER TABLE users RENAME TO users_gone');
    await assert.rejects(db.ping(), /no such table/i);
    other.exec('ALTER TABLE users_gone RENAME TO users');
  } finally {
    other.close();
  }
  await db.ping();
});

test('users are stored and found by lower-cased email', async () => {
  user = await db.createUser(email, 'hash-1');
  assert.strictEqual(user.email, email.toLowerCase());

  const found = await db.getUserByEmail(email.toUpperCase());
  assert.strictEqual(found.id, user.id);
  assert.strictEqual(found.password_hash, 'hash-1');
  assert.strictEqual(typeof found.created_at, 'number');

  assert.deepStrictEqual(Object.keys(await db.getUserById(user.id)), ['id', 'email', 'created_at', 'token_version']);
  assert.strictEqual(await db.getUserByEmail('nobody@example.com'), null);
  assert.strictEqual(await db.getUserById('missing'), null);
});

test('signing out everywhere raises the token version of that user only', async () => {
  const other = await db.createUser(`other-${Date.now()}@example.com`, 'hash-2');
  await db.bumpTokenVersion(user.id);
  await db.bumpTokenVersion(user.id);
  assert.strictEqual((await db.getUserById(user.id)).token_version, 2);
  assert.strictEqual((await db.getUserById(other.id)).token_version, 0);
});

test('a failed query does not put the password hash in the error', async () => {
  await assert.rejects(db.createUser(email, 'secret-hash'), (e) => {
    assert.match(e.message, /unique/i);
    assert.ok(!e.message.includes('secret-hash'), e.message);
    return true;
  });
});

test('devices are upserted, listed, revoked and restored', async () => {
  await db.upsertDevice({ id: phone, userId: user.id, name: 'First', model: 'M1' });
  await db.upsertDevice({ id: phone, userId: user.id, name: 'Renamed', model: 'M1' });

  let list = await db.listDevices(user.id);
  assert.strictEqual(list.length, 1);
  assert.deepStrictEqual(Object.keys(list[0]), ['id', 'name', 'model', 'last_seen']);
  assert.strictEqual(list[0].name, 'Renamed');
  // The MCP list_devices tool builds a Date from this, so it must be a number.
  assert.ok(!Number.isNaN(new Date(list[0].last_seen).getTime()));

  await db.revokeDeviceRow(phone, 'someone-else');
  assert.strictEqual((await db.getDevice(phone)).revoked_at, null);

  await db.revokeDeviceRow(phone, user.id);
  assert.strictEqual(typeof (await db.getDevice(phone)).revoked_at, 'number');
  assert.deepStrictEqual(await db.listDevices(user.id), []);

  await db.upsertDevice({ id: phone, userId: user.id });
  const row = await db.getDevice(phone);
  assert.strictEqual(row.revoked_at, null);
  assert.strictEqual(row.name, null);

  await db.touchDevice(phone);
  assert.ok((await db.getDevice(phone)).last_seen >= row.last_seen);

  await db.deleteDevice(phone, 'someone-else');
  assert.ok(await db.getDevice(phone));
  await db.deleteDevice(phone, user.id);
  assert.strictEqual(await db.getDevice(phone), null);
});

test('a device cannot point at a missing user', async () => {
  await assert.rejects(db.upsertDevice({ id: `${phone}-orphan`, userId: 'missing' }), /foreign key/i);
});

test('OAuth clients round-trip their redirect URIs', async () => {
  const client = { client_id: `c-${Date.now()}`, redirect_uris: ['https://a.example/cb'], client_name: 'Agent' };
  await db.saveOAuthClient(client);
  assert.deepStrictEqual(await db.getOAuthClient(client.client_id), client);
  assert.strictEqual(await db.getOAuthClient('missing'), null);
});
