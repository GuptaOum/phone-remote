// The phone's side of the protocol (E2e.kt) for tests.
import {
  newKeyPair, keyId, transcript, pairCode, confirmCode, deriveSession, randomBytes, sameBytes, toBase64, fromBase64,
} from '../src/e2e/crypto.js';

export class SimPhone {
  peers = new Map();
  session = null;
  pairing = false;
  code = null;
  opened = [];
  #q = Promise.resolve();

  constructor(deviceId, send) { this.deviceId = deviceId; this.send = send; }
  async init() { this.id = await newKeyPair(); return this; }

  receive(msg) { this.#q = this.#q.then(() => this.#handle(msg)).catch((e) => this.opened.push({ error: e.message })); return this.#q; }

  async #handle(m) {
    const reply = (step, rest) => this.send({ type: 'e2e_hs', step, ...rest, to: m.from });
    if (m.step === 'pair_start') {
      if (!this.pairing) return reply('error', { pid: m.pid, reason: 'not_pairing' });
      this.pair = { ...m, nonce: randomBytes(32) };
      return reply('pair_key', { pid: m.pid, id: toBase64(this.id.pub), nonce: toBase64(this.pair.nonce) });
    }
    if (m.step === 'pair_reveal') {
      const pub = fromBase64(m.id);
      const nonce = fromBase64(m.nonce);
      if (!sameBytes(fromBase64(this.pair.commit), await transcript('commit', m.pid, pub, nonce))) throw new Error('tampered');
      this.pair.pub = pub;
      const parts = {
        deviceId: this.deviceId, pid: m.pid, browserPub: pub, phonePub: this.id.pub, browserNonce: nonce, phoneNonce: this.pair.nonce,
      };
      this.code = await pairCode(parts);
      this.confirmCode = await confirmCode(parts);
      return;
    }
    if (m.step === 'hello') {
      const pub = this.peers.get(m.bid);
      if (!pub) return reply('error', { sid: m.sid, reason: 'unknown_browser' });
      const eph = await newKeyPair();
      const r = await deriveSession({
        role: 'phone', deviceId: this.deviceId, sid: m.sid, identity: this.id, ephemeral: eph,
        peerIdentity: pub, peerEphemeral: fromBase64(m.eph),
      });
      this.session = r.session;
      this.tab = m.from;
      return reply('hello_ok', { sid: m.sid, eph: toBase64(eph.pub), mac: toBase64(r.mac) });
    }
    if (m.type === 'e2e') {
      if (m.sid !== this.session?.sid) return reply('error', { sid: m.sid, reason: 'no_session' });
      const { obj, bytes } = await this.session.open(m.n, m.box);
      this.opened.push(obj);
      await this.onSealed?.(obj, bytes);
    }
    if (m.type === 'rtc_offer') {
      const [, , n, box] = m.sdp.split(':');
      this.opened.push((await this.session.open(Number(n), box)).obj);
    }
  }

  async confirm() {
    this.peers.set(await keyId(this.pair.pub), this.pair.pub);
    this.send({ type: 'e2e_hs', step: 'pair_done', pid: this.pair.pid, to: this.pair.from });
  }
  async seal(obj, bytes) {
    this.send({ type: 'e2e', to: this.tab, sid: this.session.sid, ...await this.session.seal(obj, bytes) });
  }
}
