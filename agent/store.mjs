/**
 * What the helper remembers, in a file only this user can read:
 * the sign-in token, this computer's key and the phones it is paired with.
 */
import { readFileSync, writeFileSync, mkdirSync, renameSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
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

/**
 * Unix modes are ignored on Windows, where a folder on another drive often lets
 * every local user read it. Windows gets an explicit rule: this user only, and
 * no rights inherited from the parent folder.
 */
function lockDown(path, isDir) {
  if (process.platform !== 'win32') return;
  const user = process.env.USERNAME;
  if (!user) throw new Error('Cannot protect the helper key file: USERNAME is not set');
  const grant = isDir ? `${user}:(OI)(CI)F` : `${user}:F`;
  try {
    execFileSync('icacls', [path, '/inheritance:r', '/grant:r', grant], { stdio: 'ignore', windowsHide: true });
  } catch (e) {
    throw new Error(`Cannot protect ${path} (icacls failed): ${e.message}`);
  }
}

export function write(changes) {
  mkdirSync(DIR, { recursive: true, mode: 0o700 });
  lockDown(DIR, true);
  writeFileSync(`${FILE}.new`, JSON.stringify({ ...read(), ...changes }, null, 2), { mode: 0o600 });
  lockDown(`${FILE}.new`, false); // before it replaces the real file: the secrets are never readable by others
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
