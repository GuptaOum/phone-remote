import { randomId } from './crypto.js';

const CHUNK = 64 * 1024;
const WINDOW = 8;          // chunks sent ahead of the phone's acks
const STALL_MS = 30000;

/**
 * Send a file to the phone over the encrypted line. The server only relays
 * small sealed chunks, so it neither sees the file nor holds it in memory.
 */
export async function uploadSealed({ file, path, send, addListener, onProgress }) {
  const id = `up-${randomId()}`;
  const total = Math.max(1, Math.ceil(file.size / CHUNK));
  let acked = -1;
  let saved = false;
  let error = null;
  let wake = () => {};

  const off = addListener((msg) => {
    if (msg.type === '_ws_closed' || msg.type === 'phone_disconnected') error = new Error('Connection lost');
    else if (msg.id !== id) return;
    else if (msg.type === 'pf_upload_chunk_ack') acked = Math.max(acked, msg.index);
    else if (msg.type === 'pf_upload_ok') saved = true;
    else if (msg.type === 'pf_error') error = new Error(msg.error || 'The phone refused the file');
    wake();
  });

  const until = async (done) => {
    while (!done()) {
      if (error) throw error;
      let timer;
      const woken = await Promise.race([
        new Promise((r) => { wake = () => r(true); }),
        new Promise((r) => { timer = setTimeout(() => r(false), STALL_MS); }),
      ]);
      clearTimeout(timer);
      if (!woken) throw new Error('The phone stopped responding');
    }
    if (error) throw error;
  };
  const put = (msg, bytes) => { if (!send(msg, bytes)) throw new Error('Connection lost'); };

  try {
    put({ type: 'pf_upload_start', id, path, size: file.size, total });
    for (let i = 0; i < total; i++) {
      await until(() => i - acked <= WINDOW);
      const bytes = new Uint8Array(await file.slice(i * CHUNK, (i + 1) * CHUNK).arrayBuffer());
      put({ type: 'pf_upload_chunk', id, index: i, total, done: i === total - 1 }, bytes);
      onProgress(Math.round(((acked + 1) / total) * 100));
    }
    await until(() => saved);
  } catch (e) {
    send({ type: 'pf_upload_cancel', id });
    throw e;
  } finally {
    off();
  }
}
