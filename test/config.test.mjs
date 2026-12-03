import assert from 'node:assert/strict';
import { test } from 'node:test';

import { ConfigError, loadConfig, sha256Hex } from './helpers/load-server.mjs';

const base = {
  LNURL_IDENTIFIER: 'sats@pandul.fr',
  LNURL_PUBLIC_BASE_URL: 'https://pay.example.org',
  PHOENIXD_URL: 'http://phoenixd:9740',
  PHOENIXD_PASSWORD: 'test-password',
};

const errorOf = (overrides) => {
  try {
    loadConfig({ ...base, ...overrides });
  } catch (error) {
    assert.ok(error instanceof ConfigError, 'unexpected error: ' + error);
    return error.message;
  }
  return assert.fail('configuration was accepted: ' + JSON.stringify(overrides));
};

test('defaults', () => {
  const config = loadConfig(base);
  assert.equal(config.identifier, 'sats@pandul.fr');
  assert.equal(config.username, 'sats');
  assert.equal(config.publicBaseUrl, 'https://pay.example.org');
  assert.equal(config.minSendableMsat, 1_000n);
  assert.equal(config.maxSendableMsat, 2_000_000_000n);
  assert.equal(config.commentAllowed, 255);
  assert.equal(config.invoiceExpirySeconds, 3600);
  assert.equal(config.chain, 'mainnet');
  assert.equal(config.reportedChain, 'mainnet');
  assert.deepEqual(config.invoiceNetworks, ['bc']);
  assert.equal(config.port, 8080);
  assert.equal(config.clientIpHeader, '');
  assert.deepEqual(JSON.parse(config.metadata), [
    ['text/identifier', 'sats@pandul.fr'],
    ['text/plain', 'Payment to sats@pandul.fr'],
  ]);
  assert.equal(config.metadataHash, sha256Hex(config.metadata));
  assert.deepEqual(config.invoiceRate.perClient, { capacity: 10, refillPerSecond: 0.1 });
  assert.deepEqual(config.invoiceRate.global, { capacity: 60, refillPerSecond: 1 });
});

test('overrides', () => {
  const config = loadConfig({
    ...base,
    LNURL_PUBLIC_BASE_URL: 'https://pay.example.org/',
    LNURL_DESCRIPTION: 'Sats for pandul.fr',
    LNURL_MIN_SENDABLE_SAT: '21',
    LNURL_MAX_SENDABLE_SAT: '100000',
    LNURL_COMMENT_ALLOWED: '0',
    PHOENIXD_CHAIN: 'testnet',
    PHOENIXD_URL: 'http://phoenixd:9740///',
    CLIENT_IP_HEADER: 'CF-Connecting-IP',
    INVOICE_RATE_GLOBAL_PER_MINUTE: '120',
  });
  assert.equal(config.publicBaseUrl, 'https://pay.example.org');
  assert.equal(config.minSendableMsat, 21_000n);
  assert.equal(config.maxSendableMsat, 100_000_000n);
  assert.equal(config.commentAllowed, 0);
  assert.deepEqual(config.invoiceNetworks, ['tb']);
  // phoenixd's "testnet" is Testnet3, and /getinfo names it so.
  assert.equal(config.reportedChain, 'testnet3');
  assert.equal(config.phoenixdUrl, 'http://phoenixd:9740');
  assert.equal(config.clientIpHeader, 'cf-connecting-ip');
  assert.equal(config.invoiceRate.global.refillPerSecond, 2);
  assert.match(config.metadata, /Sats for pandul\.fr/);
});

test('required values', () => {
  for (const name of Object.keys(base)) {
    assert.match(errorOf({ [name]: '' }), new RegExp(name + ' is required'));
    assert.match(errorOf({ [name]: '   ' }), new RegExp(name + ' is required'));
  }
});

test('the identifier follows LUD-16', () => {
  for (const bad of ['sats', 'Sats@example.org', 'sa ts@example.org', 'sats@localhost', 'a+b@example.org']) {
    assert.match(errorOf({ LNURL_IDENTIFIER: bad }), /LNURL_IDENTIFIER/, bad);
  }
  assert.equal(loadConfig({ ...base, LNURL_IDENTIFIER: 'a.b-c_9@sub.example.org' }).username, 'a.b-c_9');
});

test('the public address is an https origin', () => {
  for (const bad of [
    'http://pay.example.org',
    'pay.example.org',
    'https://pay.example.org/lnurl',
    'https://pay.example.org/?a=1',
    'https://user:pw@pay.example.org',
  ]) {
    assert.match(errorOf({ LNURL_PUBLIC_BASE_URL: bad }), /LNURL_PUBLIC_BASE_URL/, bad);
  }
});

test('amounts stay within what phoenixd can receive', () => {
  assert.match(errorOf({ LNURL_MIN_SENDABLE_SAT: '0' }), /between 1 and 20000000/);
  assert.match(errorOf({ LNURL_MAX_SENDABLE_SAT: '20000001' }), /between 1 and 20000000/);
  assert.match(errorOf({ LNURL_MIN_SENDABLE_SAT: '500', LNURL_MAX_SENDABLE_SAT: '100' }), /above/);
  assert.match(errorOf({ LNURL_MAX_SENDABLE_SAT: '1e6' }), /whole number/);
  assert.match(errorOf({ LNURL_MAX_SENDABLE_SAT: '-5' }), /whole number/);
  assert.equal(
    loadConfig({ ...base, LNURL_MAX_SENDABLE_SAT: '20000000' }).maxSendableMsat,
    20_000_000_000n,
  );
});

test('other values are validated', () => {
  assert.match(errorOf({ PHOENIXD_CHAIN: 'signet' }), /PHOENIXD_CHAIN/);
  assert.match(errorOf({ PHOENIXD_CHAIN: 'constructor' }), /PHOENIXD_CHAIN/);
  assert.match(errorOf({ CLIENT_IP_HEADER: 'x forwarded' }), /CLIENT_IP_HEADER/);
  assert.match(errorOf({ PORT: '70000' }), /PORT/);
  assert.match(errorOf({ LNURL_INVOICE_EXPIRY_SECONDS: '5' }), /LNURL_INVOICE_EXPIRY_SECONDS/);
  assert.match(errorOf({ INVOICE_RATE_PER_CLIENT_BURST: '0' }), /INVOICE_RATE_PER_CLIENT_BURST/);
});

test('an error never quotes the password', () => {
  const message = errorOf({ PHOENIXD_PASSWORD: 'hunter2-secret', PORT: 'abc' });
  assert.doesNotMatch(message, /hunter2/);
});
