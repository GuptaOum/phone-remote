/**
 * What the AI tools (routes/mcp.js) are connected to.
 *
 * On the server these are the database, the phone sockets and the sign-in
 * checks. The encrypted helper (agent/) runs the same tools on the user's own
 * computer and puts its own in their place. Loaded on first use, so the helper
 * never opens a database.
 */
const real = {
  db: () => require('./db'),
  signaling: () => require('./signaling'),
  auth: () => require('../middleware/auth'),
};
const given = {};

const lazy = (name) => new Proxy({}, { get: (_, key) => (given[name] || real[name]())[key] });

module.exports = {
  db: lazy('db'),
  signaling: lazy('signaling'),
  auth: lazy('auth'),
  use: (parts) => Object.assign(given, parts),
};
