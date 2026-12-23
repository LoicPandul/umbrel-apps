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
  assert.equal(config.invoiceRate.reserve, 0);
});

test('overrides', () => {
  const config = loadConfig({
    ...base,
    LNURL_PUBLIC_BASE_URL: 'https://pay.example.org/',
    LNURL_DESCRIPTION: 'Sats for Loïc (Pandul). Thanks!',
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
  assert.match(config.metadata, /Sats for Loïc \(Pandul\)\. Thanks!/);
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

test('the reserve of invoices is a part of the shared burst', () => {
  const limits = { INVOICE_RATE_GLOBAL_BURST: '30' };
  assert.equal(loadConfig({ ...base, ...limits, INVOICE_RATE_GLOBAL_RESERVE: '29' }).invoiceRate.reserve, 29);
  // The whole burst: nobody could ask for a second invoice.
  assert.match(errorOf({ ...limits, INVOICE_RATE_GLOBAL_RESERVE: '30' }), /INVOICE_RATE_GLOBAL_RESERVE must be below/);
  assert.match(errorOf({ INVOICE_RATE_GLOBAL_RESERVE: '-1' }), /INVOICE_RATE_GLOBAL_RESERVE/);
});

test('who may connect, and where the server listens', () => {
  const defaults = loadConfig(base);
  assert.equal(defaults.bindAddress, '0.0.0.0');
  assert.equal(defaults.allowedPeer, '');
  assert.equal(defaults.statusPort, null);

  const config = loadConfig({
    ...base,
    BIND_ADDRESS: '10.0.0.3',
    ALLOWED_PEER: '::ffff:10.0.0.2',
    STATUS_PORT: '8081',
  });
  assert.equal(config.bindAddress, '10.0.0.3');
  assert.equal(config.allowedPeer, '10.0.0.2');
  assert.equal(config.statusPort, 8081);
  assert.equal(config.statusBindAddress, '0.0.0.0');

  assert.match(errorOf({ BIND_ADDRESS: 'localhost' }), /BIND_ADDRESS/);
  assert.match(errorOf({ STATUS_BIND_ADDRESS: 'lnurl' }), /STATUS_BIND_ADDRESS/);
  assert.match(errorOf({ ALLOWED_PEER: 'tunnel' }), /ALLOWED_PEER/);
  assert.match(errorOf({ ALLOWED_PEER: '10.0.0.2, 10.0.0.4' }), /ALLOWED_PEER/);
  // The two listeners cannot share a port.
  assert.match(errorOf({ STATUS_PORT: '8080' }), /STATUS_PORT/);
});

test('the comment length stays within what a request URL can carry', () => {
  assert.equal(loadConfig({ ...base, LNURL_COMMENT_ALLOWED: '255' }).commentAllowed, 255);
  assert.match(errorOf({ LNURL_COMMENT_ALLOWED: '256' }), /LNURL_COMMENT_ALLOWED/);
  assert.match(errorOf({ LNURL_COMMENT_ALLOWED: '1000' }), /LNURL_COMMENT_ALLOWED/);
});

test('an invoice lifetime too short to be handed out is refused at start', () => {
  // The server keeps back any invoice with less than a minute left.
  assert.match(errorOf({ LNURL_INVOICE_EXPIRY_SECONDS: '60' }), /LNURL_INVOICE_EXPIRY_SECONDS/);
  assert.equal(loadConfig({ ...base, LNURL_INVOICE_EXPIRY_SECONDS: '120' }).invoiceExpirySeconds, 120);
});

test('an error never quotes the password', () => {
  const message = errorOf({ PHOENIXD_PASSWORD: 'hunter2-secret', PORT: 'abc' });
  assert.doesNotMatch(message, /hunter2/);
});

test('zaps are off unless a key file is named, and then need relays', () => {
  const defaults = loadConfig(base);
  assert.equal(defaults.nostrKeyFile, '');
  assert.deepEqual(defaults.nostrRelays, []);
  assert.equal(defaults.nostrPubkey, null);

  const config = loadConfig({
    ...base,
    NOSTR_KEY_FILE: '/nostr/key',
    NOSTR_RELAYS: 'wss://relay.example  wss://Other.Example/inbox,wss://relay.example:8443\nwss://relay.example/',
    NOSTR_PROXY: 'socks5h://10.47.83.26:9050',
  });
  assert.equal(config.nostrKeyFile, '/nostr/key');
  assert.deepEqual(config.nostrRelays, [
    'wss://relay.example/',
    'wss://other.example/inbox',
    'wss://relay.example:8443/',
  ]);
  // Never set from the environment: it is derived from the key file.
  assert.equal(loadConfig({ ...base, NOSTR_PUBKEY: 'ab'.repeat(32) }).nostrPubkey, null);

  assert.match(errorOf({ NOSTR_KEY_FILE: '/nostr/key' }), /NOSTR_RELAYS is required/);
  // Relays without a key file change nothing.
  assert.equal(loadConfig({ ...base, NOSTR_RELAYS: 'wss://relay.example' }).nostrKeyFile, '');
});

test('zaps need a proxy for their receipts, given as an address', () => {
  const zaps = { NOSTR_KEY_FILE: '/nostr/key', NOSTR_RELAYS: 'wss://relay.example' };
  assert.equal(loadConfig(base).nostrProxy, null);
  assert.deepEqual(loadConfig({ ...base, ...zaps, NOSTR_PROXY: 'socks5h://10.47.83.26:9050' }).nostrProxy, {
    host: '10.47.83.26',
    port: 9050,
  });
  // No proxy, no zaps: the server does not start half configured.
  assert.match(errorOf(zaps), /NOSTR_PROXY is required with NOSTR_KEY_FILE/);
  assert.match(errorOf({ ...zaps, NOSTR_PROXY: ' ' }), /NOSTR_PROXY is required with NOSTR_KEY_FILE/);
  for (const proxy of [
    'socks5://10.47.83.26:9050',
    'socks5h://tor:9050',
    'socks5h://10.47.83.26',
    '10.47.83.26:9050',
    'http://10.47.83.26:9050',
    'socks5h://[fd00::2]:9050',
    'direct',
    'none',
  ]) {
    assert.match(errorOf({ ...zaps, NOSTR_PROXY: proxy }), /NOSTR_PROXY must look like/, proxy);
    // Refused even when zaps are off: a wrong value never passes unnoticed.
    assert.match(errorOf({ NOSTR_PROXY: proxy }), /NOSTR_PROXY must look like/, proxy);
  }
  // A proxy without a key file changes nothing.
  assert.equal(loadConfig({ ...base, NOSTR_PROXY: 'socks5h://10.47.83.26:9050' }).nostrKeyFile, '');
});

test('a relay is a domain name reached over TLS, nothing else', () => {
  const refusedRelays = [
    'ws://relay.example',
    'https://relay.example',
    'http://relay.example',
    'relay.example',
    'wss://127.0.0.1',
    'wss://10.47.83.2:9740',
    'wss://0x7f.1',
    'wss://2130706433',
    'wss://[::1]',
    'wss://[fd00::2]:443',
    'wss://localhost',
    'wss://phoenixd',
    'wss://-relay.example',
    'wss://relay-.example',
    'wss://relay..example',
    'wss://user:password@relay.example',
    'wss://relay.example/?key=value',
    'wss://relay.example/#fragment',
    'wss://',
    'not a url',
  ];
  for (const relay of refusedRelays) {
    assert.match(errorOf({ NOSTR_KEY_FILE: '/nostr/key', NOSTR_RELAYS: relay }), /NOSTR_RELAYS/, relay);
    assert.match(errorOf({ NOSTR_RELAYS: 'wss://relay.example ' + relay }), /NOSTR_RELAYS/, relay);
  }
  const nine = Array.from({ length: 9 }, (unused, index) => 'wss://relay' + index + '.example').join(' ');
  assert.match(errorOf({ NOSTR_RELAYS: nine }), /at most 8/);
  assert.equal(loadConfig({ ...base, NOSTR_RELAYS: nine.slice(0, nine.lastIndexOf(' ')) }).nostrRelays.length, 8);
});
