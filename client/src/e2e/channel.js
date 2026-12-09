/**
 * The encrypted line between this tab and one phone. See docs/E2EE.md.
 *
 * Once a phone is paired, `required` is true and stays true: nothing private
 * is sent or accepted in the clear again, whatever the server says. A broken
 * handshake shows as an error; it never falls back to plain text.
 */
import {
  newKeyPair, deriveSession, pairCommit, pairCode, confirmCode, randomBytes, randomId, toBase64, fromBase64, sameBytes,
} from './crypto.js';

const HELLO_TIMEOUT_MS = 8000;
const RETRY_MS = 3000;
const PAIR_TIMEOUT_MS = 60000;
const SEALED_SDP = 'e2e1:';

// With encryption on, only these may travel in the clear. They carry no
// content: the server counts viewers with them and sets up the video path.
// (The video's own keys are in the SDP, which is sealed.)
// A start request also goes to the phone sealed, as `watch`: in Private mode
// the phone obeys only that copy.
const WATCH = { stream_start: 'screen', camera_start: 'camera' };
const PLAIN_OUT = new Set([
  'stream_start', 'stream_stop', 'camera_start', 'camera_stop', 'camera_flip',
  'rtc_ice', 'rtc_trace', 'rtc_ready', 'rtc_failed', 'rtc_recovering',
]);
const PLAIN_IN = new Set([
  'auth_ok', 'auth_error', 'pong', 'phone_connected', 'phone_disconnected', 'device_online', 'device_offline',
  'private_mode', 'rtc_config', 'rtc_ice', 'rtc_error', 'rtc_unsupported', 'rtc_restart',
  'stream_started', 'stream_stopped', 'stream_error', 'camera_streaming', 'camera_stopped', 'camera_error',
]);
// What a phone may send inside the encrypted line.
const SEALED_IN = new Set([
  'caps', 'private_mode',
  'pf_list_result', 'pf_chunk', 'pf_upload_ok', 'pf_upload_chunk_ack', 'pf_delete_ok', 'pf_error',
  'location', 'screenshot_result', 'screenshot_error',
]);

export class E2eChannel {
  required = false;
  status = 'off';      // off | connecting | on | failed
  reason = null;       // why it failed
  pairing = null;      // { step: 'waiting' | 'compare' | 'error', code, reason }

  #deviceId; #raw; #deliver; #changed; #store;
  #peer = null; #identity = null;
  #hello = null; #session = null; #ready = null;
  #tx = Promise.resolve(); #rx = Promise.resolve();
  #name; #sealedIn;
  #timer = null; #pairTimer = null; #pair = null;

  /**
   * @param send      puts an object on the socket as is; false when it is closed
   * @param deliver   (message, bytes) decrypted from the phone
   * @param onChange  status or pairing changed
   */
  constructor({ deviceId, send, deliver, onChange, store, name, sealedIn = SEALED_IN }) {
    this.#name = name;
    this.#sealedIn = sealedIn;
    this.#deviceId = deviceId;
    this.#raw = send;
    this.#deliver = deliver;
    this.#changed = onChange;
    this.#store = store;
  }

  /** Must finish before anything is sent: it decides whether plain text is allowed. */
  async load() {
    this.#peer = await this.#store.peer(this.#deviceId).catch(() => null);
    this.required = !!this.#peer || this.#store.marked(this.#deviceId);
    if (this.required) this.#set('connecting');
  }

  /** May this plain message from the server be used? */
  acceptsPlain(type) { return !this.required || PLAIN_IN.has(type); }

  #set(status, reason = null) {
    this.status = status;
    this.reason = reason;
    this.#changed();
  }

  // ── Session ───────────────────────────────────────────────────────────────

  /** The phone is there: agree on fresh keys, then call `ready`. */
  connect(ready) {
    this.#ready = ready;
    this.#startHello();
  }

  /** The phone or the socket went away. */
  drop() {
    clearTimeout(this.#timer);
    this.#hello = null;
    this.#session = null;
    this.#ready = null;
    if (this.required) this.#set('connecting');
  }

  close() {
    this.drop();
    clearTimeout(this.#pairTimer);
    this.#pair = null;
    this.#changed = () => {};
  }

  async #startHello() {
    clearTimeout(this.#timer);
    this.#session = null;
    if (!this.#peer) return this.#set('failed', 'lost_key');
    const hello = { sid: randomId() };
    this.#hello = hello;
    if (this.status !== 'failed') this.#set('connecting');
    try {
      this.#identity ||= await this.#store.identity();
      hello.eph = await newKeyPair();
    } catch (e) {
      return this.#set('failed', 'no_key');
    }
    if (this.#hello !== hello) return;
    this.#raw({ type: 'e2e_hs', step: 'hello', sid: hello.sid, bid: this.#identity.bid, eph: toBase64(hello.eph.pub) });
    this.#timer = setTimeout(() => this.#failHello('no_answer'), HELLO_TIMEOUT_MS);
  }

  #failHello(reason) {
    this.#hello = null;
    this.#session = null;
    this.#set('failed', reason);
    clearTimeout(this.#timer);
    this.#timer = setTimeout(() => { if (this.#ready) this.#startHello(); }, RETRY_MS);
  }

  async #onHelloOk(msg) {
    const hello = this.#hello;
    if (!hello?.eph || msg.sid !== hello.sid) return;
    let r;
    try {
      const eph = fromBase64(msg.eph);
      r = await deriveSession({
        role: 'browser', deviceId: this.#deviceId, sid: hello.sid, identity: this.#identity,
        ephemeral: hello.eph, peerIdentity: this.#peer.pub, peerEphemeral: eph,
      });
      if (!sameBytes(r.mac, fromBase64(msg.mac))) throw new Error('wrong key');
    } catch (e) {
      // Someone answered who is not the phone we paired with.
      if (this.#hello === hello) this.#failHello('wrong_key');
      return;
    }
    if (this.#hello !== hello) return;
    clearTimeout(this.#timer);
    this.#hello = null;
    this.#session = r.session;
    this.#set('on');
    this.transmit({ type: 'hi' }); // our proof to the phone
    this.#ready?.();
  }

  // ── Messages ──────────────────────────────────────────────────────────────

  /**
   * Send from this tab, encrypted unless the type is on the short plain list.
   * One queue for both kinds: a video offer must not be overtaken by its own
   * ICE candidates while it is being encrypted.
   */
  transmit(obj, bytes) {
    const session = this.#session;
    const plain = PLAIN_OUT.has(obj.type);
    if (!plain && !session) return false;
    this.#tx = this.#tx.then(async () => {
      if (plain) return this.#raw(obj);
      if (obj.type === 'rtc_offer') {
        const m = await session.seal({ type: obj.type, kind: obj.kind, sdp: obj.sdp });
        return this.#raw({ ...obj, sdp: `${SEALED_SDP}${session.sid}:${m.n}:${m.box}` });
      }
      const m = await session.seal(obj, bytes);
      return this.#raw({ type: 'e2e', sid: session.sid, ...m });
    }).catch((e) => console.error('Encrypting failed:', e));
    const kind = WATCH[obj.type];
    if (kind) this.transmit({ type: 'watch', kind, ...(kind === 'camera' && { front: obj.front }) });
    return true;
  }

  /** e2e, e2e_hs and (when encrypted) rtc_answer. One at a time, in order. */
  receive(msg) {
    this.#rx = this.#rx.then(() => this.#handle(msg)).catch((e) => console.warn('Dropped a message:', e.message));
  }

  async #handle(msg) {
    if (msg.type === 'e2e_hs') return this.#onHandshake(msg);
    const session = this.#session;
    if (!session) return;

    if (msg.type === 'rtc_answer') {
      const [, sid, n, box] = String(msg.sdp || '').split(':');
      if (!String(msg.sdp).startsWith(SEALED_SDP) || sid !== session.sid) return;
      const { obj } = await session.open(Number(n), box);
      if (obj.type === 'rtc_answer') this.#deliver({ type: 'rtc_answer', kind: obj.kind, sdp: obj.sdp });
      return;
    }

    if (msg.sid !== session.sid) return;
    const { obj, bytes } = await session.open(msg.n, msg.box);
    if (!this.#sealedIn.has(obj.type)) return;
    // The phone sends at most a few chunks ahead of these, so a fast phone
    // cannot pile a file up in the server's memory on its way to a slow tab.
    if (obj.type === 'pf_chunk') this.transmit({ type: 'pf_chunk_ack', id: obj.id, index: obj.index });
    this.#deliver(obj, bytes);
  }

  async #onHandshake(msg) {
    if (this.#pair && msg.pid === this.#pair.pid) return this.#onPairing(msg);
    if (msg.step === 'hello_ok') return this.#onHelloOk(msg);
    if (msg.step === 'error' && this.required) {
      if (this.#hello && msg.sid === this.#hello.sid) this.#failHello(msg.reason);
      // The phone restarted and forgot the session: make a new one.
      else if (this.#session && msg.sid === this.#session.sid) this.#failHello('no_session');
    }
  }

  // ── Pairing ───────────────────────────────────────────────────────────────

  #setPairing(pairing) {
    this.pairing = pairing;
    this.#changed();
  }

  #failPairing(reason) {
    clearTimeout(this.#pairTimer);
    this.#pair = null;
    this.#setPairing({ step: 'error', reason });
  }

  async startPairing() {
    try {
      this.#identity ||= await this.#store.identity();
    } catch (e) {
      return this.#failPairing('no_key');
    }
    const pair = { pid: randomId(), nonce: randomBytes(32) };
    this.#pair = pair;
    this.#setPairing({ step: 'waiting' });
    const commit = await pairCommit(pair.pid, this.#identity.pub, pair.nonce);
    if (!this.#raw({ type: 'e2e_hs', step: 'pair_start', pid: pair.pid, commit: toBase64(commit) })) {
      return this.#failPairing('offline');
    }
    clearTimeout(this.#pairTimer);
    this.#pairTimer = setTimeout(() => { if (this.#pair === pair) this.#failPairing('no_answer'); }, PAIR_TIMEOUT_MS);
  }

  async #onPairing(msg) {
    const pair = this.#pair;
    if (msg.step === 'error') return this.#failPairing(msg.reason);
    // Only a hint for the button: the server could fake it, so the user still confirms.
    if (msg.step === 'pair_done' && this.pairing?.step === 'compare') {
      return this.#setPairing({ ...this.pairing, accepted: true });
    }
    // Only the first answer counts: a second could steer the code.
    if (msg.step !== 'pair_key' || pair.phonePub) return;
    pair.phonePub = fromBase64(msg.id);
    const parts = {
      deviceId: this.#deviceId, pid: pair.pid, browserPub: this.#identity.pub, phonePub: pair.phonePub,
      browserNonce: pair.nonce, phoneNonce: fromBase64(msg.nonce),
    };
    const code = await pairCode(parts);
    // The phone shows this only after the user's code matched there. Typing it
    // here proves the key above is the phone's, not one the server put in.
    pair.confirm = await confirmCode(parts);
    if (this.#pair !== pair) return;
    clearTimeout(this.#pairTimer);
    this.#raw({
      type: 'e2e_hs', step: 'pair_reveal', pid: pair.pid,
      id: toBase64(this.#identity.pub), nonce: toBase64(pair.nonce), name: this.#name || browserName(),
    });
    this.#setPairing({ step: 'compare', code });
  }

  /**
   * `typed` is the code the phone shows once it accepted. True when paired;
   * false when it does not match (after three, pairing fails).
   */
  async confirmPairing(typed) {
    const pair = this.#pair;
    if (!pair?.phonePub || !pair.confirm) return false;
    if (String(typed).replace(/\D/g, '') !== pair.confirm) {
      if ((pair.wrong = (pair.wrong || 0) + 1) >= 3) this.#failPairing('confirm_mismatch');
      else this.#setPairing({ ...this.pairing, wrong: true });
      return false;
    }
    await this.#store.savePeer(this.#deviceId, pair.phonePub);
    this.#pair = null;
    this.pairing = null;
    return true;
  }

  cancelPairing() {
    clearTimeout(this.#pairTimer);
    if (this.#pair) this.#raw({ type: 'e2e_hs', step: 'pair_cancel', pid: this.#pair.pid });
    this.#pair = null;
    this.#setPairing(null);
  }

  /**
   * Forget the phone, and tell it to forget this browser. With the line down
   * the phone could not be told and would keep trusting this browser, so that
   * returns false and nothing changes, unless `force` is set or the phone
   * already refuses this browser (then there is nothing to tell).
   */
  async unpair({ force = false } = {}) {
    const refused = this.status === 'failed' && (this.reason === 'unknown_browser' || this.reason === 'lost_key');
    if (this.transmit({ type: 'unpair' })) await this.#tx;
    else if (!force && !refused) return false;
    await this.#store.forgetPeer(this.#deviceId);
    return true;
  }
}

function browserName() {
  const ua = globalThis.navigator?.userAgent || '';
  const browser = /Edg\//.test(ua) ? 'Edge' : /OPR\//.test(ua) ? 'Opera' : /Firefox\//.test(ua) ? 'Firefox'
    : /Chrome\//.test(ua) ? 'Chrome' : /Safari\//.test(ua) ? 'Safari' : 'Browser';
  const system = /Windows/.test(ua) ? 'Windows' : /Android/.test(ua) ? 'Android' : /iPhone|iPad/.test(ua) ? 'iOS'
    : /Mac OS/.test(ua) ? 'Mac' : /Linux/.test(ua) ? 'Linux' : 'computer';
  return `${browser} on ${system}`;
}
