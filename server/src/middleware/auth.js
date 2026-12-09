const jwt = require('jsonwebtoken');
const db = require('../services/db');

const JWT_SECRET = process.env.JWT_SECRET || 'dev-secret-change-me-in-production';
if (JWT_SECRET === 'dev-secret-change-me-in-production') {
  // Anyone could sign tokens with a key that is in the source code.
  if (process.env.NODE_ENV === 'production') throw new Error('JWT_SECRET must be set in production');
  console.warn('⚠️  JWT_SECRET not set — using insecure dev default. Set it in .env for production!');
}

const TOKEN_TTL = process.env.TOKEN_TTL || '30d';

/** `aud: 'mcp'` makes a token for AI tools only: see authenticate(). */
function signToken(user, expiresIn = TOKEN_TTL, { aud } = {}) {
  return jwt.sign({ uid: user.id, email: user.email, ver: user.token_version || 0, ...(aud ? { aud } : {}) },
    JWT_SECRET, { expiresIn });
}

/**
 * The token's payload, or null if it is forged or expired, its account is gone,
 * or the account has signed out everywhere since it was issued. Tokens from
 * before versions existed carry none and count as version 0.
 *
 * Tokens given to AI connectors (aud 'mcp') work only where `mcp` is set: the
 * /mcp endpoint. Not for files, devices, sign-out or the socket, so one cannot
 * pose as the phone or run the account.
 */
async function authenticate(token, { mcp = false } = {}) {
  if (!token || typeof token !== 'string') return null;
  let payload;
  try { payload = jwt.verify(token, JWT_SECRET); }
  catch { return null; }
  if (payload.aud === 'mcp' && !mcp) return null;
  const user = await db.getUserById(payload.uid);
  return user && (payload.ver || 0) === user.token_version ? payload : null;
}

const bearer = (req) => req.headers.authorization?.replace(/^Bearer /, '');

const guard = (readToken) => async (req, res, next) => {
  try {
    const payload = await authenticate(readToken(req));
    if (!payload) return res.status(401).json({ error: 'Unauthorized' });
    req.userId = payload.uid;
    req.userEmail = payload.email;
    next();
  } catch (e) {
    next(e);
  }
};

/**
 * Express middleware. Accepts the JWT as:
 *   Authorization: Bearer <token>   (fetch/Dio)
 *   ?token=<token>                  (browser <a download> links can't set headers)
 */
const requireAuth = guard((req) => bearer(req) || req.query.token);

/** Like requireAuth, for routes where a token in the URL is never accepted. */
const requireHeaderAuth = guard(bearer);

module.exports = { signToken, authenticate, requireAuth, requireHeaderAuth };
