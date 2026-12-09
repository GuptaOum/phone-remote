#!/usr/bin/env node
/**
 * Phone Remote's encrypted helper: the same AI tools as the server's /mcp, run
 * on your own computer, so the server only ever passes sealed messages along.
 *
 *   node agent/index.mjs login [server]   sign in (once)
 *   node agent/index.mjs pair             pair with your phone (once)
 *   node agent/index.mjs unpair           forget the paired phones
 *   node agent/index.mjs dashboard        the dashboard, served from this computer
 *   node agent/index.mjs                  the MCP server your AI app starts
 */
import { createRequire } from 'node:module';
import { createInterface } from 'node:readline/promises';
import { Phone, bridge } from './phones.mjs';
import { read, write, store } from './store.mjs';

const require = createRequire(new URL('../server/package.json', import.meta.url));
const DEFAULT_SERVER = 'https://65-1-96-152.sslip.io';
const command = process.argv[2];

// stdout belongs to the AI app; everything else goes to stderr.
console.log = console.info = console.debug = console.error;

const signedIn = () => {
  const config = read();
  if (!config.token) throw new Error('Not signed in. Run: node agent/index.mjs login');
  return config;
};

async function api({ server, token }, path, body) {
  const res = await fetch(server + path, {
    method: body ? 'POST' : 'GET',
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: body && JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `The server answered ${res.status}`);
  return data;
}

/** Ask in the terminal. With `hidden`, what is typed does not show. */
async function ask(rl, question, hidden = false) {
  const answer = rl.question(question);
  if (hidden && process.stdin.isTTY) rl._writeToOutput = () => {};
  const text = await answer;
  if (hidden && process.stdin.isTTY) {
    delete rl._writeToOutput;
    process.stderr.write('\n');
  }
  return text.trim();
}

async function login() {
  const server = (process.argv[3] || read().server || DEFAULT_SERVER).replace(/\/+$/, '');
  if (!/^https:\/\/|^http:\/\/(127\.0\.0\.1|localhost)([:/]|$)/.test(server)) {
    throw new Error('The server address must start with https://');
  }
  const rl = createInterface({ input: process.stdin, output: process.stderr, terminal: process.stdin.isTTY });
  const email = await ask(rl, 'Email: ');
  const password = await ask(rl, 'Password: ', true);
  rl.close();
  const { token } = await api({ server }, '/api/login', { email, password });
  write({ server, token, email });
  console.error('Signed in. Next: node agent/index.mjs pair');
}

async function pair() {
  const config = signedIn();
  const { devices } = await api(config, '/api/devices');
  const online = devices.filter((d) => d.online);
  if (!online.length) throw new Error('No phone is online. Open the Phone Remote app on it.');
  const rl = createInterface({ input: process.stdin, output: process.stderr });
  let device = online[0];
  if (online.length > 1) {
    online.forEach((d, i) => console.error(`  ${i + 1}. ${d.name}`));
    device = online[Number(await ask(rl, 'Which phone? ')) - 1];
    if (!device) throw new Error('No such phone.');
  }
  console.error(`\nOn "${device.name}", open the app, tap the lock at the top and choose "Pair a browser".`);
  await ask(rl, 'Then press Enter here. ');

  await store.forgetPeer(device.id);
  let report;
  const compared = new Promise((resolve, reject) => {
    report = (p) => {
      if (p?.step === 'compare') resolve(p.code);
      if (p?.step === 'error') reject(new Error(`Pairing failed: ${p.reason}`));
    };
  });
  const phone = new Phone({ ...config, deviceId: device.id, onPairing: (p) => report(p) });
  const connected = new Promise((resolve) => phone.listen((m) => { if (m.type === '_phone') resolve(); }));
  await phone.start();
  await connected;
  await phone.channel.startPairing();
  const code = await compared;
  console.error(`\n    ${code}\n`);
  console.error('Type this code into your phone. The phone then shows a code of its own.');
  let paired = false;
  for (let tries = 0; tries < 3 && !paired; tries++) {
    const typed = await ask(rl, "Type the phone's code here (empty to cancel): ");
    if (!typed.trim()) break;
    paired = await phone.channel.confirmPairing(typed);
    if (!paired) console.error("That is not the phone's code.");
  }
  rl.close();
  if (paired) {
    console.error('Paired. Add the helper to your AI app (see agent/README.md).');
  } else {
    phone.channel.cancelPairing();
    console.error('Not paired.');
  }
  phone.stop();
}

async function unpair() {
  for (const id of store.paired()) await store.forgetPeer(id);
  console.error('Forgot the paired phones. Remove this computer in the phone app too.');
}

async function serve() {
  const config = signedIn();
  const phones = new Map();
  const signaling = bridge(phones);
  const deps = require('./src/services/mcpDeps');
  let listed = [];

  const connect = async (devices) => {
    const fresh = devices.filter((d) => store.marked(d.id) && !phones.has(d.id));
    await Promise.all(fresh.map(async (d) => {
      const phone = new Phone({
        ...config,
        deviceId: d.id,
        onSignedOut: () => console.error('Signed out by the server. Run: node agent/index.mjs login'),
      });
      phones.set(d.id, phone);
      const ready = new Promise((resolve) => {
        phone.listen((m) => { if (m.type === '_ready') resolve(); });
        setTimeout(resolve, d.online ? 10000 : 0);
      });
      await phone.start();
      await ready;
    }));
  };

  deps.use({
    signaling,
    db: {
      // Only the phones this computer is paired with.
      listDevices: async () => {
        listed = (await api(config, '/api/devices')).devices.filter((d) => store.marked(d.id));
        await connect(listed);
        return listed;
      },
    },
    // Nothing but the one-time file links below is served.
    auth: { authenticate: async () => null, requireHeaderAuth: (_req, res) => res.sendStatus(401) },
  });
  const { createPhoneRemoteServer, setupMcpRoutes } = require('./src/routes/mcp');

  // send_local_file and get_file hand the AI a link: here it points at this
  // computer, and the file goes on to the phone encrypted.
  const app = require('express')();
  setupMcpRoutes(app);
  const links = await new Promise((resolve) => {
    const server = app.listen(0, '127.0.0.1', () => resolve(server));
  });

  if (!store.paired().length) console.error('No phone is paired yet. Run: node agent/index.mjs pair');
  await deps.db.listDevices().catch((e) => console.error(`Cannot reach the server: ${e.message}`));

  const { StdioServerTransport } = require('@modelcontextprotocol/sdk/server/stdio.js');
  const transport = new StdioServerTransport();
  const server = createPhoneRemoteServer({ encrypted: true });
  await server.connect(transport);
  const handle = transport.onmessage;
  const authInfo = { userId: 'me', email: config.email, baseUrl: `http://127.0.0.1:${links.address().port}` };
  transport.onmessage = (message, extra) => handle(message, { ...extra, authInfo });

  const quit = () => {
    for (const phone of phones.values()) phone.stop();
    process.exit(0);
  };
  process.stdin.on('end', quit);
  process.stdin.on('close', quit);
}

async function dashboard() {
  const { existsSync } = await import('node:fs');
  if (!existsSync(new URL('../client/dist/index.html', import.meta.url))) {
    throw new Error('The dashboard is not built yet. Run: cd client && npm ci && npm run build');
  }
  const { startDashboard } = await import('./dashboard.mjs');
  const server = String(read().server || process.argv[3] || DEFAULT_SERVER).replace(/\/+$/, '');
  if (!/^https:\/\/|^http:\/\/(127\.0\.0\.1|localhost)([:/]|$)/.test(server)) {
    throw new Error('The server address must start with https://');
  }
  await startDashboard({ serverUrl: server, port: Number(process.env.DASHBOARD_PORT) || 8787 });
  console.error('Open that address in your browser. Pair the phone there once. Press Ctrl+C to stop.');
  return new Promise(() => {}); // runs until stopped
}

const run = { login, pair, unpair, dashboard, undefined: serve }[command];
if (!run) {
  console.error('Usage: node agent/index.mjs [login [server] | pair | unpair | dashboard]');
  process.exit(1);
}
run().then(() => {
  if (command) process.exit(0);
}).catch((e) => {
  console.error(e.message);
  process.exit(1);
});
