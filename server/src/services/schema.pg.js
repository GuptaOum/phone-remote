/**
 * PostgreSQL tables. Keep in step with schema.sqlite.js, then run
 * `npm run db:generate` to write the migrations for both.
 *
 * Property names equal the column names, so query results keep the shape the
 * rest of the server reads (user.password_hash, device.last_seen, …).
 * Constraint names match the ones Postgres gave the tables that predate
 * Drizzle.
 */
const { pgTable, text, bigint, integer, unique, foreignKey } = require('drizzle-orm/pg-core');

// Epoch milliseconds
const millis = (name) => bigint(name, { mode: 'number' });

const users = pgTable('users', {
  id: text('id').primaryKey(),
  email: text('email').notNull(),
  password_hash: text('password_hash').notNull(),
  created_at: millis('created_at').notNull(),
  // Signing out everywhere raises this; tokens carrying an older number die.
  token_version: integer('token_version').notNull().default(0),
}, (t) => [unique('users_email_key').on(t.email)]);

const devices = pgTable('devices', {
  id: text('id').primaryKey(),
  user_id: text('user_id').notNull(),
  name: text('name'),
  model: text('model'),
  last_seen: millis('last_seen'),
  revoked_at: millis('revoked_at'),
}, (t) => [
  foreignKey({ name: 'devices_user_id_fkey', columns: [t.user_id], foreignColumns: [users.id] }).onDelete('cascade'),
]);

const oauth_clients = pgTable('oauth_clients', {
  client_id: text('client_id').primaryKey(),
  redirect_uris: text('redirect_uris').notNull(), // JSON array
  client_name: text('client_name'),
  created_at: millis('created_at').notNull(),
});

module.exports = { users, devices, oauth_clients };
