/**
 * Database layer (Drizzle ORM) — one async API, two backends:
 *
 *   DATABASE_URL set     → PostgreSQL
 *   DATABASE_URL missing → SQLite file server/data/phoneremote.db
 *
 * Tables are declared in schema.pg.js / schema.sqlite.js; the SQL migrations
 * generated from them live in server/drizzle/ and are applied by init().
 *
 *   users         → id (uuid), email, password_hash, created_at, token_version
 *   devices       → id (uuid from phone), user_id, name, model, last_seen, revoked_at
 *   oauth_clients → MCP clients from dynamic registration (RFC 7591)
 */
const path = require('path');
const fs = require('fs');
const { and, desc, eq, isNull, sql } = require('drizzle-orm');
const crypto = require('crypto');

const MIGRATIONS = path.join(__dirname, '../../drizzle');

let orm;    // Drizzle instance for the active backend
let tables; // { users, devices, oauth_clients } for the same backend
let close;

async function init() {
  const pgUrl = process.env.DATABASE_URL || '';
  if (pgUrl) {
    const { Pool } = require('pg');
    const { drizzle } = require('drizzle-orm/node-postgres');
    const { migrate } = require('drizzle-orm/node-postgres/migrator');
    const pool = new Pool({
      connectionString: pgUrl,
      ssl: process.env.PG_SSL === 'false' ? false : { rejectUnauthorized: false },
    });
    orm = drizzle(pool);
    tables = require('./schema.pg');
    close = () => pool.end();
    await migrate(orm, { migrationsFolder: path.join(MIGRATIONS, 'pg') });
    console.log('🗄️  Database: PostgreSQL');
  } else {
    const Database = require('better-sqlite3');
    const { drizzle } = require('drizzle-orm/better-sqlite3');
    const { migrate } = require('drizzle-orm/better-sqlite3/migrator');
    const file = process.env.SQLITE_PATH || path.join(__dirname, '../../data/phoneremote.db');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const sqlite = new Database(file);
    sqlite.pragma('journal_mode = WAL');
    // Databases from before device revocation lack this column, and SQLite has
    // no ADD COLUMN IF NOT EXISTS for the migration to use.
    const columns = sqlite.pragma('table_info(devices)').map((c) => c.name);
    if (columns.length && !columns.includes('revoked_at')) {
      sqlite.exec('ALTER TABLE devices ADD COLUMN revoked_at INTEGER');
    }
    orm = drizzle(sqlite);
    tables = require('./schema.sqlite');
    close = () => sqlite.close();
    migrate(orm, { migrationsFolder: path.join(MIGRATIONS, 'sqlite') });
    console.log('🗄️  Database: SQLite (set DATABASE_URL for PostgreSQL)');
  }
}

/**
 * Await a query, rethrowing the driver's own error. Drizzle's wrapper puts the
 * bound parameters in the message, and ours include emails and password hashes
 * that must not reach the logs.
 */
async function run(query) {
  try {
    return await query;
  } catch (e) {
    throw e.cause || e;
  }
}

/**
 * Health check: read one row from a real table. `SELECT 1` would succeed even
 * with the tables missing. Gives up after `ms`, so an unreachable Postgres
 * counts as a failure instead of leaving the request hanging.
 */
async function ping(ms = 2000) {
  const { users } = tables;
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`database did not answer in ${ms} ms`)), ms);
  });
  try {
    await Promise.race([run(orm.select({ id: users.id }).from(users).limit(1)), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

// ── Users ────────────────────────────────────────────────────────────────────

async function createUser(email, passwordHash) {
  const user = { id: crypto.randomUUID(), email: email.toLowerCase() };
  await run(orm.insert(tables.users).values({ ...user, password_hash: passwordHash, created_at: Date.now() }));
  return user;
}

async function getUserByEmail(email) {
  const { users } = tables;
  const rows = await run(orm.select().from(users).where(eq(users.email, email.toLowerCase())));
  return rows[0] || null;
}

async function getUserById(id) {
  const { users } = tables;
  const rows = await run(
    orm.select({ id: users.id, email: users.email, created_at: users.created_at, token_version: users.token_version })
      .from(users).where(eq(users.id, id))
  );
  return rows[0] || null;
}

/** Invalidate every token issued to this account so far. */
async function bumpTokenVersion(id) {
  const { users } = tables;
  await run(orm.update(users).set({ token_version: sql`${users.token_version} + 1` }).where(eq(users.id, id)));
}

// ── Devices ──────────────────────────────────────────────────────────────────

async function upsertDevice({ id, userId, name, model }) {
  const { devices } = tables;
  const values = { user_id: userId, name: name ?? null, model: model ?? null, last_seen: Date.now() };
  // Re-registration also clears any revocation — the register path only allows
  // this when the phone holds a token issued after the revocation.
  await run(
    orm.insert(devices).values({ id, ...values })
      .onConflictDoUpdate({ target: devices.id, set: { ...values, revoked_at: null } })
  );
}

async function getDevice(id) {
  const { devices } = tables;
  const rows = await run(orm.select().from(devices).where(eq(devices.id, id)));
  return rows[0] || null;
}

/** Mark a device as revoked — kept in the DB so reconnects with old tokens can be rejected. */
async function revokeDeviceRow(id, userId) {
  const { devices } = tables;
  await run(orm.update(devices).set({ revoked_at: Date.now() }).where(and(eq(devices.id, id), eq(devices.user_id, userId))));
}

async function touchDevice(id) {
  const { devices } = tables;
  await run(orm.update(devices).set({ last_seen: Date.now() }).where(eq(devices.id, id)));
}

async function listDevices(userId) {
  const { devices } = tables;
  return run(
    orm.select({ id: devices.id, name: devices.name, model: devices.model, last_seen: devices.last_seen })
      .from(devices)
      .where(and(eq(devices.user_id, userId), isNull(devices.revoked_at)))
      .orderBy(desc(devices.last_seen))
  );
}

async function deleteDevice(id, userId) {
  const { devices } = tables;
  await run(orm.delete(devices).where(and(eq(devices.id, id), eq(devices.user_id, userId))));
}

// ── OAuth clients (MCP dynamic registration) ────────────────────────────────
// Persisted so an agent's client_id (Claude, Cursor, Antigravity, …) keeps
// working across server restarts and deploys.

async function saveOAuthClient({ client_id, redirect_uris, client_name }) {
  await run(orm.insert(tables.oauth_clients).values({
    client_id, redirect_uris: JSON.stringify(redirect_uris), client_name, created_at: Date.now(),
  }));
}

async function getOAuthClient(clientId) {
  const { oauth_clients } = tables;
  const rows = await run(orm.select().from(oauth_clients).where(eq(oauth_clients.client_id, clientId)));
  if (!rows[0]) return null;
  return { client_id: rows[0].client_id, redirect_uris: JSON.parse(rows[0].redirect_uris), client_name: rows[0].client_name };
}

module.exports = {
  init, ping, createUser, getUserByEmail, getUserById, bumpTokenVersion, upsertDevice, getDevice, revokeDeviceRow, touchDevice, listDevices, deleteDevice,
  saveOAuthClient, getOAuthClient,
  close: async () => close && close(),
};
