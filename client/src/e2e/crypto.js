/**
 * End-to-end encryption primitives (browser side). See docs/E2EE.md.
 *
 * The phone's half is E2eCrypto.java; test/e2e.test.js runs the two against
 * each other. Only WebCrypto is used, so this file also runs in Node.
 */

const VERSION = 'phr-e2e1';
const P256 = { name: 'ECDH', namedCurve: 'P-256' };
const subtle = globalThis.crypto.subtle;
const utf8 = new TextEncoder();
const fromUtf8 = new TextDecoder();

// ── Bytes ───────────────────────────────────────────────────────────────────

export function concat(...parts) {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) { out.set(p, at); at += p.length; }
  return out;
}

export function toBase64(bytes) {
  let s = '';
  // In slices: spreading a whole file chunk overflows the argument limit.
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

export function fromBase64(text) {
  const s = atob(text);
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
}

export const randomBytes = (n) => globalThis.crypto.getRandomValues(new Uint8Array(n));
export const randomId = () => [...randomBytes(16)].map((b) => b.toString(16).padStart(2, '0')).join('');

export function sameBytes(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

const u32 = (n) => new Uint8Array([n >>> 24, n >>> 16, n >>> 8, n]);

/** SHA-256 over a label and length-prefixed parts, so no two inputs collide. */
export async function transcript(label, ...parts) {
  const all = [`${VERSION} ${label}`, ...parts].map((p) => (typeof p === 'string' ? utf8.encode(p) : p));
  return new Uint8Array(await subtle.digest('SHA-256', concat(...all.flatMap((p) => [u32(p.length), p]))));
}

// ── Keys ────────────────────────────────────────────────────────────────────

/** A P-256 key pair whose private key cannot be exported, not even by us. */
export async function newKeyPair() {
  const { privateKey, publicKey } = await subtle.generateKey(P256, false, ['deriveBits']);
  return { privateKey, pub: new Uint8Array(await subtle.exportKey('raw', publicKey)) };
}

// importKey rejects points that are not on the curve.
const importPublic = (raw) => subtle.importKey('raw', raw, P256, true, []);

async function ecdh(privateKey, rawPublic) {
  const pub = await importPublic(rawPublic);
  return new Uint8Array(await subtle.deriveBits({ name: 'ECDH', public: pub }, privateKey, 256));
}

/** Short id of a browser's identity key: how the phone looks it up. */
export async function keyId(pub) {
  return toBase64((await transcript('key id', pub)).subarray(0, 16));
}

// ── Pairing: a 6-digit code both screens show ───────────────────────────────
// The browser commits to its key and nonce before it sees the phone's, so
// whoever sits in the middle gets one blind guess in a million.

export const pairCommit = (pid, browserPub, browserNonce) => transcript('commit', pid, browserPub, browserNonce);

export async function pairCode({ deviceId, pid, browserPub, phonePub, browserNonce, phoneNonce }) {
  const h = await transcript('pair', deviceId, pid, browserPub, phonePub, browserNonce, phoneNonce);
  const n = new DataView(h.buffer).getBigUint64(0) % 1000000n;
  return n.toString().padStart(6, '0');
}

/** The phone shows this once it accepted the code; the browser checks it. */
export async function confirmCode({ deviceId, pid, browserPub, phonePub, browserNonce, phoneNonce }) {
  const h = await transcript('pair ok', deviceId, pid, browserPub, phonePub, browserNonce, phoneNonce);
  const n = new DataView(h.buffer).getBigUint64(0) % 1000000n;
  return n.toString().padStart(6, '0');
}

// ── Session ─────────────────────────────────────────────────────────────────

/**
 * Both long-term keys and two one-time keys go into the session keys (the
 * shape of Noise KK): the long-term ones prove who is there, the one-time ones
 * mean a key stolen later cannot open today's traffic.
 *
 * `role` is this side, 'browser' or 'phone' (the phone role is for tests).
 */
export async function deriveSession({ role, deviceId, sid, identity, ephemeral, peerIdentity, peerEphemeral }) {
  const browser = role === 'browser';
  const th = await transcript('session', deviceId, sid,
    ...(browser
      ? [identity.pub, peerIdentity, ephemeral.pub, peerEphemeral]
      : [peerIdentity, identity.pub, peerEphemeral, ephemeral.pub]));

  const ss = await ecdh(identity.privateKey, peerIdentity);
  const bePi = browser ? await ecdh(ephemeral.privateKey, peerIdentity) : await ecdh(identity.privateKey, peerEphemeral);
  const biPe = browser ? await ecdh(identity.privateKey, peerEphemeral) : await ecdh(ephemeral.privateKey, peerIdentity);
  const ee = await ecdh(ephemeral.privateKey, peerEphemeral);

  const ikm = await subtle.importKey('raw', concat(ss, bePi, biPe, ee), 'HKDF', false, ['deriveBits']);
  const okm = new Uint8Array(await subtle.deriveBits(
    { name: 'HKDF', hash: 'SHA-256', salt: th, info: utf8.encode(`${VERSION} keys`) }, ikm, 96 * 8));

  const aes = (raw, use) => subtle.importKey('raw', raw, 'AES-GCM', false, [use]);
  const b2p = okm.subarray(0, 32);
  const p2b = okm.subarray(32, 64);
  const macKey = await subtle.importKey('raw', okm.subarray(64, 96), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const mac = new Uint8Array(await subtle.sign('HMAC', macKey, concat(utf8.encode('phone confirm'), th)));

  return {
    /** What the phone must send to prove it derived the same keys. */
    mac,
    session: new Session(sid, browser
      ? { send: await aes(b2p, 'encrypt'), sendDir: 'b2p', recv: await aes(p2b, 'decrypt'), recvDir: 'p2b' }
      : { send: await aes(p2b, 'encrypt'), sendDir: 'p2b', recv: await aes(b2p, 'decrypt'), recvDir: 'b2p' }),
  };
}

/** AES-256-GCM both ways, one key per direction, nonce = message counter. */
export class Session {
  #keys; #sent = 0; #received = 0;

  constructor(sid, keys) { this.sid = sid; this.#keys = keys; }

  #params(n, dir) {
    const iv = new Uint8Array(12);
    new DataView(iv.buffer).setBigUint64(4, BigInt(n));
    return { name: 'AES-GCM', iv, additionalData: utf8.encode(`${VERSION}|${this.sid}|${dir}`) };
  }

  /** `bytes` travels beside the JSON, so file chunks are not base64'd twice. */
  async seal(obj, bytes = new Uint8Array(0)) {
    const n = ++this.#sent;
    const json = utf8.encode(JSON.stringify(obj));
    const plain = concat(u32(json.length), json, bytes);
    const box = await subtle.encrypt(this.#params(n, this.#keys.sendDir), this.#keys.send, plain);
    return { n, box: toBase64(new Uint8Array(box)) };
  }

  /** Throws when the message was altered, replayed or is not for this session. */
  async open(n, box) {
    if (!Number.isSafeInteger(n) || n <= this.#received) throw new Error('replayed message');
    const plain = new Uint8Array(await subtle.decrypt(this.#params(n, this.#keys.recvDir), this.#keys.recv, fromBase64(box)));
    if (n <= this.#received) throw new Error('replayed message');
    this.#received = n;
    const len = new DataView(plain.buffer).getUint32(0);
    if (len > plain.length - 4) throw new Error('bad message');
    return { obj: JSON.parse(fromUtf8.decode(plain.subarray(4, 4 + len))), bytes: plain.subarray(4 + len) };
  }
}
