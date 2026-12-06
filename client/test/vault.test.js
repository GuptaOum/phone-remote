// Encrypted server storage: the browser's vault.js against the phone's own
// VaultCrypto.java (compiled here), plus what must be refused.
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import {
  Vault, createVault, openWithPassword, openWithRecovery, changePassword, importMaster, isLockedName, plainSize,
} from '../src/e2e/vault.js';
import { randomBytes, sameBytes } from '../src/e2e/crypto.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const src = path.join(here, '../../flutter_app/android/app/src/main/java/com/phoneremote');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'phr-vault-'));
execFileSync('javac', ['-nowarn', '-d', dir, path.join(src, 'E2eCrypto.java'), path.join(src, 'VaultCrypto.java'),
  path.join(here, 'VaultPeer.java')], { stdio: ['ignore', 'ignore', 'inherit'] });
const java = spawn('java', ['-cp', dir, 'VaultPeer'], { stdio: ['pipe', 'pipe', 'inherit'] });
const lines = readline.createInterface({ input: java.stdout })[Symbol.asyncIterator]();
async function phone(...words) {
  java.stdin.write(`${words.join(' ')}\n`);
  return (await lines.next()).value;
}
after(() => { java.kill(); fs.rmSync(dir, { recursive: true, force: true }); });

const b64 = (s) => Buffer.from(s).toString('base64');
const PASSWORD = 'correct horse — पासवर्ड';
const MB = 1024 * 1024;
let made, v;
const open = async (raw, id = made.vault.id) => new Vault(id, await importMaster(raw));
const bytesOf = async (blob) => new Uint8Array(await blob.arrayBuffer());
const unlockPhone = (vault, password) =>
  phone('unlock', vault.id, b64(password), vault.salt, vault.iterations, vault.key);

before(async () => {
  made = await createVault(PASSWORD);
  v = await open(await openWithPassword(made.vault, PASSWORD));
  assert.equal(await unlockPhone(made.vault, PASSWORD), 'ok');
});

test('nothing the server keeps contains the key, the password or the recovery code', () => {
  const kept = JSON.stringify(made.vault);
  assert.ok(!kept.includes(Buffer.from(made.master).toString('base64')));
  assert.ok(!kept.includes(made.recovery) && !kept.includes(PASSWORD));
});

test('only the right password or recovery code opens it', async () => {
  assert.ok(sameBytes(await openWithRecovery(made.vault, made.recovery), made.master));
  const typed = made.recovery.toLowerCase().replace(/-/g, ' ').replace(/0/g, 'o').replace(/1/g, 'l');
  assert.ok(sameBytes(await openWithRecovery(made.vault, typed), made.master), 'as a person might type it');
  await assert.rejects(openWithPassword(made.vault, `${PASSWORD}!`));
  await assert.rejects(openWithRecovery(made.vault, '0000-0000'));
  assert.match(await unlockPhone(made.vault, 'wrong password'), /^ERR/);
  assert.equal(await unlockPhone(made.vault, PASSWORD), 'ok');
});

test('a vault with cheap-to-guess settings is refused', async () => {
  const weak = { ...made.vault, iterations: 1000 };
  await assert.rejects(openWithPassword(weak, PASSWORD), /bad vault/);
  assert.match(await unlockPhone(weak, PASSWORD), /ERR bad vault/);
});

test('changing the password keeps the files and the recovery code', async () => {
  const next = await changePassword(made.vault, made.master, 'a new password');
  await assert.rejects(openWithPassword(next, PASSWORD));
  assert.ok(sameBytes(await openWithPassword(next, 'a new password'), made.master));
  assert.ok(sameBytes(await openWithRecovery(next, made.recovery), made.master));
  assert.notEqual(next.rev, made.vault.rev);
});

test('names read the same on both sides and do not show', async () => {
  for (const name of ['notes.txt', 'a', 'छुट्टी की फोटो 🎉.jpg', 'Salary 2026.pdf', `${'x'.repeat(300)}.tar`, `${'é'.repeat(200)}.mp4`]) {
    const locked = await v.lockName(name);
    assert.ok(isLockedName(locked) && locked.length <= 255, `${locked.length}`);
    assert.match(locked, /^e1~[\w-]+$/);
    assert.equal(await phone('lockname', b64(name)), locked, 'both lock a name the same way');
    const opened = await v.openName(locked);
    assert.equal(Buffer.from(await phone('openname', locked), 'base64').toString(), opened);
    assert.equal(path.extname(opened), path.extname(name));
    if (name.length < 60) assert.equal(opened, name);
  }
  await assert.rejects((await open(randomBytes(32))).openName(await v.lockName('notes.txt')));
});

for (const size of [0, 1, MB - 1, MB, MB + 1, 2 * MB, 2 * MB + 12345]) {
  test(`a file of ${size} bytes goes browser → phone and phone → browser`, async () => {
    const plain = Buffer.alloc(size);
    for (let i = 0; i < size; i += 65536) plain.set(randomBytes(Math.min(65536, size - i)), i);
    const name = await v.lockName(`file-${size}`);
    const [a, b] = [path.join(dir, 'a'), path.join(dir, 'b')];

    const sealed = await v.lockFile(new Blob([plain]), name);
    assert.equal(plainSize(sealed.size), size);
    fs.writeFileSync(a, await bytesOf(sealed));
    assert.equal(await phone('openfile', b64(a), b64(b), name), 'ok');
    assert.ok(fs.readFileSync(b).equals(plain), 'phone reads it');

    fs.writeFileSync(a, plain);
    assert.equal(await phone('lockfile', b64(a), b64(b), name), 'ok');
    const back = await bytesOf(await v.openFile(new Blob([fs.readFileSync(b)]).stream(), name));
    assert.ok(Buffer.from(back).equals(plain), 'browser reads it');
  });
}

test('a file that was altered, cut short, rearranged, swapped or is someone else’s is refused', async () => {
  const name = await v.lockName('tax.pdf');
  const good = await bytesOf(await v.lockFile(new Blob([new Uint8Array(2 * MB + 100).fill(7)]), name));
  const piece = MB + 16;
  const at = (i) => good.subarray(24 + i * piece, 24 + (i + 1) * piece);
  const join = (...p) => new Uint8Array(Buffer.concat(p));
  const head = good.subarray(0, 24);
  const flipped = good.slice(); flipped[5000] ^= 1;
  const cases = {
    altered: [flipped, name],
    'cut at a piece': [join(head, at(0), at(1)), name],
    'cut inside a piece': [good.subarray(0, good.length - 1), name],
    'only the header': [head, name],
    rearranged: [join(head, at(1), at(0), at(2)), name],
    'a piece added': [join(good, at(2)), name],
    'under another name': [good, await v.lockName('invoice.pdf')],
    'not encrypted': [new Uint8Array(100).fill(65), name],
  };
  for (const [what, [bytes, n]] of Object.entries(cases)) {
    await assert.rejects(v.openFile(new Blob([bytes]).stream(), n), undefined, `browser: ${what}`);
    const [a, b] = [path.join(dir, 'bad'), path.join(dir, 'out')];
    fs.writeFileSync(a, bytes);
    assert.match(await phone('openfile', b64(a), b64(b), n), /^ERR/, `phone: ${what}`);
  }
  await assert.rejects((await open(randomBytes(32))).openFile(new Blob([good]).stream(), name));
});
