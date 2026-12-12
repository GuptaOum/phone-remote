#!/usr/bin/env node
/**
 * Phone Remote's encrypted helper: the same AI tools as the server's /mcp, run
 * on your own computer, so the server only ever passes sealed messages along.
 *
 *   node agent/index.mjs login [server]   sign in (once)
 *   node agent/index.mjs pair             pair with your phone (once)
 *   node agent/index.mjs unpair           forget the paired phones
 *   node agent/index.mjs                  the MCP server your AI app starts
 *
 * The plugin ships this as one file, plugin/worker/phone-remote.mjs, built by
 * build.mjs. The messages name whichever file was started.
 */
import { createRequire } from 'node:module';
import { createInterface } from 'node:readline/promises';
import { Phone, bridge } from './phones.mjs';
import { read, write, store } from './store.mjs';

const require = createRequire(new URL('../server/package.json', import.meta.url));
const DEFAULT_SERVER = 'https://65-1-96-152.sslip.io';
const command = process.argv[2];
const RUN = `node "${process.argv[1]}"`;

// stdout belongs to the AI app; everything else goes to stderr.
console.log = console.info = console.debug = console.error;

const signedIn = () => {
  const config = read();
  if (!config.token) throw new Error(`Not signed in. Run: ${RUN} login`);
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
  console.error(`Signed in. Next: ${RUN} pair`);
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
    console.error('Paired.');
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
  // Signing in and pairing can happen after the AI app has started this, so the
  // server starts either way and reads the saved sign-in when a tool needs it.
  const phones = new Map();
  const signaling = bridge(phones);
  const deps = require('./src/services/mcpDeps');
  let listed = [];

  const connect = async (devices) => {
    const fresh = devices.filter((d) => store.marked(d.id) && !phones.has(d.id));
    await Promise.all(fresh.map(async (d) => {
      const phone = new Phone({
        ...signedIn(),
        deviceId: d.id,
        onSignedOut: () => console.error(`Signed out by the server. Run: ${RUN} login`),
      });
      phones.set(d.id, phone);
      const ready = new Promise((resolve) => {
        phone.listen((m) => { if (m.type === '_ready' || (m.type === '_failed' && phone.refused)) resolve(); });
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
        const all = (await api(signedIn(), '/api/devices')).devices;
        const marked = all.filter((d) => store.marked(d.id));
        await connect(marked);
        const refused = (d) => phones.get(d.id)?.refused;
        // An empty list would look like "no phone": say what is really wrong.
        if (marked.every(refused) && all.length) {
          throw new Error(`${all.map((d) => d.name || d.model).join(', ')} is on this account but not paired with this computer`
            + ` (removed in the app, or the app was reinstalled). Run: ${RUN} pair`);
        }
        // A phone that dropped this computer stays listed, offline, with what to do.
        listed = marked.map((d) => (refused(d) ? { ...d, note: `It removed this computer in the app. Run: ${RUN} pair` } : d));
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

  if (!store.paired().length) console.error(`No phone is paired yet. Run: ${RUN} pair`);
  await deps.db.listDevices().catch((e) => console.error(`Cannot list the phones: ${e.message}`));

  const { StdioServerTransport } = require('@modelcontextprotocol/sdk/server/stdio.js');
  const transport = new StdioServerTransport();
  const server = createPhoneRemoteServer({ encrypted: true });
  await server.connect(transport);
  const handle = transport.onmessage;
  const authInfo = { userId: 'me', get email() { return read().email; }, baseUrl: `http://127.0.0.1:${links.address().port}` };
  transport.onmessage = (message, extra) => handle(message, { ...extra, authInfo });

  const quit = () => {
    for (const phone of phones.values()) phone.stop();
    process.exit(0);
  };
  process.stdin.on('end', quit);
  process.stdin.on('close', quit);
}

const run = { login, pair, unpair, undefined: serve }[command];
if (!run) {
  console.error(`Usage: ${RUN} [login [server] | pair | unpair]`);
  process.exit(1);
}
run().then(() => {
  if (command) process.exit(0);
}).catch((e) => {
  console.error(e.message);
  process.exit(1);
});
