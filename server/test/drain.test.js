const test = require('node:test');
const assert = require('node:assert/strict');
const { acquireSlot, startDraining, waitForIdle } = require('../src/services/transferLimits');

// Each test file runs in its own process, so the draining flag does not leak.
// The tests run in order: the limit test first, because draining is permanent.

test('the wait gives up after its limit when a transfer never ends', async () => {
  const release = acquireSlot('u1');
  const t0 = Date.now();
  assert.equal(await waitForIdle(300), false, 'reports a transfer still running');
  assert.ok(Date.now() - t0 >= 250 && Date.now() - t0 < 1500, 'and returns at about the limit');
  release();
});

test('a shutdown waits for a running transfer, and refuses new ones', async () => {
  const release = acquireSlot('u1');
  assert.ok(release, 'a slot is free before the shutdown starts');
  startDraining();
  assert.equal(acquireSlot('u2'), null, 'no new transfer starts while draining');
  setTimeout(release, 300);
  const t0 = Date.now();
  assert.equal(await waitForIdle(5000), true, 'reports idle once the transfer finished');
  assert.ok(Date.now() - t0 >= 250, 'it really waited for the transfer');
  assert.ok(Date.now() - t0 < 2000, 'and stopped waiting as soon as it was done');
});
