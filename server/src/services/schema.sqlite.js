/**
 * SQLite tables (used when DATABASE_URL is empty). Keep in step with
 * schema.pg.js, then run `npm run db:generate`.
 */
const { sqliteTable, text, integer, unique } = require('drizzle-orm/sqlite-core');

// Epoch milliseconds
const millis = (name) => integer(name, { mode: 'number' });

const users = sqliteTable('users', {
  id: text('id').primaryKey(),
  email: text('email').notNull(),
  password_hash: text('password_hash').notNull(),
  created_at: millis('created_at').notNull(),
  // Signing out everywhere raises this; tokens carrying an older number die.
  token_version: integer('token_version').notNull().default(0),
}, (t) => [unique('users_email_unique').on(t.email)]);

const devices = sqliteTable('devices', {
  id: text('id').primaryKey(),
  user_id: text('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  name: text('name'),
  model: text('model'),
  last_seen: millis('last_seen'),
  revoked_at: millis('revoked_at'),
});

const oauth_clients = sqliteTable('oauth_clients', {
  client_id: text('client_id').primaryKey(),
  redirect_uris: text('redirect_uris').notNull(), // JSON array
  client_name: text('client_name'),
  created_at: millis('created_at').notNull(),
});

module.exports = { users, devices, oauth_clients };
