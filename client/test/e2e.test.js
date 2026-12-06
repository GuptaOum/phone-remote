// End-to-end encryption: the browser's crypto.js against the phone's own
// E2eCrypto.java (compiled here), plus what must be refused.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import {
  newKeyPair, deriveSession, pairCommit, pairCode, keyId, randomBytes, randomId, toBase64, fromBase64, sameBytes,
} from '../src/e2e/crypto.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const DEVICE = 'device-1';
const enc = (o) => toBase64(new TextEncoder().encode(JSON.stringify(o)));
const b64 = (bytes) => (bytes.length ? toBase64(bytes) : '-');

// ── The phone, as a Java process ────────────────────────────────────────────
const out = fs.mkdtempSync(path.join(os.tmpdir(), 'phr-e2e-'));
execFileSync('javac', ['-nowarn', '-d', out,
  path.join(here, '../../flutter_app/android/app/src/main/java/com/phoneremote/E2eCrypto.java'),
  path.join(here, 'E2ePeer.java')], { stdio: ['ignore', 'ignore', 'inherit'] });
const java = spawn('java', ['-cp', out, 'E2ePeer'], { stdio: ['pipe', 'pipe', 'inherit'] });
const lines = readline.createInterface({ input: java.stdout })[Symbol.asyncIterator]();
async function phone(...words) {
  java.stdin.write(`${words.join(' ')}\n`);
  return (await lines.next()).value;
}
after(() => { java.kill(); fs.rmSync(out, { recursive: true, force: true }); });

async function connect({ browser, phonePub, deviceId = DEVICE, phoneDeviceId = deviceId } = {}) {
  const identity = browser || await newKeyPair();
  const peerIdentity = phonePub || fromBase64(await phone('identity'));
  const ephemeral = await newKeyPair();
  const sid = randomId();
  const [eph, mac] = (await phone('hello', phoneDeviceId, sid, b64(identity.pub), b64(ephemeral.pub))).split(' ');
  const r = await deriveSession({ role: 'browser', deviceId, sid, identity, ephemeral, peerIdentity, peerEphemeral: fromBase64(eph) });
  return { ...r, confirmed: sameBytes(r.mac, fromBase64(mac)) };
}

test('browser and phone agree on a session, and messages go both ways', async () => {
  const { session, confirmed } = await connect();
  assert.ok(confirmed, 'the phone proves it has the same keys');

  const m = await session.seal({ type: 'pf_list', path: '/storage/emulated/0/नमस्ते 🎉' });
  const [json, bytes] = (await phone('open', m.n, m.box)).split(' ');
  assert.deepEqual(JSON.parse(Buffer.from(json, 'base64')), { type: 'pf_list', path: '/storage/emulated/0/नमस्ते 🎉' });
  assert.equal(bytes, '-');

  const [n, box] = (await phone('seal', enc({ type: 'ok', v: 'é' }), '-')).split(' ');
  assert.deepEqual((await session.open(Number(n), box)).obj, { type: 'ok', v: 'é' });
});

test('a 64 KB file chunk survives both ways', async () => {
  const { session } = await connect();
  const chunk = randomBytes(65536);
  const m = await session.seal({ i: 0 }, chunk);
  assert.equal((await phone('open', m.n, m.box)).split(' ')[1], b64(chunk));
  const [n, box] = (await phone('seal', enc({ i: 0 }), b64(chunk))).split(' ');
  assert.ok(sameBytes((await session.open(Number(n), box)).bytes, chunk));
});

test('the keys still work after the phone stores and reloads its identity', async () => {
  const before = await phone('identity');
  assert.equal(await phone('reload'), before);
  assert.ok((await connect()).confirmed);
});

test('public keys always encode to 65 bytes (also with leading zero bytes)', async () => {
  for (let i = 0; i < 400; i++) {
    const { pub } = await newKeyPair();
    assert.equal(await phone('parse', b64(pub)), b64(pub));
  }
});

test('altered, replayed and reordered messages are refused', async () => {
  const { session } = await connect();
  const a = await session.seal({ m: 1 });
  const b = await session.seal({ m: 2 });

  const bad = fromBase64(a.box); bad[3] ^= 1;
  assert.match(await phone('open', a.n, b64(bad)), /^ERR/, 'altered');
  assert.match(await phone('open', a.n + 5, a.box), /^ERR/, 'renumbered');
  assert.doesNotMatch(await phone('open', b.n, b.box), /^ERR/);
  assert.match(await phone('open', b.n, b.box), /^ERR/, 'replayed');
  assert.match(await phone('open', a.n, a.box), /^ERR/, 'older one after a newer one');

  const [n, box] = (await phone('seal', enc({ m: 3 }), '-')).split(' ');
  const bad2 = fromBase64(box); bad2[0] ^= 1;
  await assert.rejects(session.open(Number(n), toBase64(bad2)));
  await session.open(Number(n), box);
  await assert.rejects(session.open(Number(n), box), /replayed/);
});

test('a message cannot be reflected back to the side that sent it', async () => {
  const { session } = await connect();
  const m = await session.seal({ m: 1 });
  await assert.rejects(session.open(m.n, m.box));
});

test('a message from one session does not open in another', async () => {
  const browser = await newKeyPair();
  const old = await (await connect({ browser })).session.seal({ m: 1 });
  await connect({ browser }); // same two devices, new session
  assert.match(await phone('open', old.n, old.box), /^ERR/);
});

test('an impostor without the paired key cannot open a session', async () => {
  // The server answers with its own phone key instead of the paired one.
  const fake = await connect({ phonePub: (await newKeyPair()).pub });
  assert.equal(fake.confirmed, false, 'the browser refuses the fake phone');
  const m = await fake.session.seal({ m: 1 });
  assert.match(await phone('open', m.n, m.box), /^ERR/);
  // A session is tied to one device id.
  assert.equal((await connect({ deviceId: 'a', phoneDeviceId: 'b' })).confirmed, false);
});

test('a public key that is not on the curve is refused', async () => {
  const { pub } = await newKeyPair();
  const off = pub.slice(); off[64] ^= 1;
  assert.match(await phone('parse', b64(off)), /^ERR/);
  assert.match(await phone('hello', DEVICE, randomId(), b64(off), b64(pub)), /^ERR/);
  assert.match(await phone('hello', DEVICE, randomId(), b64(pub), b64(off)), /^ERR/);
  const identity = await newKeyPair();
  await assert.rejects(deriveSession({ role: 'browser', deviceId: DEVICE, sid: randomId(), identity, ephemeral: identity, peerIdentity: off, peerEphemeral: pub }));
});

test('pairing: both screens show the same code, a swapped key changes it', async () => {
  const pid = randomId();
  const browser = await newKeyPair();
  const phonePub = fromBase64(await phone('identity'));
  const [browserNonce, phoneNonce] = [randomBytes(32), randomBytes(32)];

  const commit = await pairCommit(pid, browser.pub, browserNonce);
  assert.equal(await phone('commit', b64(commit), pid, b64(browser.pub), b64(browserNonce)), 'true');
  assert.equal(await phone('commit', b64(commit), pid, b64((await newKeyPair()).pub), b64(browserNonce)), 'false');

  const mine = { deviceId: DEVICE, pid, browserPub: browser.pub, phonePub, browserNonce, phoneNonce };
  const code = await pairCode(mine);
  assert.match(code, /^\d{6}$/);
  assert.equal(await phone('code', DEVICE, pid, b64(browser.pub), b64(browserNonce), b64(phoneNonce)), code);

  // A server in the middle hands each side its own key. Codes are only a
  // million apart, so allow the odd chance match across several tries.
  let same = 0;
  for (let i = 0; i < 5; i++) if (await pairCode({ ...mine, phonePub: (await newKeyPair()).pub }) === code) same++;
  assert.ok(same <= 1);
  assert.equal(await phone('keyid', b64(browser.pub)), await keyId(browser.pub));
});
