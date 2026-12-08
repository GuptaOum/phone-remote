import { randomId } from './crypto.js';

export const STALL_MS = 30000; // nothing from the phone for this long: it is not coming

/** The line to the phone broke. Worth running the transfer again. */
export class Lost extends Error {}

/**
 * Does this message mean a running transfer can no longer finish? A phone that
 * switches networks reconnects without ever being reported gone, so a new
 * `phone_connected` counts too: the transfer belonged to the old connection.
 */
export const lineBroke = ({ type }) =>
  type === '_ws_closed' || type === 'phone_disconnected' || type === 'phone_connected';

/**
 * Fetch a file from the phone. Fails rather than waiting at a percentage.
 * Give the same `parts` again to carry on where an earlier try stopped.
 */
export function downloadFile({
  id = `dl-${randomId()}`, path, parts = [], send, addListener, onProgress = () => {}, signal, stallMs = STALL_MS,
}) {
  return new Promise((resolve, reject) => {
    let from = 0;
    while (parts[from]) from++;
    let timer;
    let off = () => {};
    const end = (error, blob) => {
      clearTimeout(timer);
      off();
      signal?.removeEventListener('abort', cancel);
      if (!error) return resolve(blob);
      send({ type: 'pf_download_cancel', id }); // the phone may still be sending
      reject(error);
    };
    const cancel = () => end(new Error('Cancelled'));
    const wait = () => {
      clearTimeout(timer);
      timer = setTimeout(() => end(new Lost('The phone stopped responding')), stallMs);
    };

    off = addListener((msg) => {
      if (lineBroke(msg)) return end(new Lost('Connection lost'));
      if (msg.id !== id) return;
      if (msg.type === 'pf_error') {
        const Kind = /stalled/.test(msg.error) ? Lost : Error; // the phone gave up waiting for us
        return end(new Kind(msg.error || 'The phone could not send the file'));
      }
      if (msg.type !== 'pf_chunk') return;
      parts[msg.index] = msg.bytes || Uint8Array.from(atob(msg.data), (c) => c.charCodeAt(0));
      const total = msg.total || 1;
      if (parts.total && parts.total !== total) { // half old and half new would be a broken file
        parts.length = 0;
        delete parts.total;
        return end(new Lost('The file changed on the phone'));
      }
      parts.total = total;
      onProgress(Math.round(((msg.index + 1) / total) * 100));
      if (!msg.done) return wait();
      // A lost piece would save a broken file without saying so.
      for (let i = 0; i < total; i++) if (!parts[i]) return end(new Lost('Part of the file was lost on the way'));
      end(null, new Blob(parts));
    });
    signal?.addEventListener('abort', cancel);
    if (signal?.aborted) return cancel();
    wait();
    if (!send({ type: 'pf_download', path, id, ...(from && { from }) })) end(new Lost('Connection lost'));
  });
}

/**
 * Run a transfer, and run it again when the connection is lost. `reached` says
 * how far it has got, for one that carries on instead of starting over.
 */
export async function retrying(run, {
  isOnline, onWaiting, signal, reached = () => 0, retries = 5, waitMs = 120000, pollMs = 1000,
}) {
  let furthest = 0;
  for (let attempt = 0; ; attempt++) {
    try {
      return await run();
    } catch (e) {
      if (reached() > furthest) { // it is getting there: keep going
        furthest = reached();
        attempt = 0;
      }
      if (!(e instanceof Lost) || attempt >= retries || signal?.aborted) throw e;
      onWaiting();
      const deadline = Date.now() + waitMs;
      do {
        await new Promise((r) => setTimeout(r, pollMs));
        if (signal?.aborted) throw e;
        if (Date.now() > deadline) throw new Error('Connection lost, and the phone did not come back');
      } while (!isOnline());
    }
  }
}
