const test = require('node:test');
const assert = require('node:assert/strict');
const { Pieces } = require('../src/services/pieces');

const MAX = 100;
const add = (p, index, total, text) => p.add({ index, total, done: index === total - 1 }, Buffer.from(text), MAX);

test('pieces from two tries make one file', () => {
  const p = new Pieces();
  add(p, 0, 3, 'one ');
  assert.equal(p.next(), 1);
  add(p, 1, 3, 'two ');
  assert.equal(add(p, 2, 3, 'three').toString(), 'one two three');
});

test('a hole is not passed off as a file, and can be filled', () => {
  const p = new Pieces();
  add(p, 0, 3, 'a');
  assert.throws(() => add(p, 2, 3, 'c'), (e) => e.lost === true);
  assert.equal(p.next(), 1);
  add(p, 1, 3, 'b');
  assert.equal(add(p, 2, 3, 'c').toString(), 'abc');
});

test('a file that changed in between starts over', () => {
  const p = new Pieces();
  add(p, 0, 3, 'old');
  assert.throws(() => add(p, 1, 4, 'new'), (e) => e.lost === true);
  assert.equal(p.next(), 0);
});

test('the size limit counts each piece once', () => {
  const p = new Pieces();
  for (let i = 0; i < 5; i++) add(p, 0, 3, 'x'.repeat(60)); // an old app sends it all again
  assert.throws(() => add(p, 1, 3, 'x'.repeat(60)), (e) => /limit/.test(e.message) && !e.lost);
});

test('an empty file is a file', () => {
  assert.equal(add(new Pieces(), 0, 1, '').length, 0);
});
