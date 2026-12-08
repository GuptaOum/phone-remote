import { randomId } from './crypto.js';
import { Lost, lineBroke, STALL_MS } from './transfer.js';

const CHUNK = 64 * 1024;
const MAX_WINDOW = 8;      // chunks sent ahead of the phone's acks, at most
const SLOW_MS = 2000;      // an ack later than this: send less ahead

/**
 * Send a file to the phone over the encrypted line. The server only relays
 * small sealed chunks, so it neither sees the file nor holds it in memory.
 */
export async function uploadSealed({ file, path, send, addListener, onProgress, signal }) {
  const id = `up-${randomId()}`;
  const total = Math.max(1, Math.ceil(file.size / CHUNK));
  let acked = -1;
  // As far ahead as gets through in a couple of seconds, or on a slow link the
  // connection's own "are you there?" waits behind the file and it is dropped.
  let ahead = 2;
  const sentAt = [];
  let saved = false;
  let error = null;
  let wake = () => {};

  const off = addListener((msg) => {
    if (lineBroke(msg)) error = new Lost('Connection lost');
    else if (msg.id !== id) return;
    else if (msg.type === 'pf_upload_chunk_ack' && msg.index > acked) {
      ahead = Date.now() - sentAt[msg.index] < SLOW_MS ? Math.min(ahead + msg.index - acked, MAX_WINDOW) : Math.max(ahead >> 1, 1);
      acked = msg.index;
    }
    else if (msg.type === 'pf_upload_ok') saved = true;
    else if (msg.type === 'pf_error') error = new Error(msg.error || 'The phone refused the file');
    wake();
  });

  const cancel = () => { error = new Error('Cancelled'); wake(); };
  signal?.addEventListener('abort', cancel);

  const until = async (done) => {
    while (!done()) {
      if (error) throw error;
      let timer;
      const woken = await Promise.race([
        new Promise((r) => { wake = () => r(true); }),
        new Promise((r) => { timer = setTimeout(() => r(false), STALL_MS); }),
      ]);
      clearTimeout(timer);
      if (!woken) throw new Lost('The phone stopped responding');
    }
    if (error) throw error;
  };
  const put = (msg, bytes) => { if (!send(msg, bytes)) throw new Lost('Connection lost'); };

  try {
    if (signal?.aborted) throw new Error('Cancelled');
    put({ type: 'pf_upload_start', id, path, size: file.size, total });
    for (let i = 0; i < total; i++) {
      await until(() => i - acked <= ahead);
      const bytes = new Uint8Array(await file.slice(i * CHUNK, (i + 1) * CHUNK).arrayBuffer());
      sentAt[i] = Date.now();
      put({ type: 'pf_upload_chunk', id, index: i, total, done: i === total - 1 }, bytes);
      onProgress(Math.round(((acked + 1) / total) * 100));
    }
    await until(() => saved);
  } catch (e) {
    send({ type: 'pf_upload_cancel', id });
    throw e;
  } finally {
    off();
    signal?.removeEventListener('abort', cancel);
  }
}
