// The browser's encrypted line against a simulated phone, with the test in the
// server's seat: it sees, drops, changes and invents whatever it likes.
import test from 'node:test';
import assert from 'node:assert';
import { E2eChannel } from '../src/e2e/channel.js';
import { keyId, newKeyPair, toBase64 } from '../src/e2e/crypto.js';
import { SimPhone } from './simPhone.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, what) {
  for (let i = 0; i < 200; i++) { if (fn()) return; await sleep(10); }
  throw new Error(`never happened: ${what}`);
}

async function memoryStore() {
  const key = await newKeyPair();
  const peers = new Map();
  return {
    identity: async () => ({ ...key, bid: await keyId(key.pub) }),
    peer: async (id) => (peers.has(id) && peers.get(id) ? { pub: peers.get(id) } : null),
    savePeer: async (id, pub) => peers.set(id, pub),
    forgetPeer: async (id) => peers.delete(id),
    marked: (id) => peers.has(id),
    loseKey: (id) => peers.set(id, null),
  };
}

async function world(store) {
  const w = { wire: [], got: [], tamper: (m) => m, store: store || await memoryStore() };
  w.phone = await new SimPhone('dev1', (m) => setTimeout(() => w.ch.receive(m), 0)).init();
  w.open = async () => {
    w.ch?.close();
    w.ch = new E2eChannel({
      deviceId: 'dev1', store: w.store, onChange() {},
      deliver: (msg, bytes) => w.got.push({ ...msg, bytes }),
      send: (m) => {
        w.wire.push(m);
        const out = w.tamper(m);
        if (out) setTimeout(() => w.phone.receive({ ...out, from: 'tab' }), 0);
        return true;
      },
    });
    await w.ch.load();
  };
  w.connect = async () => {
    let ready = 0;
    w.ch.connect(() => { ready++; });
    await until(() => w.ch.status === 'on' || w.ch.status === 'failed', 'handshake result');
    return ready;
  };
  w.pair = async () => {
    w.phone.pairing = true;
    await w.ch.startPairing();
    await until(() => w.ch.pairing?.step === 'compare' && w.phone.code, 'codes');
  };
  await w.open();
  return w;
}
async function paired() {
  const w = await world();
  await w.pair();
  await w.phone.confirm();
  assert.ok(await w.ch.confirmPairing(w.phone.confirmCode));
  await w.open();
  return w;
}

test('pairing shows the same six digits on both, then everything private is sealed', async (t) => {
  const w = await world();
  t.after(() => w.ch.close());
  assert.strictEqual(w.ch.required, false);
  await w.pair();
  assert.match(w.ch.pairing.code, /^\d{6}$/);
  assert.strictEqual(w.ch.pairing.code, w.phone.code);
  assert.ok(!w.ch.pairing.accepted, 'not before the phone accepts');
  await w.phone.confirm();
  await until(() => w.ch.pairing.accepted, 'the phone said it accepted');
  assert.strictEqual(await w.ch.confirmPairing('000000' === w.phone.confirmCode ? '111111' : '000000'), false, 'a wrong phone code');
  assert.strictEqual(w.ch.required, false);
  assert.ok(await w.ch.confirmPairing(w.phone.confirmCode));
  await w.open();
  assert.strictEqual(w.ch.required, true);
  assert.strictEqual(w.ch.transmit({ type: 'control', action: 'tap' }), false, 'nothing may leave before the handshake');
  assert.strictEqual(await w.connect(), 1);

  w.wire.length = 0;
  w.ch.transmit({ type: 'control', action: 'type', value: 'my password' });
  w.ch.transmit({ type: 'rtc_offer', kind: 'screen', sdp: 'a=fingerprint:secret' });
  w.ch.transmit({ type: 'rtc_ice', kind: 'screen', candidate: {} });
  await until(() => w.phone.opened.length === 3, 'phone opened all three'); // hi, control, offer
  assert.deepStrictEqual(w.phone.opened.map((m) => m.type), ['hi', 'control', 'rtc_offer']);
  assert.deepStrictEqual(w.wire.map((m) => m.type).slice(-2), ['rtc_offer', 'rtc_ice'], 'the offer must leave first');
  assert.doesNotMatch(JSON.stringify(w.wire), /password|fingerprint/);

  await w.phone.seal({ type: 'pf_chunk', id: 'd1', index: 0 }, new Uint8Array([1, 2, 3]));
  await until(() => w.got.length, 'chunk');
  assert.deepStrictEqual([...w.got[0].bytes], [1, 2, 3]);
  await until(() => w.phone.opened.some((m) => m.type === 'pf_chunk_ack'), 'ack');
});

test('a paired browser never goes back to plain text', async (t) => {
  const w = await paired();
  t.after(() => w.ch.close());
  for (const type of ['location', 'pf_list_result', 'pf_chunk', 'screenshot_error']) assert.ok(!w.ch.acceptsPlain(type), type);
  // "This phone cannot encrypt", says the server.
  w.tamper = (m) => { setTimeout(() => w.ch.receive({ type: 'e2e_hs', step: 'error', sid: m.sid, reason: 'unsupported' }), 0); return null; };
  await w.connect();
  assert.strictEqual(w.ch.status, 'failed');
  assert.strictEqual(w.ch.transmit({ type: 'control', action: 'tap' }), false);
  assert.strictEqual(w.ch.required, true);
});

test('losing the key fails closed', async (t) => {
  const w = await paired();
  t.after(() => w.ch.close());
  w.store.loseKey('dev1');
  await w.open();
  assert.strictEqual(w.ch.required, true);
  await w.connect();
  assert.deepStrictEqual([w.ch.status, w.ch.reason], ['failed', 'lost_key']);
});

test('someone else answering as the phone is caught', async (t) => {
  const w = await paired();
  t.after(() => w.ch.close());
  const peers = w.phone.peers;
  w.phone = await new SimPhone('dev1', w.phone.send).init();
  w.phone.peers = peers;
  assert.strictEqual(await w.connect(), 0);
  assert.deepStrictEqual([w.ch.status, w.ch.reason], ['failed', 'wrong_key']);
});

test('swapping the keys during pairing gives two different codes', async (t) => {
  const w = await world();
  t.after(() => w.ch.close());
  const evil = await newKeyPair();
  const real = w.phone.send;
  w.phone.send = (m) => real(m.step === 'pair_key' ? { ...m, id: toBase64(evil.pub) } : m);
  await w.pair();
  assert.notStrictEqual(w.ch.pairing.code, w.phone.code);
});

test('a server that pairs as the phone cannot finish: it never gets the phone to show the code', async (t) => {
  const w = await world();
  t.after(() => w.ch.close());
  // The server answers for the phone with its own key, then says "paired".
  const fake = await new SimPhone('dev1', w.phone.send).init();
  fake.pairing = true;
  w.phone = fake;
  await w.pair();
  await fake.confirm();
  await until(() => w.ch.pairing.accepted, 'fake pair_done');
  // The real phone never accepted, so it shows nothing; any guess fails three times.
  for (const guess of ['123456', '654321', '000000']) {
    assert.strictEqual(await w.ch.confirmPairing(guess === fake.confirmCode ? '999999' : guess), false);
  }
  assert.strictEqual(w.ch.pairing.step, 'error');
  assert.strictEqual(w.ch.pairing.reason, 'confirm_mismatch');
  assert.strictEqual(w.ch.required, false, 'the fake key was not saved');
});

test('unpairing while the phone cannot be told is refused unless forced', async (t) => {
  const w = await paired();
  t.after(() => w.ch.close());
  // The line is not up (no connect), so the phone cannot be told to forget us.
  assert.strictEqual(await w.ch.unpair(), false);
  assert.strictEqual(w.ch.required, true, 'still paired');
  assert.ok(await w.ch.unpair({ force: true }));
});

test('unpairing with the line up tells the phone and forgets it here', async (t) => {
  const w = await paired();
  t.after(() => w.ch.close());
  await w.connect();
  assert.ok(await w.ch.unpair());
});

test('messages the server replays, alters or makes up are dropped', async (t) => {
  const w = await paired();
  t.after(() => w.ch.close());
  await w.connect();
  const seen = [];
  const real = w.phone.send;
  w.phone.send = (m) => { seen.push(m); real(m); };
  await w.phone.seal({ type: 'location', lat: 1 });
  await until(() => w.got.length === 1, 'first');
  w.ch.receive(seen[0]);
  w.ch.receive({ ...seen[0], n: 2 });
  w.ch.receive({ type: 'rtc_answer', kind: 'screen', sdp: 'v=0 plain' });
  await w.phone.seal({ type: 'phone_connected' }); // not something a phone may say
  await w.phone.seal({ type: 'location', lat: 2 });
  await until(() => w.got.length >= 2, 'second');
  assert.deepStrictEqual(w.got.map((m) => m.lat), [1, 2]);
});

test('asking for video also asks the phone itself, sealed', async (t) => {
  const w = await paired();
  t.after(() => w.ch.close());
  await w.connect();
  w.wire.length = 0;
  w.ch.transmit({ type: 'stream_start' });
  w.ch.transmit({ type: 'camera_start', front: false });
  w.ch.transmit({ type: 'camera_stop' });
  const asked = () => w.phone.opened.filter((m) => m.type === 'watch');
  await until(() => asked().length === 2 && w.wire.length === 5, 'both asked');
  assert.deepStrictEqual(asked(), [{ type: 'watch', kind: 'screen' }, { type: 'watch', kind: 'camera', front: false }]);
  // The plain copy first: the server counts the viewer before the phone answers.
  assert.deepStrictEqual(w.wire.map((m) => m.type), ['stream_start', 'e2e', 'camera_start', 'e2e', 'camera_stop']);
});

test('removing the pairing tells the phone, sealed', async (t) => {
  const w = await paired();
  t.after(() => w.ch.close());
  await w.connect();
  w.wire.length = 0;
  await w.ch.unpair();
  await until(() => w.phone.opened.some((m) => m.type === 'unpair'), 'unpair');
  assert.doesNotMatch(JSON.stringify(w.wire), /unpair/);
  assert.strictEqual(w.store.marked('dev1'), false);
});
