const express = require('express');
const multer = require('multer');
const path = require('path');
const fs = require('fs');
const mime = require('mime-types');
const { ZipArchive } = require('archiver');
const { ApiError } = require('../middleware/errorHandler');
const { requireAuth } = require('../middleware/auth');

const ROOT_DIR = process.env.FILE_DIR || path.join(require('os').homedir(), 'PhoneRemote');
if (!fs.existsSync(ROOT_DIR)) fs.mkdirSync(ROOT_DIR, { recursive: true });

// Every account gets its own isolated directory: ROOT_DIR/<userId>/
function userDir(userId) {
  const dir = path.join(ROOT_DIR, userId);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function safe(userId, rel) {
  const base = userDir(userId);
  const resolved = path.resolve(base, rel);
  // startsWith alone is vulnerable to prefix collision (e.g. base/../baseEvil)
  if (resolved !== base && !resolved.startsWith(base + path.sep))
    throw new ApiError(400, 'Invalid path');
  return resolved;
}

const storage = multer.diskStorage({
  destination: (req, file, cb) => {
    try {
      const dest = safe(req.userId, req.query.path || '');
      fs.mkdirSync(dest, { recursive: true });
      cb(null, dest);
    } catch (e) { cb(e); }
  },
  filename: (req, file, cb) => cb(null, file.originalname),
});
const MB = 1024 * 1024;
// What one account may store, and how much free space the disk must keep for
// everything else on it (the database, Docker, logs).
const USER_QUOTA_BYTES = (Number(process.env.USER_QUOTA_MB) || 2048) * MB;
const MIN_FREE_BYTES = (process.env.MIN_FREE_MB === undefined ? 1024 : Number(process.env.MIN_FREE_MB) || 0) * MB;

// ── Encrypted storage ────────────────────────────────────────────────────────
// Files are encrypted before they get here (docs/E2EE.md). We keep each
// account's vault: its storage key, locked by a password we never see.
const VAULT_DIR = path.join(ROOT_DIR, '.vaults');
const vaultFile = (userId) => path.join(VAULT_DIR, `${userId}.json`);

function readVault(userId) {
  try { return JSON.parse(fs.readFileSync(vaultFile(userId), 'utf8')); }
  catch (e) { if (e.code === 'ENOENT') return null; throw e; }
}

function checkVault(x) {
  const b64 = (v) => typeof v === 'string' && /^[A-Za-z0-9+/]{16,200}={0,2}$/.test(v);
  const hex = (v) => typeof v === 'string' && /^[0-9a-f]{32}$/.test(v);
  if (!x || x.v !== 1 || !hex(x.id) || !hex(x.rev) || !Number.isInteger(x.iterations)
    || !b64(x.salt) || !b64(x.key) || !b64(x.recoverySalt) || !b64(x.recoveryKey)) throw new ApiError(400, 'Invalid vault');
  const { v, id, rev, salt, iterations, key, recoverySalt, recoveryKey } = x;
  return { v, id, rev, salt, iterations, key, recoverySalt, recoveryKey };
}

// Once an account encrypts, nothing may land here unencrypted by mistake (an
// older app, a script).
function fileFilter(req, file, cb) {
  const plain = !/^e1~[\w-]{1,252}$/.test(file.originalname);
  if (plain && fs.existsSync(vaultFile(req.userId))) {
    return cb(new ApiError(409, 'Your storage is encrypted, and this file is not. Update the Phone Remote app and try again.'));
  }
  cb(null, true);
}

const upload = multer({ storage, fileFilter, limits: { fileSize: 4 * 1024 * 1024 * 1024, files: 100 } });

/** Bytes of regular files under dir (links are not followed). */
async function dirBytes(dir) {
  let total = 0;
  const stack = [dir];
  while (stack.length) {
    const cur = stack.pop();
    let entries;
    try { entries = await fs.promises.readdir(cur, { withFileTypes: true }); } catch { continue; }
    for (const e of entries) {
      const full = path.join(cur, e.name);
      if (e.isDirectory()) stack.push(full);
      else if (e.isFile()) {
        try { total += (await fs.promises.stat(full)).size; } catch { /* removed meanwhile */ }
      }
    }
  }
  return total;
}

// Bytes promised to uploads that are still arriving, per account, so several
// at once cannot each pass the check and together overshoot it.
const incoming = new Map();

/**
 * Refuse an upload that will not fit, before its body is read. The size comes
 * from Content-Length, which the server enforces: a body longer than it
 * declared is cut off.
 */
async function checkRoom(req, res, next) {
  try {
    const declared = Number(req.headers['content-length']);
    if (!Number.isFinite(declared) || declared <= 0) {
      return res.status(411).json({ error: 'Content-Length is required for uploads.' });
    }
    const used = await dirBytes(userDir(req.userId));
    const pending = incoming.get(req.userId) || 0;
    if (used + pending + declared > USER_QUOTA_BYTES) {
      const left = Math.max(0, USER_QUOTA_BYTES - used - pending);
      return res.status(413).json({
        error: `Storage quota exceeded: this account may store ${Math.round(USER_QUOTA_BYTES / MB)} MB and has ${Math.round(left / MB)} MB left. Delete some files first.`,
      });
    }
    let free = Infinity;
    try { const s = fs.statfsSync(ROOT_DIR); free = s.bavail * s.bsize; } catch { /* unknown: allow */ }
    if (free - declared < MIN_FREE_BYTES) {
      return res.status(507).json({ error: 'The server is almost out of disk space. Try again later.' });
    }
    incoming.set(req.userId, pending + declared);
    // 'close' fires when the response ends or the connection drops, either way.
    res.on('close', () => {
      const left = (incoming.get(req.userId) || 0) - declared;
      if (left > 0) incoming.set(req.userId, left); else incoming.delete(req.userId);
    });
    next();
  } catch (err) { next(err); }
}

function statOrThrow(fp) {
  try { return fs.statSync(fp); }
  catch { throw new ApiError(404, 'Not found'); }
}

function startZip(res, filename) {
  res.setHeader('Content-Type', 'application/zip');
  res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
  const arc = new ZipArchive({ zlib: { level: 6 } });
  // A file vanishing mid-zip: cut the download short so it is not taken as whole.
  arc.on('error', (e) => { console.error('zip failed:', e.message); res.destroy(); });
  arc.pipe(res);
  return arc;
}

function setupFileRoutes(app) {
  const r = express.Router();
  r.use('/files', requireAuth); // only file routes require this auth

  r.get('/files', (req, res, next) => {
    try {
      const dir = safe(req.userId, req.query.path || '');
      let dirents;
      try { dirents = fs.readdirSync(dir, { withFileTypes: true }); }
      catch { throw new ApiError(404, 'Not found'); }
      const entries = dirents.map((e) => {
        const st = fs.statSync(path.join(dir, e.name));
        return {
          name: e.name,
          type: e.isDirectory() ? 'dir' : 'file',
          size: e.isFile() ? st.size : null,
          modified: st.mtime,
          mime: e.isFile() ? (mime.lookup(e.name) || 'application/octet-stream') : null,
          path: path.join(req.query.path || '', e.name).replace(/\\/g, '/'),
        };
      });
      entries.sort((a, b) => a.type === b.type ? a.name.localeCompare(b.name) : a.type === 'dir' ? -1 : 1);
      res.json({ path: req.query.path || '', entries });
    } catch (err) { next(err); }
  });

  r.get('/files/download', (req, res, next) => {
    try {
      const fp = safe(req.userId, req.query.path || '');
      const st = statOrThrow(fp);
      if (st.isDirectory()) {
        const arc = startZip(res, path.basename(fp) + '.zip');
        arc.directory(fp, path.basename(fp));
        arc.finalize();
      } else {
        res.download(fp);
      }
    } catch (err) { next(err); }
  });

  // bulk download: ?paths=a&paths=b  →  zip
  r.get('/files/download-zip', (req, res, next) => {
    try {
      const paths = [].concat(req.query.paths || []);
      if (!paths.length) throw new ApiError(400, 'No paths');
      if (!paths.every((p) => typeof p === 'string')) throw new ApiError(400, 'Invalid path');
      // Check every path before the zip response starts: after that, an error
      // can no longer be reported properly.
      const files = paths.map((p) => safe(req.userId, p));
      const arc = startZip(res, 'download.zip');
      for (const fp of files) {
        let st;
        try { st = fs.statSync(fp); } catch { continue; }
        if (st.isDirectory()) arc.directory(fp, path.basename(fp));
        else arc.file(fp, { name: path.basename(fp) });
      }
      arc.finalize();
    } catch (err) { next(err); }
  });

  r.post('/files/upload', checkRoom, upload.array('files'), (req, res) => {
    res.json({ success: true, files: req.files.map(f => f.originalname) });
  });

  r.get('/files/vault', (req, res, next) => {
    try { res.json({ vault: readVault(req.userId) }); } catch (err) { next(err); }
  });

  // Create the vault, or change its password (`replaces` names the version
  // being changed). The key inside stays the same, or every file would be lost.
  r.put('/files/vault', (req, res, next) => {
    try {
      const vault = checkVault(req.body?.vault);
      const old = readVault(req.userId);
      if (old && (old.id !== vault.id || old.rev !== req.body.replaces)) {
        throw new ApiError(409, 'Your storage already has a password. Reload the page.');
      }
      fs.mkdirSync(VAULT_DIR, { recursive: true, mode: 0o700 });
      const file = vaultFile(req.userId);
      const tmp = `${file}.${vault.rev}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(vault), { mode: 0o600 });
      try {
        // link() fails if two browsers set it up at once; rename would let one win silently.
        if (old) fs.renameSync(tmp, file);
        else { fs.linkSync(tmp, file); fs.unlinkSync(tmp); }
      } catch (e) {
        fs.rmSync(tmp, { force: true });
        throw e.code === 'EEXIST' ? new ApiError(409, 'Your storage already has a password. Reload the page.') : e;
      }
      res.json({ success: true });
    } catch (err) { next(err); }
  });

  // How much of the quota this account has used.
  r.get('/files/quota', async (req, res, next) => {
    try {
      res.json({ used: await dirBytes(userDir(req.userId)), quota: USER_QUOTA_BYTES });
    } catch (err) { next(err); }
  });

  r.delete('/files', (req, res, next) => {
    try {
      const fp = safe(req.userId, req.query.path || '');
      statOrThrow(fp);
      fs.rmSync(fp, { recursive: true, force: true });
      res.json({ success: true });
    } catch (err) { next(err); }
  });

  r.post('/files/mkdir', (req, res, next) => {
    try {
      fs.mkdirSync(safe(req.userId, req.body.path || ''), { recursive: true });
      res.json({ success: true });
    } catch (err) { next(err); }
  });

  app.use('/api', r);
  console.log(`📁 File storage root: ${ROOT_DIR} (per-account subdirectories)`);
}

module.exports = { setupFileRoutes };
