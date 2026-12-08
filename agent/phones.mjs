/**
 * The paired phones, reached over the end-to-end encrypted line, presented the
 * way the server's signaling.js presents them, so the AI tools run unchanged.
 * The server only passes sealed messages along.
 */
import { createRequire } from 'node:module';
import { hostname } from 'node:os';
import { E2eChannel } from '../client/src/e2e/channel.js';
import { uploadSealed } from '../client/src/e2e/upload.js';
import { retrying } from '../client/src/e2e/transfer.js';
import { store } from './store.mjs';

const require = createRequire(new URL('../server/package.json', import.meta.url));
const WebSocket = require('ws');

const TOTAL_TIMEOUT_MS = 5 * 60 * 1000;
const RETRY_MS = 3000;
const CAPS_TIMEOUT_MS = 5000;
const EVERYTHING = { has: () => true }; // sealed messages can only be from the phone

/** One phone: a socket to the server and the encrypted line inside it. */
export class Phone {
  ready = false;
  outdated = false;
  caps = [];
  size = { screenW: null, screenH: null };
  location = null;
  #listeners = new Set();
  #stopped = false;
  #ws = null;
  #capsTimer = null;

  constructor({ server, token, deviceId, onPairing, onSignedOut }) {
    this.deviceId = deviceId;
    this.url = server.replace(/^http/, 'ws');
    this.token = token;
    this.onSignedOut = onSignedOut;
    this.channel = new E2eChannel({
      deviceId,
      store,
      name: `AI helper on ${hostname()}`.slice(0, 40),
      sealedIn: EVERYTHING,
      send: (obj) => this.#raw(obj),
      deliver: (msg, bytes) => this.#deliver(msg, bytes),
      onChange: () => onPairing?.(this.channel.pairing),
    });
  }

  async start() {
    await this.channel.load();
    this.#open();
    return this;
  }

  stop() {
    this.#stopped = true;
    clearTimeout(this.#capsTimer);
    this.channel.close();
    this.#ws?.close();
  }

  listen(fn) {
    this.#listeners.add(fn);
    return () => this.#listeners.delete(fn);
  }

  send(obj, bytes) { return this.channel.transmit(obj, bytes); }

  #emit(msg, bytes) { for (const fn of [...this.#listeners]) fn(msg, bytes); }

  #raw(obj) {
    if (this.#ws?.readyState !== 1) return false;
    this.#ws.send(JSON.stringify(obj));
    return true;
  }

  #deliver(msg, bytes) {
    if (msg.type === 'caps') {
      clearTimeout(this.#capsTimer);
      this.caps = msg.caps;
      this.ready = true;
      this.outdated = false;
      this.#emit({ type: '_ready' });
      return;
    }
    if (msg.type === 'location') this.location = msg;
    this.#emit(msg, bytes);
  }

  #lost() {
    this.ready = false;
    clearTimeout(this.#capsTimer);
    this.channel.drop();
    this.#emit({ type: '_ws_closed' });
  }

  #open() {
    if (this.#stopped) return;
    const ws = new WebSocket(this.url);
    this.#ws = ws;
    ws.on('open', () => this.#raw({ type: 'auth', token: this.token }));
    ws.on('error', () => {});
    ws.on('close', () => {
      this.#lost();
      if (!this.#stopped) setTimeout(() => this.#open(), RETRY_MS).unref?.();
    });
    ws.on('message', (data, isBinary) => {
      if (isBinary) return; // pictures come encrypted, or not at all
      let msg;
      try { msg = JSON.parse(data); } catch { return; }
      if (msg.type === 'e2e' || msg.type === 'e2e_hs') return this.channel.receive(msg);
      if (msg.type === 'auth_ok') this.#raw({ type: 'register', role: 'browser', deviceId: this.deviceId });
      else if (msg.type === 'auth_error') {
        this.#stopped = true;
        this.onSignedOut?.();
      } else if (msg.type === 'phone_connected') {
        this.size = { screenW: msg.screenW, screenH: msg.screenH };
        this.#emit({ type: '_phone' });
        if (this.channel.required) {
          this.channel.connect(() => {
            // A current app answers our first message with what it can do.
            this.#capsTimer = setTimeout(() => {
              this.outdated = true;
              this.#emit({ type: '_ready' });
            }, CAPS_TIMEOUT_MS);
          });
        }
      } else if (msg.type === 'phone_disconnected') {
        this.#lost();
        this.#emit(msg);
      }
    });
  }
}

/** What routes/mcp.js calls `signaling`. */
export function bridge(phones) {
  let counter = 0;
  const nextId = () => `h-${process.pid}-${Date.now().toString(36)}-${counter++}`;
  const get = (deviceId) => {
    const phone = phones.get(deviceId);
    if (!phone?.ready) throw new Error('Device is offline');
    return phone;
  };
  const put = (phone, msg, bytes) => {
    if (!phone.send(msg, bytes)) throw new Error('Device is offline');
  };

  /** Wait for the phone: `match` returns a value when its message has arrived. */
  const wait = (phone, { timeoutMs, timeout, match, start }) => new Promise((resolve, reject) => {
    let idle;
    const done = (fn, value) => {
      clearTimeout(idle);
      clearTimeout(total);
      off();
      fn(value);
    };
    const arm = () => {
      clearTimeout(idle);
      idle = setTimeout(() => done(reject, new Error(timeout)), timeoutMs);
    };
    const total = setTimeout(() => done(reject, new Error('The transfer took too long.')), TOTAL_TIMEOUT_MS);
    const off = phone.listen((msg, bytes) => {
      if (msg.type === '_ws_closed') return done(reject, new Error('Connection to the phone was lost'));
      try {
        const value = match(msg, bytes, arm);
        if (value !== undefined) done(resolve, value);
      } catch (e) {
        done(reject, e);
      }
    });
    arm();
    try { start(); } catch (e) { done(reject, e); }
  });

  const requestFromPhone = async (userId, deviceId, buildMsg, timeoutMs = 15000) => {
    const phone = get(deviceId);
    const id = nextId();
    return wait(phone, {
      timeoutMs,
      timeout: 'Phone did not respond in time',
      match: (msg) => {
        if (msg.id !== id) return undefined;
        if (msg.type === 'pf_error') throw new Error(msg.error || 'Phone reported an error');
        return msg;
      },
      start: () => put(phone, buildMsg(id)),
    });
  };

  // One screenshot at a time: the phone's answer carries no request id.
  let shot = Promise.resolve();
  const captureScreenshot = (userId, deviceId, timeoutMs = 15000) => {
    const next = shot.catch(() => {}).then(() => {
      const phone = get(deviceId);
      return wait(phone, {
        timeoutMs,
        timeout: 'Screenshot timed out',
        match: (msg, bytes) => {
          if (msg.type === 'screenshot_error') throw new Error(msg.reason || 'Screenshot failed');
          return msg.type === 'screenshot_result' ? Buffer.from(bytes) : undefined;
        },
        start: () => put(phone, { type: 'screenshot' }),
      });
    });
    shot = next;
    return next;
  };

  const downloadFromPhone = async (userId, deviceId, path, { idleTimeoutMs = 20000, maxBytes = 100 * 1024 * 1024 } = {}) => {
    const phone = get(deviceId);
    const id = nextId();
    const parts = [];
    let received = 0;
    try {
      return await wait(phone, {
        timeoutMs: idleTimeoutMs,
        timeout: `DOWNLOAD CANCELLED: no data from the phone for ${idleTimeoutMs / 1000}s.`,
        match: (msg, bytes, arm) => {
          if (msg.id !== id) return undefined;
          if (msg.type === 'pf_error') throw new Error(msg.error || 'Phone reported an error');
          if (msg.type !== 'pf_chunk') return undefined;
          parts[msg.index] = Buffer.from(bytes);
          received += bytes.length;
          if (received > maxBytes) throw new Error(`File exceeds the ${Math.round(maxBytes / 1048576)} MB limit.`);
          arm();
          if (!msg.done) return undefined;
          const total = msg.total || msg.index + 1;
          for (let i = 0; i < total; i++) {
            if (!parts[i]) throw new Error(`DOWNLOAD FAILED: chunk ${i + 1}/${total} was lost in transit — retry.`);
          }
          return Buffer.concat(parts);
        },
        start: () => put(phone, { type: 'pf_download', id, path }),
      });
    } catch (e) {
      phone.send({ type: 'pf_download_cancel', id });
      throw e;
    }
  };

  const uploadToPhone = async (userId, deviceId, path, buffer) => {
    const phone = get(deviceId);
    // Sent once more, from the start, if the connection drops on the way.
    await retrying(() => uploadSealed({
      file: new Blob([buffer]),
      path,
      send: (msg, bytes) => phone.send(msg, bytes),
      addListener: (fn) => phone.listen(fn),
      onProgress: () => {},
    }), { isOnline: () => phone.ready, onWaiting: () => {}, retries: 1, waitMs: 30000 });
    return path;
  };

  const signaling = {
    PRIVATE_MESSAGE: '',
    presence: { isOnline: (userId, deviceId) => !!phones.get(deviceId)?.ready },
    isPrivate(userId, deviceId) {
      // Private mode is what the encrypted line is for. Only an old app is refused.
      if (!phones.get(deviceId)?.outdated) return false;
      this.PRIVATE_MESSAGE = 'The Phone Remote app on this phone is too old for the encrypted helper. Update the app.';
      return true;
    },
    isLocationSealed: () => false,
    getLastLocation: (userId, deviceId) => phones.get(deviceId)?.location || null,
    getDeviceScreenSize: (userId, deviceId) => phones.get(deviceId)?.size || null,
    deviceSupports: (userId, deviceId, cap) => {
      const phone = phones.get(deviceId);
      return !!phone?.ready && phone.caps.includes(cap);
    },
    sendToPhone: (userId, deviceId, msg) => {
      const phone = phones.get(deviceId);
      return !!phone?.ready && phone.send(msg);
    },
    controlPhone: async (userId, deviceId, msg, timeoutMs = 6000) => {
      const reply = await requestFromPhone(userId, deviceId, (id) => ({ ...msg, id }), timeoutMs);
      return { confirmed: true, ok: !!reply.ok, error: reply.error };
    },
    requestFromPhone,
    captureScreenshot,
    downloadFromPhone,
    uploadToPhone,
  };
  return signaling;
}
