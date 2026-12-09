const { rateLimit } = require('express-rate-limit');

/**
 * Per-address limits on the routes anyone can call. Counts are kept in memory,
 * so a restart or deploy clears them. req.ip is the real client: nginx adds it
 * to X-Forwarded-For and the app trusts that one hop.
 */
const limit = (windowMs, max, body, extra = {}) => rateLimit({
  windowMs,
  limit: max,
  standardHeaders: 'draft-8',
  legacyHeaders: false,
  message: body,
  ...extra,
});

const MINUTE = 60_000;

// Only failed sign-ins count, so using the app normally never uses these up.
const loginLimit = limit(15 * MINUTE, 10,
  { error: 'Too many failed attempts. Try again in 15 minutes.' },
  { skipSuccessfulRequests: true });

const registerLimit = limit(60 * MINUTE, 10,
  { error: 'Too many sign-ups from this network. Try again in an hour.' });

// Generous: hosted agents such as claude.ai register all their users from a
// few shared addresses.
const oauthRegisterLimit = limit(60 * MINUTE, 60,
  { error: 'too_many_requests', error_description: 'Too many client registrations. Try again later.' });

/**
 * Failed sign-ins per ACCOUNT (the per-address limit alone lets someone with
 * many addresses guess one password forever). After MAX_FAILS wrong tries the
 * account refuses all sign-ins for LOCK_MS, even a right password, so a guess
 * cannot be told apart. Kept in memory; a restart clears it.
 */
const MAX_FAILS = 8;
const LOCK_MS = 15 * MINUTE;
const failed = new Map(); // email -> { n, since }
const key = (email) => String(email || '').trim().toLowerCase();

function accountLocked(email) {
  const f = failed.get(key(email));
  if (!f) return false;
  if (Date.now() - f.since > LOCK_MS) { failed.delete(key(email)); return false; }
  return f.n >= MAX_FAILS;
}
function accountFailed(email) {
  const k = key(email);
  const f = failed.get(k);
  if (!f || Date.now() - f.since > LOCK_MS) {
    if (failed.size > 10000) failed.clear(); // bounded memory
    failed.set(k, { n: 1, since: Date.now() });
  } else f.n++;
}
const accountOk = (email) => failed.delete(key(email));
const resetAccountLimits = () => failed.clear();

module.exports = {
  loginLimit, registerLimit, oauthRegisterLimit, accountLocked, accountFailed, accountOk, resetAccountLimits,
};
