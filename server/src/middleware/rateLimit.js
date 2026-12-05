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

module.exports = { loginLimit, registerLimit, oauthRegisterLimit };
