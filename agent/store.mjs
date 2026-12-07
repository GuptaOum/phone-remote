/**
 * What the helper remembers, in a file only this user can read:
 * the sign-in token, this computer's key and the phones it is paired with.
 */
import { readFileSync, writeFileSync, mkdirSync, renameSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { keyId, toBase64, fromBase64 } from '../client/src/e2e/crypto.js';

const DIR = process.env.PHONE_REMOTE_HOME || join(homedir(), '.phone-remote');
const FILE = join(DIR, 'agent.json');
const P256 = { name: 'ECDH', namedCurve: 'P-256' };

export function read() {
  try {
    return JSON.parse(readFileSync(FILE, 'utf8'));
  } catch (e) {
    if (e.code === 'ENOENT') return {};
    throw new Error(`Cannot read ${FILE}: ${e.message}`);
  }
}

export function write(changes) {
  mkdirSync(DIR, { recursive: true, mode: 0o700 });
  writeFileSync(`${FILE}.new`, JSON.stringify({ ...read(), ...changes }, null, 2), { mode: 0o600 });
  renameSync(`${FILE}.new`, FILE);
}

const peers = () => read().peers || {};

/** The same shape as the dashboard's key store (client/src/e2e/store.js). */
export const store = {
  async identity() {
    let saved = read().identity;
    if (!saved) {
      const pair = await crypto.subtle.generateKey(P256, true, ['deriveBits']);
      saved = {
        key: await crypto.subtle.exportKey('jwk', pair.privateKey),
        pub: toBase64(new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey))),
      };
      write({ identity: saved });
    }
    const privateKey = await crypto.subtle.importKey('jwk', saved.key, P256, false, ['deriveBits']);
    const pub = fromBase64(saved.pub);
    return { privateKey, pub, bid: await keyId(pub) };
  },
  peer: async (deviceId) => (peers()[deviceId] ? { pub: fromBase64(peers()[deviceId]) } : undefined),
  marked: (deviceId) => !!peers()[deviceId],
  savePeer: async (deviceId, pub) => write({ peers: { ...peers(), [deviceId]: toBase64(pub) } }),
  forgetPeer: async (deviceId) => {
    const rest = peers();
    delete rest[deviceId];
    write({ peers: rest });
  },
  paired: () => Object.keys(peers()),
};
