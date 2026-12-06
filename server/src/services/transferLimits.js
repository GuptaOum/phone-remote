/**
 * Limits on files held in the server's memory.
 *
 * A file moving between the dashboard or an AI agent and the phone is held in
 * RAM (up to 100 MB each). The per-file cap alone lets one account hold any
 * number at once, so these limits also cap how many run together and how many
 * finished-but-unfetched downloads are kept, per account and for the whole
 * server. They are shared by every account on the server, so the numbers are
 * small on purpose.
 */

const MB = 1024 * 1024;

// Transfers running at once (an upload body being held, a pull from the phone,
// a send_url fetch).
const MAX_ACTIVE_PER_USER = 2;
const MAX_ACTIVE_TOTAL = 5;

// get_file results waiting to be fetched through their one-time link.
const MAX_STORED_PER_USER = 2;
const MAX_STORED_BYTES_PER_USER = 200 * MB;
const MAX_STORED_BYTES_TOTAL = 300 * MB;

// Nothing may hold a transfer slot longer than this (the transfers themselves
// check it; see uploadToPhone, downloadFromPhone and downloadUrl).
const TOTAL_TIMEOUT_MS = Number(process.env.TRANSFER_TOTAL_TIMEOUT_MS) || 10 * 60 * 1000;

const active = new Map(); // userId -> running transfers
let activeTotal = 0;
let draining = false;

/** Server is shutting down: no new transfers start, running ones may finish. */
function startDraining() { draining = true; }

/** Resolves when no transfer is running, or after maxMs, whichever is first. */
function waitForIdle(maxMs) {
  const deadline = Date.now() + maxMs;
  return new Promise((resolve) => {
    const check = () => {
      if (activeTotal === 0 || Date.now() >= deadline) return resolve(activeTotal === 0);
      setTimeout(check, 100);
    };
    check();
  });
}

/** Take a transfer slot; returns a release function, or null when none is free. */
function acquireSlot(userId) {
  if (draining) return null;
  const mine = active.get(userId) || 0;
  if (mine >= MAX_ACTIVE_PER_USER || activeTotal >= MAX_ACTIVE_TOTAL) return null;
  active.set(userId, mine + 1);
  activeTotal++;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    activeTotal--;
    const left = (active.get(userId) || 1) - 1;
    if (left <= 0) active.delete(userId); else active.set(userId, left);
  };
}

/**
 * Store a finished download in `map` (token -> { userId, buffer, expiresAt }).
 * When this account is over its share, its oldest unfetched file is dropped to
 * make room. Returns false when the server as a whole is full.
 */
function storeDownload(map, token, entry) {
  const bytes = entry.buffer.length;
  if (bytes > MAX_STORED_BYTES_PER_USER) return false;
  const mine = () => [...map].filter(([, d]) => d.userId === entry.userId); // oldest first (insertion order)
  let own = mine();
  while (own.length && (own.length >= MAX_STORED_PER_USER
    || own.reduce((n, [, d]) => n + d.buffer.length, 0) + bytes > MAX_STORED_BYTES_PER_USER)) {
    map.delete(own[0][0]);
    own = mine();
  }
  let total = 0;
  for (const d of map.values()) total += d.buffer.length;
  if (total + bytes > MAX_STORED_BYTES_TOTAL) return false;
  map.set(token, entry);
  return true;
}

/** Remove expired entries, so a buffer is freed even when nobody asks for it. */
function sweepExpired(map) {
  const now = Date.now();
  for (const [token, d] of map) if (d.expiresAt < now) map.delete(token);
}

module.exports = { acquireSlot, storeDownload, sweepExpired, startDraining, waitForIdle, TOTAL_TIMEOUT_MS };
