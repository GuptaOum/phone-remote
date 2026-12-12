/**
 * Smoke test and timing: the server's /mcp link against the encrypted helper,
 * with a real server and a pretend phone.
 *
 *   node agent/smoke.mjs            DELAY_MS=50 adds a 50 ms round trip
 *                                   between the AI's computer and the server
 */
import { createRequire } from 'node:module';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import net from 'node:net';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { SimPhone } from '../client/test/simPhone.js';

const require = createRequire(new URL('../server/package.json', import.meta.url));
const WebSocket = require('ws');
const sharp = require('sharp');

const DELAY_MS = Number(process.env.DELAY_MS || 0);
const RUNS = Number(process.env.RUNS || 15);
const SERVER_PORT = 23481;
const PROXY_PORT = 23482;
const direct = `http://127.0.0.1:${SERVER_PORT}`;
const far = `http://127.0.0.1:${PROXY_PORT}`; // as seen from the AI's computer
const root = fileURLToPath(new URL('..', import.meta.url));
const tmp = mkdtempSync(join(tmpdir(), 'smoke-'));
const children = [];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (what, ok, ms = 20000) => {
  const end = Date.now() + ms;
  while (!(await ok())) {
    if (Date.now() > end) throw new Error(`Timed out waiting for ${what}`);
    await sleep(50);
  }
};

// ── The server, and a delay in front of it ──────────────────────────────────
const serverProc = spawn('node', ['src/index.js'], {
  cwd: join(root, 'server'),
  env: {
    ...process.env, PORT: SERVER_PORT, DATABASE_URL: '', SQLITE_PATH: join(tmp, 'db'), FILE_DIR: join(tmp, 'files'),
    JWT_SECRET: 'smoke-test-secret-not-real-0123456789', MIN_FREE_MB: '0', PUBLIC_URL: far,
  },
  stdio: ['ignore', 'pipe', 'pipe'],
});
children.push(serverProc);
let serverLog = '';
serverProc.stdout.on('data', (d) => { serverLog += d; });
serverProc.stderr.on('data', (d) => { serverLog += d; });

const later = (from, to) => {
  from.on('data', (d) => setTimeout(() => to.writable && to.write(d), DELAY_MS / 2));
  from.on('end', () => setTimeout(() => to.end(), DELAY_MS / 2));
  from.on('error', () => to.destroy());
};
const proxy = net.createServer((a) => {
  const b = net.connect(SERVER_PORT, '127.0.0.1');
  later(a, b);
  later(b, a);
});
await new Promise((r) => proxy.listen(PROXY_PORT, '127.0.0.1', r));
await until('the server', () => fetch(`${direct}/api/devices`).then(() => true, () => false));

const creds = { email: 'smoke@example.com', password: 'local-test-only-1' };
const post = (path, body) => fetch(direct + path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
await post('/api/register', creds);
const { token } = await (await post('/api/login', creds)).json();

// ── The pretend phone ───────────────────────────────────────────────────────
const DEVICE = 'smoke-phone';
const ROOT = '/storage/emulated/0';
const picture = await sharp({ create: { width: 1080, height: 2400, channels: 3, background: '#888', noise: { type: 'gaussian', mean: 128, sigma: 14 } } })
  .jpeg({ quality: 55 }).toBuffer();
const bigFile = Buffer.alloc(2 * 1024 * 1024).map((_, i) => (i * 31) % 251);
const received = new Map(); // path -> bytes uploaded to the phone
const uploads = new Map();
const plainCommands = []; // commands that reached the phone unencrypted
let clipboard = 'nothing yet';
let flashes = 0;
// A pretend WhatsApp Business chat, for send_message.
let chat = null; // { box, ignoreTaps }
let chatMode = 'normal'; // normal | noPrefill | ignoreFirstTap | neverSends | noSend
const chatSent = [];
let privateMode = false;
let dropAtChunk = -1; // the phone loses its network when this piece of an upload arrives
let dropAtPiece = -1; // the same, when it is about to send this piece of a download
let dropSilently = false; // a network switch: the old connection is left hanging
let askedFrom = [];
const CAPS = ['control_ack', 'device_status', 'ui_tree', 'clipboard', 'set_clipboard', 'open_url', 'open_url_package', 'pinch', 'e2e1'];
const location = { type: 'location', lat: 12.5, lng: 77.5, accuracy: 10, altitude: 900, timestamp: Date.now() };
const nodes = Array.from({ length: 60 }, (_, i) => ({ text: `Row number ${i}`, cls: 'TextView', x: 0.5, y: (i + 1) / 62, clickable: true }));

let phoneSocket;
let sim;
let sealing = Promise.resolve();
const raw = (obj) => phoneSocket.send(JSON.stringify(obj));

async function command(m, bytes, sealed) {
  const reply = (obj, data) => {
    if (!sealed) return raw(data ? { ...obj, data: data.toString('base64') } : obj);
    sealing = sealing.then(() => sim.seal(obj, data)); // counters must go out in order
    return sealing;
  };
  const answer = (type, rest) => reply({ type, id: m.id, ok: true, ...rest });
  switch (m.type) {
    case 'hi': reply({ type: 'caps', caps: CAPS }); return reply(location);
    case 'device_status': return answer('device_status_result', { battery: 80, screenOn: true, accessibilityEnabled: true, notificationAccess: true, network: 'wifi', screenW: 1080, screenH: 2400, model: 'Pretend', androidSdk: 34, language: 'en' });
    case 'ui_tree':
      if (chat) {
        const SEND = { x: 0.907, y: 0.909 };
        return answer('ui_tree_result', {
          package: 'com.whatsapp.w4b',
          nodes: [
            { desc: 'Back', cls: 'Button', x: 0.07, y: 0.085, f: 'c' },
            { text: 'Pretend contact', x: 0.32, y: 0.083, f: 'c' },
            ...chatSent.map((t, i) => ({ text: t, x: 0.6, y: 0.3 + i * 0.05 })),
            { text: chat.box || 'Message', cls: 'EditText', x: 0.42, y: 0.91, f: 'cef' },
            ...(chat.box && chatMode !== 'noSend' ? [{ desc: 'Send', cls: 'ImageButton', ...SEND, f: 'c' }] : []),
          ],
        });
      }
      return answer('ui_tree_result', { package: 'com.example', nodes });
    case 'open_url': {
      const link = /wa\.me\/(\d+)\?text=(.*)$/.exec(m.url || '');
      if (!link || m.package !== 'com.whatsapp.w4b') return answer('open_url_result', { ok: false, error: 'not a chat link' });
      chat = { box: chatMode === 'noPrefill' ? '' : decodeURIComponent(link[2]), ignoreTaps: chatMode === 'ignoreFirstTap' ? 1 : chatMode === 'neverSends' ? Infinity : 0 };
      return answer('open_url_result', {});
    }
    case 'control':
      if (chat && m.action === 'paste') chat.box = m.value;
      if (chat && m.action === 'tap' && Math.abs(m.x - 0.907) < 0.05 && Math.abs(m.y - 0.909) < 0.05 && chat.box) {
        if (chat.ignoreTaps > 0) chat.ignoreTaps -= 1;
        else { chatSent.push(chat.box); chat.box = ''; }
      }
      return answer('control_ack', { action: m.action });
    case 'clipboard': return answer('clipboard_result', { kind: 'text', text: clipboard });
    case 'set_clipboard': clipboard = m.text; return answer('set_clipboard_result', {});
    case 'pf_list': return reply({ type: 'pf_list_result', id: m.id, path: m.path, entries: Array.from({ length: 40 }, (_, i) => ({ name: `file-${i}.txt`, path: `${m.path}/file-${i}.txt`, type: 'file', size: 100 + i, modified: Date.now() })) });
    case 'flash': flashes += 1; return undefined;
    case 'screenshot':
      if (sealed) return reply({ type: 'screenshot_result' }, picture);
      return phoneSocket.send(Buffer.concat([Buffer.from([3]), picture]));
    case 'pf_download': {
      const n = 64 * 1024;
      const total = Math.ceil(bigFile.length / n);
      askedFrom.push(m.from || 0);
      for (let i = m.from || 0; i < total; i++) {
        if (i === dropAtPiece) {
          dropAtPiece = -1;
          await sealing;
          await sleep(200); // let the earlier ones arrive
          if (dropSilently) openPhone();
          else {
            phoneSocket.terminate();
            setTimeout(openPhone, 1500);
          }
          return undefined;
        }
        reply({ type: 'pf_chunk', id: m.id, index: i, total, done: i === total - 1 }, bigFile.subarray(i * n, (i + 1) * n));
      }
      return undefined;
    }
    case 'pf_upload_start': uploads.set(m.id, { path: m.path, parts: [] }); return undefined;
    case 'pf_upload_chunk': {
      const u = uploads.get(m.id);
      if (m.index === dropAtChunk) {
        dropAtChunk = -1;
        phoneSocket.terminate();
        setTimeout(openPhone, 1500);
        return undefined;
      }
      u.parts[m.index] = sealed ? Buffer.from(bytes) : Buffer.from(m.data, 'base64');
      reply({ type: 'pf_upload_chunk_ack', id: m.id, index: m.index });
      if (m.done) {
        received.set(u.path, Buffer.concat(u.parts));
        reply({ type: 'pf_upload_ok', id: m.id, path: u.path });
      }
      return undefined;
    }
    default: return undefined;
  }
}

async function openPhone() {
  phoneSocket = new WebSocket(`ws://127.0.0.1:${SERVER_PORT}`);
  await new Promise((r) => phoneSocket.on('open', r));
  phoneSocket.on('message', (data, isBinary) => {
    if (isBinary) return;
    const m = JSON.parse(data);
    if (m.type === 'auth_ok') {
      raw({ type: 'register', role: 'phone', agent: 'service', deviceId: DEVICE, deviceName: 'Pretend phone', screenW: 1080, screenH: 2400, model: 'Pretend', caps: CAPS, privateMode });
      setTimeout(() => raw(location), 200);
    } else if (m.type === 'e2e' || m.type === 'e2e_hs') sim.receive(m);
    else if (/^(ui_tree|device_status|control|screenshot|pf_list|pf_download|pf_upload|clipboard|set_clipboard|open_url)/.test(m.type) && m.type !== 'pf_download_cancel') {
      plainCommands.push(m.type);
      if (!privateMode) command(m, null, false);
    }
  });
  raw({ type: 'auth', token });
  await until('the phone to register', async () => (await (await fetch(`${direct}/api/devices`, { headers: { authorization: `Bearer ${token}` } })).json()).devices.some((d) => d.online));
}
sim = await new SimPhone(DEVICE, raw).init();
sim.onSealed = (obj, bytes) => command(obj, bytes, true);
await openPhone();

// ── The helper: sign in and pair, as a person would ─────────────────────────
const home = join(tmp, 'helper');
const helper = (args) => {
  const p = spawn('node', [process.env.HELPER || join(root, 'agent', 'index.mjs'), ...args], { env: { ...process.env, PHONE_REMOTE_HOME: home } });
  children.push(p);
  p.err = '';
  p.stderr.on('data', (d) => { p.err += d; });
  p.exit = new Promise((r) => p.on('exit', r));
  p.answer = async (prompt, text) => {
    await until(`"${prompt}" (helper said: ${p.err})`, () => p.err.includes(prompt));
    p.stdin.write(`${text}\n`);
  };
  return p;
};

const signIn = helper(['login', far]);
await signIn.answer('Email:', creds.email);
await signIn.answer('Password:', creds.password);
assert.equal(await signIn.exit, 0, signIn.err);

sim.pairing = true;
const pairing = helper(['pair']);
await pairing.answer('Then press Enter', '');
await until('the pairing code', () => sim.code && /\b\d{6}\b/.test(pairing.err));
assert.equal(pairing.err.match(/\b(\d{6})\b/)[1], sim.code, 'both sides show the same code');
await sim.confirm();
await pairing.answer("phone's code here", sim.confirmCode);
assert.equal(await pairing.exit, 0, pairing.err);

// ── Two AI clients ──────────────────────────────────────────────────────────
let rpcId = 0;
const rpc = (method, params) => ({ jsonrpc: '2.0', id: ++rpcId, method, params });

const link = async (name, args) => {
  const res = await fetch(`${far}/mcp`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: `Bearer ${token}` },
    body: JSON.stringify(rpc('tools/call', { name, arguments: args })),
  });
  return (await res.json()).result;
};

const mcp = helper([]);
const waiting = new Map();
let buffered = '';
mcp.stdout.on('data', (d) => {
  buffered += d;
  let at;
  while ((at = buffered.indexOf('\n')) >= 0) {
    const msg = JSON.parse(buffered.slice(0, at)); // anything else on stdout would break an AI app
    buffered = buffered.slice(at + 1);
    waiting.get(msg.id)?.(msg);
  }
});
const stdio = (method, params) => new Promise((resolve) => {
  const m = rpc(method, params);
  waiting.set(m.id, resolve);
  mcp.stdin.write(`${JSON.stringify(m)}\n`);
});
await stdio('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'smoke', version: '1' } });
mcp.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
const encrypted = async (name, args) => (await stdio('tools/call', { name, arguments: args })).result;

const text = (r) => (r.content || []).map((c) => c.text || '').join('\n');
const d = { deviceId: DEVICE };
const TASKS = [
  ['Read device status', 'get_device_status', d, (r) => assert.match(text(r), /80%/)],
  ['Tap', 'tap', { ...d, x: 0.5, y: 0.5, tree: false }, (r) => assert.match(text(r), /Tapped/)],
  ['Pinch to zoom', 'zoom', { ...d, direction: 'in', tree: false }, (r) => assert.match(text(r), /Zoomed in/)],
  ['Read the screen', 'get_ui_tree', d, (r) => assert.match(text(r), /Row number 5/)],
  ['Tap, then read screen', 'tap', { ...d, x: 0.5, y: 0.5, tree: true }, (r) => assert.match(text(r), /Row number 5/)],
  ['List files', 'list_files', { ...d, path: ROOT }, (r) => assert.match(text(r), /file-3\.txt/)],
  [`Screenshot (${Math.round(picture.length / 1024)} KB from phone)`, 'take_screenshot', d, (r) => assert.ok(r.content.some((c) => c.type === 'image'))],
];

async function checks(call) {
  assert.match(text(await call('list_devices', {})), /Pretend phone/);
  for (const [, name, args, check] of TASKS) {
    const r = await call(name, args);
    assert.ok(!r.isError, `${name}: ${text(r)}`);
    check(r);
  }
  await call('set_clipboard', { ...d, text: 'secret words' });
  assert.match(text(await call('get_clipboard', d)), /secret words/);
  assert.match(text(await call('get_location', d)), /12\.5/);
}

/** get_file and send_local_file, with the one-time links they hand out. */
async function files(call, name) {
  let started = performance.now();
  const got = JSON.parse(text(await call('get_file', { ...d, path: `${ROOT}/Download/big.bin` })));
  const body = Buffer.from(await (await fetch(got.download_url)).arrayBuffer());
  const down = performance.now() - started;
  assert.ok(body.equals(bigFile), 'the downloaded file matches');
  started = performance.now();
  const link2 = JSON.parse(text(await call('send_local_file', { ...d, name: `${name}.bin` })));
  const sent = await fetch(link2.upload_url, { method: 'POST', headers: { 'content-type': 'application/octet-stream' }, body: bigFile });
  assert.ok(sent.ok, await sent.text());
  const up = performance.now() - started;
  assert.ok(received.get(`${ROOT}/Download/${name}.bin`)?.equals(bigFile), 'the uploaded file matches');
  return { down, up, downloadUrl: got.download_url };
}

const median = async (fn) => {
  const times = [];
  for (let i = 0; i < RUNS; i++) {
    const started = performance.now();
    await fn();
    times.push(performance.now() - started);
  }
  return times.sort((a, b) => a - b)[Math.floor(times.length / 2)];
};

try {
  await checks(link);
  console.log('ok  link: all tools work');
  plainCommands.length = 0;
  await checks(encrypted);
  assert.deepEqual(plainCommands, [], 'the helper never sends the phone a plain command');
  console.log('ok  helper: all tools work, nothing reached the phone unencrypted');

  const linkFiles = await files(link, 'by-link');
  plainCommands.length = 0;
  const helperFiles = await files(encrypted, 'by-helper');
  assert.deepEqual(plainCommands, []);
  assert.match(helperFiles.downloadUrl, /^http:\/\/127\.0\.0\.1:/, 'the file link stays on this computer');
  assert.ok(!serverLog.includes('secret words'));
  console.log('ok  helper: files go both ways intact');

  dropAtChunk = 5;
  const again = JSON.parse(text(await encrypted('send_local_file', { ...d, name: 'after-drop.bin' })));
  const resent = await fetch(again.upload_url, { method: 'POST', headers: { 'content-type': 'application/octet-stream' }, body: bigFile });
  assert.ok(resent.ok, await resent.text());
  assert.equal(dropAtChunk, -1, 'the connection did drop');
  assert.ok(received.get(`${ROOT}/Download/after-drop.bin`)?.equals(bigFile), 'the file sent again matches');
  assert.deepEqual(plainCommands, []);
  console.log('ok  helper: a send cut off by a dropped connection is sent again');

  for (const [name, call] of [['link', link], ['helper', encrypted]]) {
    for (dropSilently of [false, true]) {
      dropAtPiece = 9;
      askedFrom = [];
      const r = await call('get_file', { ...d, path: `${ROOT}/Download/big.bin` });
      assert.ok(!r.isError, `${name}: ${text(r)}`);
      const body = Buffer.from(await (await fetch(JSON.parse(text(r)).download_url)).arrayBuffer());
      assert.ok(body.equals(bigFile), 'the file fetched in two goes matches');
      assert.deepEqual(askedFrom, [0, 9], `${name}: the second go carried on where the first stopped`);
    }
    console.log(`ok  ${name}: a fetch cut off by a dropped connection carries on where it stopped`);
  }

  console.log(`\nTime in ms (median of ${RUNS}, ${DELAY_MS} ms round trip to the server)`);
  console.log('| Task | Link | Encrypted helper |\n|---|---|---|');
  for (const [label, name, args] of TASKS) {
    const a = await median(() => link(name, args));
    const b = await median(() => encrypted(name, args));
    console.log(`| ${label} | ${a.toFixed(0)} | ${b.toFixed(0)} |`);
  }
  console.log(`| Fetch a 2 MB file | ${linkFiles.down.toFixed(0)} | ${helperFiles.down.toFixed(0)} |`);
  console.log(`| Send a 2 MB file | ${linkFiles.up.toFixed(0)} | ${helperFiles.up.toFixed(0)} |`);

  // send_message says "sent" only when it has seen the text in the chat and the box empty.
  for (const [name, call] of [['link', link], ['helper', encrypted]]) {
    plainCommands.length = 0;
    const send = (mode, extra = {}) => {
      chatMode = mode;
      chatSent.length = 0;
      return call('send_message', { ...d, app: 'whatsapp_business', phone: '+91 95699-40885', text: `hello from ${name}`, ...extra });
    };
    for (const mode of ['normal', 'noPrefill', 'ignoreFirstTap']) {
      const r = await send(mode);
      assert.ok(!r.isError, `${name} ${mode}: ${text(r)}`);
      assert.match(text(r), /Confirmed.*box is empty/);
      assert.match(text(r), /Pretend contact/, 'the reply names the chat');
      assert.deepEqual(chatSent, [`hello from ${name}`], `${name} ${mode}: sent exactly once`);
    }
    const noButton = await send('noSend');
    assert.ok(noButton.isError && /no Send button/.test(text(noButton)), text(noButton));
    const stuck = await send('neverSends');
    assert.ok(stuck.isError && /still in the box/.test(text(stuck)), text(stuck));
    assert.deepEqual(chatSent, [], `${name}: a message that did not go is never reported as sent`);
    const wrongApp = await send('normal', { phone: '12' });
    assert.ok(wrongApp.isError && /digits only/.test(text(wrongApp)));
    if (name === 'helper') assert.deepEqual(plainCommands, [], 'send_message stays encrypted');
    console.log(`ok  ${name}: send_message confirms the text went, and never claims a send that did not`);
  }
  chat = null;

  // Private mode: the phone takes nothing that is not encrypted.
  privateMode = true;
  raw({ type: 'private_mode', on: true });
  await sleep(300);
  assert.match(text(await link('get_ui_tree', d)), /Private mode/);
  assert.match(text(await encrypted('get_ui_tree', d)), /Row number 5/);
  console.log('\nok  Private mode: the link is refused, the helper still works');

  assert.ok(!(await encrypted('flash_light', { ...d, count: 5 })).isError);
  await until('the flash', () => flashes === 1);
  // The helper is removed on the phone: say so, and never claim it worked.
  sim.peers.clear();
  sim.session = null;
  for (const [name, args] of [['flash_light', d], ['ring', d], ['get_device_status', d]]) {
    const r = await encrypted(name, args);
    assert.ok(r.isError, `${name} after removal: ${text(r)}`);
    assert.match(text(r), /pairing was removed.*(\.mjs"|@[\d.]+) pair/, `${name}: ${text(r)}`);
  }
  assert.match(text(await encrypted('list_devices', {})), /not paired with this computer/);
  assert.equal(flashes, 1, 'nothing reached the phone after removal');
  console.log('ok  helper: a removed pairing is reported, not claimed as done');

  // A reinstalled app has a new id: the helper must say so, not list nothing.
  const kept = JSON.parse(readFileSync(join(home, 'agent.json'), 'utf8'));
  writeFileSync(join(home, 'agent.json'), JSON.stringify({ ...kept, peers: {} }));
  const unpaired = await encrypted('list_devices', {});
  assert.ok(unpaired.isError);
  assert.match(text(unpaired), /not paired with this computer.*(\.mjs"|@[\d.]+) pair/);
  console.log('ok  helper: an unpaired phone is named, with what to run');
} catch (e) {
  console.error('\nFAILED:', e.message);
  console.error('--- helper ---\n', mcp.err.slice(-2000), '\n--- server ---\n', serverLog.slice(-1500));
  process.exitCode = 1;
} finally {
  mcp.stdin.end();
  phoneSocket.close();
  for (const p of children) p.kill();
  proxy.close();
  writeFileSync(join(tmp, 'done'), '');
  rmSync(tmp, { recursive: true, force: true });
  setTimeout(() => process.exit(), 500).unref();
}
