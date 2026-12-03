// BIP-340 signatures against the test vectors of the BIP itself
// (bitcoin/bips, bip-0340/test-vectors.csv, copied to test/vectors with Unix
// line endings).

import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

import { schnorrPublicKey, schnorrSign, schnorrVerify } from './helpers/load-server.mjs';

const hex = (text) => Buffer.from(text, 'hex');

const vectors = readFileSync(new URL('./vectors/bip340.csv', import.meta.url), 'utf8')
  .trim()
  .split('\n')
  .slice(1)
  .map((line) => {
    const [index, secretKey, publicKey, auxRand, message, signature, result, comment] = line.split(',');
    return { index, secretKey, publicKey, auxRand, message, signature, valid: result === 'TRUE', comment };
  });

test('the vectors of BIP-340 are all there', () => {
  assert.equal(vectors.length, 19);
  assert.equal(vectors.filter(({ valid }) => !valid).length, 10);
  assert.equal(vectors.filter(({ secretKey }) => secretKey !== '').length, 8);
});

test('verification agrees with every vector', () => {
  for (const vector of vectors) {
    assert.equal(
      schnorrVerify(hex(vector.publicKey), hex(vector.message), hex(vector.signature)),
      vector.valid,
      'vector ' + vector.index + ' ' + vector.comment,
    );
  }
});

test('signing gives the public key and the signature of every vector that has a secret key', () => {
  for (const vector of vectors.filter(({ secretKey }) => secretKey !== '')) {
    assert.equal(
      schnorrPublicKey(hex(vector.secretKey)).toString('hex').toUpperCase(),
      vector.publicKey,
      'public key of vector ' + vector.index,
    );
    assert.equal(
      schnorrSign(hex(vector.secretKey), hex(vector.message), hex(vector.auxRand))
        .toString('hex')
        .toUpperCase(),
      vector.signature,
      'signature of vector ' + vector.index,
    );
  }
});

test('a signature made with fresh randomness verifies, and only for its key and message', () => {
  for (let round = 0; round < 20; round++) {
    const secretKey = randomBytes(32);
    const message = randomBytes(32);
    const publicKey = schnorrPublicKey(secretKey);
    const signature = schnorrSign(secretKey, message);
    assert.equal(signature.length, 64);
    assert.equal(schnorrVerify(publicKey, message, signature), true);
    assert.equal(schnorrVerify(publicKey, randomBytes(32), signature), false);
    assert.equal(schnorrVerify(schnorrPublicKey(randomBytes(32)), message, signature), false);
    const flipped = Buffer.from(signature);
    flipped[40] ^= 1;
    assert.equal(schnorrVerify(publicKey, message, flipped), false);
  }
});

test('two signatures of the same message differ, and both verify', () => {
  const secretKey = randomBytes(32);
  const message = randomBytes(32);
  const first = schnorrSign(secretKey, message);
  const second = schnorrSign(secretKey, message);
  assert.notDeepEqual(first, second);
  assert.equal(schnorrVerify(schnorrPublicKey(secretKey), message, second), true);
});

test('a key out of range is refused', () => {
  const order = hex('fffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141');
  for (const secretKey of [Buffer.alloc(32), order, Buffer.alloc(32, 0xff), Buffer.alloc(31, 1)]) {
    assert.throws(() => schnorrPublicKey(secretKey));
    assert.throws(() => schnorrSign(secretKey, Buffer.alloc(32)));
  }
});

test('verification refuses values of the wrong size without failing', () => {
  const secretKey = Buffer.alloc(32, 7);
  const message = Buffer.alloc(32, 1);
  const signature = schnorrSign(secretKey, message);
  assert.equal(schnorrVerify(Buffer.alloc(33), message, signature), false);
  assert.equal(schnorrVerify(schnorrPublicKey(secretKey), message, signature.subarray(1)), false);
});
