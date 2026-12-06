/**
 * Where this browser keeps its identity key and the phones it has paired with.
 * IndexedDB, because it can hold a private key that JavaScript may use but
 * never read.
 */
import { newKeyPair, keyId } from './crypto.js';

function open() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open('pr-e2e', 1);
    req.onupgradeneeded = () => req.result.createObjectStore('kv');
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function run(mode, fn) {
  const db = await open();
  try {
    return await new Promise((resolve, reject) => {
      const tx = db.transaction('kv', mode);
      const req = fn(tx.objectStore('kv'));
      tx.oncomplete = () => resolve(req.result);
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
    });
  } finally {
    db.close();
  }
}

const peerKey = (deviceId) => `peer:${deviceId}`;
const markKey = (deviceId) => `pr_e2e:${deviceId}`;

export const store = {
  async identity() {
    let id = await run('readonly', (s) => s.get('identity'));
    if (!id) {
      const pair = await newKeyPair();
      // Two tabs may get here together: the first one wins.
      await run('readwrite', (s) => s.add(pair, 'identity')).catch(() => {});
      id = await run('readonly', (s) => s.get('identity'));
    }
    return { ...id, bid: await keyId(id.pub) };
  },
  /** The paired phone's public key, or undefined. */
  peer: (deviceId) => run('readonly', (s) => s.get(peerKey(deviceId))),
  // A second, synchronous note that this phone is paired: if the browser ever
  // loses the key itself, we ask to pair again instead of going plain.
  marked: (deviceId) => localStorage.getItem(markKey(deviceId)) === '1',
  async savePeer(deviceId, pub) {
    await run('readwrite', (s) => s.put({ pub, at: Date.now() }, peerKey(deviceId)));
    localStorage.setItem(markKey(deviceId), '1');
  },
  async forgetPeer(deviceId) {
    await run('readwrite', (s) => s.delete(peerKey(deviceId))).catch(() => {});
    localStorage.removeItem(markKey(deviceId));
  },

  // The key to this account's encrypted storage (vault.js): { id, master }.
  vaultKey: (email) => run('readonly', (s) => s.get(`vault:${email}`)),
  saveVaultKey: (email, key) => run('readwrite', (s) => s.put(key, `vault:${email}`)),
  forgetVaults: () => run('readwrite', (s) => s.delete(IDBKeyRange.bound('vault:', 'vault:\uffff'))),
};
