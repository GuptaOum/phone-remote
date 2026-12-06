/**
 * Encrypted server storage: files and their names are locked here, in the
 * browser, with a key the server never has. See docs/E2EE.md.
 *
 * The phone's half is VaultCrypto.java; test/vault.test.js runs the two against
 * each other. Only WebCrypto is used, so this file also runs in Node.
 */
import { concat, toBase64, fromBase64, randomBytes, randomId, sameBytes, transcript } from './crypto.js';

const VERSION = 'phr-vault1';
const ITERATIONS = 600000;   // PBKDF2: what one guess at the password costs
const CHUNK = 1024 * 1024;   // a file is encrypted in pieces of this size
const TAG = 16;
const PREFIX = 'e1~';        // marks an encrypted name
const MAX_NAME = 160;        // bytes; its encrypted form must fit in 255
const subtle = globalThis.crypto.subtle;
const utf8 = new TextEncoder();
const MAGIC = utf8.encode('PHRVLT1\n');
const HEADER = MAGIC.length + 16;

// ── The vault: the storage key, locked by a password and a recovery code ────

async function passwordKey(password, salt, iterations) {
  const raw = await subtle.importKey('raw', utf8.encode(password.normalize('NFKC')), 'PBKDF2', false, ['deriveKey']);
  return subtle.deriveKey({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations }, raw,
    { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
}

async function recoveryKey(code, salt) {
  const raw = await transcript('vault recovery', cleanCode(code), salt);
  return subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt', 'decrypt']);
}

const aad = (id, how) => utf8.encode(`${VERSION}|${id}|${how}`);

async function wrap(key, id, how, master) {
  const iv = randomBytes(12);
  const box = await subtle.encrypt({ name: 'AES-GCM', iv, additionalData: aad(id, how) }, key, master);
  return toBase64(concat(iv, new Uint8Array(box)));
}

async function unwrap(key, id, how, wrapped) {
  const b = fromBase64(wrapped);
  return new Uint8Array(await subtle.decrypt(
    { name: 'AES-GCM', iv: b.subarray(0, 12), additionalData: aad(id, how) }, key, b.subarray(12)));
}

// Letters and digits that are hard to mix up (Crockford base32).
const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const cleanCode = (code) => code.toUpperCase().replace(/O/g, '0').replace(/[IL]/g, '1').replace(/[^0-9A-Z]/g, '');
const newCode = () => [...randomBytes(32)].map((b) => ALPHABET[b & 31]).join('').match(/.{4}/g).join('-'); // 160 bits

async function lockWithPassword(id, password, master) {
  const salt = randomBytes(16);
  return {
    salt: toBase64(salt), iterations: ITERATIONS,
    key: await wrap(await passwordKey(password, salt, ITERATIONS), id, 'password', master),
  };
}

/** A new storage key. `vault` is for the server; only `recovery` can replace a forgotten password. */
export async function createVault(password) {
  const id = randomId();
  const master = randomBytes(32);
  const recovery = newCode();
  const recoverySalt = randomBytes(16);
  const vault = {
    v: 1, id, rev: randomId(), ...await lockWithPassword(id, password, master),
    recoverySalt: toBase64(recoverySalt),
    recoveryKey: await wrap(await recoveryKey(recovery, recoverySalt), id, 'recovery', master),
  };
  return { vault, recovery, master };
}

/** The storage key. Throws when the password is wrong. */
export async function openWithPassword(vault, password) {
  // The server must not be able to make guessing cheap.
  if (!(vault.iterations >= ITERATIONS)) throw new Error('bad vault');
  return unwrap(await passwordKey(password, fromBase64(vault.salt), vault.iterations), vault.id, 'password', vault.key);
}

export async function openWithRecovery(vault, code) {
  return unwrap(await recoveryKey(code, fromBase64(vault.recoverySalt)), vault.id, 'recovery', vault.recoveryKey);
}

/** The same key under a new password; the recovery code stays valid. */
export async function changePassword(vault, master, password) {
  return { ...vault, rev: randomId(), ...await lockWithPassword(vault.id, password, master) };
}

/** A form of the storage key that the page can use but never read out; safe to keep in IndexedDB. */
export const importMaster = (master) => subtle.importKey('raw', master, 'HKDF', false, ['deriveKey']);

// ── Names ───────────────────────────────────────────────────────────────────

const toUrl = (bytes) => toBase64(bytes).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const fromUrl = (s) => fromBase64(s.replace(/-/g, '+').replace(/_/g, '/'));

export const isLockedName = (name) => name.startsWith(PREFIX);

/** Shortens a very long name, keeping its extension. */
function fitName(name) {
  const size = (s) => utf8.encode(s).length;
  if (size(name) <= MAX_NAME) return name;
  const dot = name.lastIndexOf('.');
  const ext = dot > 0 && size(name.slice(dot)) <= 20 ? name.slice(dot) : '';
  const stem = [...(ext ? name.slice(0, dot) : name)];
  while (size(stem.join('') + ext) > MAX_NAME) stem.pop();
  return stem.join('') + ext;
}

/** What an encrypted file of `size` bytes holds. */
export function plainSize(size) {
  const body = size - HEADER;
  return Math.max(0, body - TAG * Math.max(1, Math.ceil(body / (CHUNK + TAG))));
}

// The last piece is marked, so a file that was cut short does not pass as whole.
function nonce(i, last) {
  const n = new Uint8Array(12);
  n[0] = last ? 1 : 0;
  new DataView(n.buffer).setBigUint64(4, BigInt(i));
  return n;
}

export class Vault {
  #master; #names;

  constructor(id, master) { this.id = id; this.#master = master; }

  #derive(salt, info, type, usages) {
    return subtle.deriveKey({ name: 'HKDF', hash: 'SHA-256', salt, info: utf8.encode(`${VERSION} ${info}`) }, this.#master, type, false, usages);
  }

  #nameKeys() {
    const salt = utf8.encode(VERSION);
    this.#names ||= Promise.all([
      this.#derive(salt, 'name key', { name: 'AES-GCM', length: 256 }, ['encrypt', 'decrypt']),
      this.#derive(salt, 'name nonce', { name: 'HMAC', hash: 'SHA-256', length: 256 }, ['sign']),
    ]);
    return this.#names;
  }

  // The nonce comes from the name itself, so a name always encrypts the same
  // way: uploading a file again replaces it.
  async lockName(name) {
    const [key, mac] = await this.#nameKeys();
    const plain = utf8.encode(fitName(name));
    const iv = new Uint8Array(await subtle.sign('HMAC', mac, plain)).subarray(0, 12);
    const box = await subtle.encrypt({ name: 'AES-GCM', iv }, key, plain);
    return PREFIX + toUrl(concat(iv, new Uint8Array(box)));
  }

  /** Throws when it was not locked with this key. */
  async openName(locked) {
    const [key] = await this.#nameKeys();
    const b = fromUrl(locked.slice(PREFIX.length));
    return new TextDecoder().decode(await subtle.decrypt({ name: 'AES-GCM', iv: b.subarray(0, 12) }, key, b.subarray(12)));
  }

  // One key per file, tied to its name: the server cannot pass one file off as another.
  #fileKey(salt, locked) {
    return this.#derive(salt, `file|${locked}`, { name: 'AES-GCM', length: 256 }, ['encrypt', 'decrypt']);
  }

  /** @returns {Promise<Blob>} the encrypted file */
  async lockFile(blob, locked) {
    const salt = randomBytes(16);
    const key = await this.#fileKey(salt, locked);
    const parts = [MAGIC, salt];
    for (let i = 0, at = 0; i === 0 || at < blob.size; i++, at += CHUNK) {
      const plain = await blob.slice(at, at + CHUNK).arrayBuffer();
      const box = await subtle.encrypt({ name: 'AES-GCM', iv: nonce(i, at + CHUNK >= blob.size) }, key, plain);
      parts.push(new Blob([box])); // not the buffer: the browser may keep Blobs on disk
    }
    return new Blob(parts);
  }

  /** Throws when the file was altered, cut short, swapped or is not ours. */
  async openFile(stream, locked) {
    const read = byteReader(stream);
    const head = await read(HEADER);
    if (head.length < HEADER || !sameBytes(head.subarray(0, MAGIC.length), MAGIC)) throw new Error('not an encrypted file');
    const key = await this.#fileKey(head.subarray(MAGIC.length), locked);
    const parts = [];
    let box = await read(CHUNK + TAG);
    for (let i = 0; ; i++) {
      const next = await read(CHUNK + TAG);
      const plain = await subtle.decrypt({ name: 'AES-GCM', iv: nonce(i, next.length === 0) }, key, box);
      parts.push(new Blob([plain]));
      if (next.length === 0) return new Blob(parts);
      box = next;
    }
  }
}

/** Reads a stream in exact sizes; less only at its end. */
function byteReader(stream) {
  const reader = stream.getReader();
  let rest = new Uint8Array(0);
  return async (n) => {
    const got = [];
    let have = 0;
    while (have < n) {
      if (!rest.length) {
        const { done, value } = await reader.read();
        if (done) break;
        rest = value;
      }
      const take = rest.subarray(0, n - have);
      rest = rest.subarray(take.length);
      got.push(take);
      have += take.length;
    }
    return concat(...got);
  };
}
