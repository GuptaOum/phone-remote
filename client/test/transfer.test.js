import test from 'node:test';
import assert from 'node:assert/strict';
import { downloadFile, retrying, Lost } from '../src/e2e/transfer.js';
import { uploadSealed } from '../src/e2e/upload.js';

/** A phone that only sends what the test tells it to. */
function line() {
  const listeners = new Set();
  const sent = [];
  return {
    sent,
    listeners,
    send: (msg) => { sent.push(msg); return true; },
    addListener: (fn) => { listeners.add(fn); return () => listeners.delete(fn); },
    say: (msg) => [...listeners].forEach((fn) => fn(msg)),
  };
}

const chunk = (id, index, total, text) => ({
  type: 'pf_chunk', id, index, total, done: index === total - 1, bytes: new TextEncoder().encode(text),
});

test('a download puts the pieces together', async () => {
  const l = line();
  const progress = [];
  const file = downloadFile({ id: 'a', path: '/x', send: l.send, addListener: l.addListener, onProgress: (p) => progress.push(p) });
  l.say(chunk('a', 0, 2, 'hel'));
  l.say(chunk('a', 1, 2, 'lo'));
  assert.equal(await (await file).text(), 'hello');
  assert.deepEqual(progress, [50, 100]);
  assert.equal(l.listeners.size, 0);
});

// The phone switched networks: the server announces the new connection but
// never reported the old one gone. The download used to sit at its percentage.
for (const type of ['phone_connected', 'phone_disconnected', '_ws_closed']) {
  test(`a download fails on ${type}`, async () => {
    const l = line();
    const file = downloadFile({ id: 'a', path: '/x', send: l.send, addListener: l.addListener });
    l.say(chunk('a', 0, 2, 'hel'));
    l.say({ type });
    await assert.rejects(file, Lost);
    assert.deepEqual(l.sent.at(-1), { type: 'pf_download_cancel', id: 'a' });
    assert.equal(l.listeners.size, 0);
  });
}

test('a download that goes silent fails', async () => {
  const l = line();
  const file = downloadFile({ id: 'a', path: '/x', send: l.send, addListener: l.addListener, stallMs: 20 });
  l.say(chunk('a', 0, 2, 'hel'));
  await assert.rejects(file, /stopped responding/);
});

test('Cancel stops a download and tells the phone', async () => {
  const l = line();
  const stop = new AbortController();
  const file = downloadFile({ id: 'a', path: '/x', send: l.send, addListener: l.addListener, signal: stop.signal });
  l.say(chunk('a', 0, 2, 'hel'));
  stop.abort();
  await assert.rejects(file, /Cancelled/);
  assert.deepEqual(l.sent.at(-1), { type: 'pf_download_cancel', id: 'a' });
  assert.equal(l.listeners.size, 0);
});

test('Cancel stops an upload and tells the phone', async () => {
  const l = line();
  const stop = new AbortController();
  const file = new Blob([new Uint8Array(2 * 1024 * 1024)]); // more than goes out unanswered
  const upload = uploadSealed({ file, path: '/x', send: l.send, addListener: l.addListener, onProgress: () => {}, signal: stop.signal });
  await new Promise((r) => setTimeout(r, 50));
  stop.abort();
  await assert.rejects(upload, (e) => e.message === 'Cancelled' && !(e instanceof Lost)); // not retried
  assert.equal(l.sent.at(-1).type, 'pf_upload_cancel');
  assert.ok(l.sent.length < 15);
  assert.equal(l.listeners.size, 0);
});

test('a download carries on where it stopped', async () => {
  const l = line();
  const parts = [];
  const get = (id) => downloadFile({ id, path: '/x', parts, send: l.send, addListener: l.addListener });
  const first = get('a');
  l.say(chunk('a', 0, 3, 'one '));
  l.say({ type: '_ws_closed' });
  await assert.rejects(first, Lost);
  assert.equal(l.sent[0].from, undefined);

  const second = get('b');
  assert.equal(l.sent.at(-1).from, 1);
  l.say(chunk('b', 1, 3, 'two '));
  l.say(chunk('b', 2, 3, 'three'));
  assert.equal(await (await second).text(), 'one two three');
});

test('a file that changed in between is fetched afresh', async () => {
  const l = line();
  const parts = [new Uint8Array(1)];
  parts.total = 3;
  const file = downloadFile({ id: 'a', path: '/x', parts, send: l.send, addListener: l.addListener });
  l.say(chunk('a', 1, 4, 'new'));
  await assert.rejects(file, /changed/);
  assert.equal(parts.length, 0);
});

test('tries that get further do not use up the retries', async () => {
  let got = 0;
  const result = await retrying(async () => {
    if (++got < 6) throw new Lost('again');
    return 'done';
  }, { isOnline: () => true, onWaiting: () => {}, reached: () => got, retries: 1, pollMs: 1 });
  assert.equal(result, 'done');
});

test('a lost transfer runs again once the phone is back', async () => {
  let runs = 0;
  let online = false;
  let waited = 0;
  const result = await retrying(async () => {
    if (++runs === 1) throw new Lost('Connection lost');
    assert.ok(online);
    return 'done';
  }, { isOnline: () => online, onWaiting: () => { waited++; setTimeout(() => { online = true; }, 30); }, pollMs: 5 });
  assert.equal(result, 'done');
  assert.equal(runs, 2);
  assert.equal(waited, 1);
});

test('it gives up when the phone stays away, or says no', async () => {
  const lost = async () => { throw new Lost('Connection lost'); };
  await assert.rejects(retrying(lost, { isOnline: () => false, onWaiting: () => {}, waitMs: 30, pollMs: 5 }), /did not come back/);

  let runs = 0;
  await assert.rejects(retrying(async () => { runs++; throw new Error('No space left'); }, { isOnline: () => true, onWaiting: () => {} }), /No space/);
  assert.equal(runs, 1);

  runs = 0;
  await assert.rejects(retrying(async () => { runs++; throw new Lost('again'); }, { isOnline: () => true, onWaiting: () => {}, retries: 2, pollMs: 1 }), /again/);
  assert.equal(runs, 3);
});
