import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  LnurlError,
  buildMetadata,
  callbackPath,
  errorBody,
  lookupPath,
  parseCallbackQuery,
  payRequest,
} from './helpers/load-server.mjs';

const metadata = buildMetadata({ identifier: 'sats@pandul.fr', description: 'Sats for Loïc (Pandul). Thanks!' });
const config = {
  username: 'sats',
  publicBaseUrl: 'https://pay.example.org',
  minSendableMsat: 1_000n,
  maxSendableMsat: 5_000_000_000n,
  commentAllowed: 255,
  metadata,
};

const query = (string) => new URLSearchParams(string);
const reasonOf = (string, overrides = {}) => {
  try {
    parseCallbackQuery(query(string), { ...config, ...overrides });
  } catch (error) {
    assert.ok(error instanceof LnurlError, `unexpected error: ${error}`);
    assert.equal(error.httpStatus, 400);
    return error.reason;
  }
  return assert.fail(`"${string}" was accepted`);
};

test('metadata is a JSON array of arrays with an identifier and a plain text entry', () => {
  const parsed = JSON.parse(metadata);
  assert.ok(Array.isArray(parsed));
  assert.ok(parsed.every((entry) => Array.isArray(entry) && typeof entry[0] === 'string'));
  assert.deepEqual(
    parsed.filter(([type]) => type === 'text/plain'),
    [['text/plain', 'Sats for Loïc (Pandul). Thanks!']],
  );
  assert.deepEqual(
    parsed.filter(([type]) => type === 'text/identifier'),
    [['text/identifier', 'sats@pandul.fr']],
  );
});

test('pay request has every LUD-06 field, with LUD-12 comments', () => {
  const body = payRequest(config);
  assert.deepEqual(body, {
    tag: 'payRequest',
    callback: 'https://pay.example.org/lnurlp/sats/callback',
    minSendable: 1000,
    maxSendable: 5_000_000_000,
    metadata,
    commentAllowed: 255,
  });
  assert.equal(typeof body.metadata, 'string');
  assert.ok(body.minSendable >= 1 && body.minSendable <= body.maxSendable);
  assert.equal(callbackPath(config), '/lnurlp/sats/callback');
  assert.equal(lookupPath(config), '/.well-known/lnurlp/sats');
});

test('error body follows the LNURL error shape', () => {
  assert.deepEqual(errorBody('nope'), { status: 'ERROR', reason: 'nope' });
});

test('accepts an amount inside the range', () => {
  assert.deepEqual(parseCallbackQuery(query('amount=21000'), config), {
    amountMsat: 21_000n,
    amountSat: 21n,
    comment: null,
  });
  assert.equal(parseCallbackQuery(query('amount=1000'), config).amountSat, 1n);
  assert.equal(parseCallbackQuery(query('amount=5000000000'), config).amountSat, 5_000_000n);
});

test('refuses a missing, malformed or repeated amount', () => {
  assert.match(reasonOf(''), /required/);
  assert.match(reasonOf('amount='), /positive integer/);
  for (const bad of ['abc', '-1000', '0', '01000', '1000.5', '1e6', '+1000', ' 1000', '0x3e8']) {
    assert.match(reasonOf(`amount=${encodeURIComponent(bad)}`), /positive integer/, bad);
  }
  assert.match(reasonOf(`amount=${'9'.repeat(19)}`), /positive integer/);
  assert.match(reasonOf('amount=1000&amount=2000'), /more than once/);
});

test('refuses an amount outside the range', () => {
  assert.match(reasonOf('amount=999'), /between 1000 and 5000000000/);
  assert.match(reasonOf('amount=5000001000'), /between/);
  assert.match(reasonOf('amount=999999999999999999'), /between/);
});

test('refuses an amount with a millisatoshi fraction', () => {
  assert.match(reasonOf('amount=1500'), /whole number of satoshis/);
  assert.match(reasonOf('amount=21001'), /whole number of satoshis/);
});

test('accepts a comment up to the allowed length, counted in characters', () => {
  const parsed = parseCallbackQuery(query('amount=1000&comment=merci%20%F0%9F%99%8F'), config);
  assert.equal(parsed.comment, 'merci 🙏');

  const emoji = '🙏'.repeat(255);
  assert.equal(
    parseCallbackQuery(query(`amount=1000&comment=${encodeURIComponent(emoji)}`), config).comment,
    emoji,
  );
  assert.match(reasonOf(`amount=1000&comment=${'a'.repeat(256)}`), /longer than 255/);
  assert.match(reasonOf('amount=1000&comment=a&comment=b'), /more than once/);
});

test('treats an empty comment as no comment', () => {
  assert.equal(parseCallbackQuery(query('amount=1000&comment='), config).comment, null);
  assert.equal(
    parseCallbackQuery(query('amount=1000&comment='), { ...config, commentAllowed: 0 }).comment,
    null,
  );
});

test('refuses a comment when comments are disabled', () => {
  assert.match(reasonOf('amount=1000&comment=hello', { commentAllowed: 0 }), /not accepted/);
});

test('ignores unknown query parameters', () => {
  const parsed = parseCallbackQuery(query('amount=2000&nonce=abc&payerdata=%7B%7D'), config);
  assert.equal(parsed.amountSat, 2n);
});
