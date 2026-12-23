// Nostr zaps (NIP-57), without the HTTP server: reading a zap request,
// building its receipt, the key file, the relays and the payment tracker.

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  lstatSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';

import {
  LnurlError,
  NostrKeyError,
  ZapTracker,
  buildZapReceipt,
  loadNostrKey,
  nestsDeeperThan,
  nostrEventId,
  parseOutsideJson,
  parseZapRequest,
  publishToRelay,
  readZapRequest,
  relayKey,
  schnorrPublicKey,
  schnorrVerify,
  zapRequestCandidates,
  zapSignatureIsValid,
} from './helpers/load-server.mjs';
import { attachRelay } from './helpers/relay.mjs';
import { createSocksProxy } from './helpers/socks.mjs';
import { throwawayCertificate, trustInThisProcess } from './helpers/tls.mjs';
import {
  PAYER_KEY,
  RECEIPT_KEY,
  RECIPIENT,
  ZAPPED_EVENT,
  publicKeyOf,
  signEvent,
  zapRequest,
} from './helpers/zap-request.mjs';

const RECEIPT_PUBKEY = publicKeyOf(RECEIPT_KEY);
const OPTIONS = { amountMsat: 21_000n, nostrPubkey: RECEIPT_PUBKEY };
const parse = (event, options = OPTIONS) => parseZapRequest(JSON.stringify(event), options);
const refused = (event, pattern, options = OPTIONS) =>
  assert.throws(
    () => parse(event, options),
    (error) => error instanceof LnurlError && error.httpStatus === 400 && pattern.test(error.reason),
  );

// --- event id ----------------------------------------------------------------

test('the id of an event is the SHA-256 of its NIP-01 serialisation', () => {
  const event = {
    pubkey: 'ab'.repeat(32),
    created_at: 1_700_000_000,
    kind: 1,
    tags: [['e', 'cd'.repeat(32)], ['t', 'a "quoted" word']],
    content: 'line one\nline two é \u{1f64f} "\\',
  };
  // Written out by hand, so that the serialisation itself is under test.
  const serialised =
    '[0,"' + event.pubkey + '",1700000000,1,[["e","' + 'cd'.repeat(32) +
    '"],["t","a \\"quoted\\" word"]],"line one\\nline two é \u{1f64f} \\"\\\\"]';
  assert.equal(nostrEventId(event), createHash('sha256').update(serialised, 'utf8').digest('hex'));
});

// --- zap request ---------------------------------------------------------------

test('a valid zap request is read, and its signature holds', () => {
  const event = zapRequest({
    relays: ['wss://one.example', 'wss://two.example/path'],
    content: 'thanks',
    extraTags: [['k', '1'], ['a', '30023:' + 'ef'.repeat(32) + ':post']],
  });
  const raw = JSON.stringify(event);
  const zap = parseZapRequest(raw, OPTIONS);
  assert.equal(zap.raw, raw);
  assert.equal(zap.pubkey, publicKeyOf(PAYER_KEY));
  assert.equal(zap.recipient, RECIPIENT);
  assert.equal(zap.zappedEvent, ZAPPED_EVENT);
  assert.equal(zap.zappedKind, '1');
  assert.equal(zap.coordinate, '30023:' + 'ef'.repeat(32) + ':post');
  assert.equal(zap.content, 'thanks');
  assert.deepEqual(zap.relays, ['wss://one.example', 'wss://two.example/path']);
  assert.equal(zapSignatureIsValid(zap), true);
});

test('a zap request needs only a recipient', () => {
  const zap = parse(zapRequest({ tags: [['p', RECIPIENT]] }));
  assert.equal(zap.zappedEvent, null);
  assert.equal(zap.coordinate, null);
  assert.equal(zap.zappedKind, null);
  assert.deepEqual(zap.relays, []);
  assert.equal(zapSignatureIsValid(zap), true);
});

test('a zap request that is not an event is refused', () => {
  for (const raw of ['', 'not json', 'null', '[]', '"text"', '42', '{}']) {
    assert.throws(() => parseZapRequest(raw, OPTIONS), LnurlError, raw);
  }
  refused(zapRequest({ kind: 9735 }), /kind 9734/);
  refused(zapRequest({ kind: 1 }), /kind 9734/);
  for (const change of [
    (event) => delete event.sig,
    (event) => delete event.id,
    (event) => delete event.pubkey,
    (event) => (event.sig = event.sig.toUpperCase()),
    (event) => (event.id = event.id.slice(2)),
    (event) => (event.pubkey = 'zz'.repeat(32)),
    (event) => (event.created_at = '1'),
    (event) => (event.created_at = -1),
    (event) => (event.created_at = 1.5),
    (event) => (event.content = null),
  ]) {
    refused(zapRequest({ change }), /not a signed event/);
  }
});

test('the tags of a zap request are checked as NIP-57 asks', () => {
  const other = 'ee'.repeat(32);
  refused(zapRequest({ tags: [] }), /no tags/);
  refused(zapRequest({ change: (event) => (event.tags = 'p') }), /no tags/);
  refused(zapRequest({ tags: [['relays', 'wss://relay.example']] }), /no "p" tag/);
  refused(zapRequest({ extraTags: [['p', other]] }), /more than one "p"/);
  refused(zapRequest({ extraTags: [['e', other]] }), /more than one "e"/);
  refused(zapRequest({ tags: [['p', 'short']] }), /invalid "p"/);
  refused(zapRequest({ tags: [['p']] }), /invalid "p"/);
  refused(zapRequest({ tags: [['p', RECIPIENT], ['e', 'nope']] }), /invalid "e"/);
  refused(zapRequest({ extraTags: [['a', 'not a coordinate']] }), /invalid "a"/);
  refused(zapRequest({ extraTags: [['a', '30023:short:post']] }), /invalid "a"/);
  refused(zapRequest({ tags: [['p', RECIPIENT], []] }), /invalid tag/);
  refused(zapRequest({ tags: [['p', RECIPIENT], ['x', 1]] }), /invalid tag/);
  refused(zapRequest({ tags: [['p', RECIPIENT], 'x'] }), /invalid tag/);
  const many = Array.from({ length: 64 }, (unused, index) => ['t', String(index)]);
  refused(zapRequest({ tags: [['p', RECIPIENT], ...many] }), /too many tags/);
});

test('the kind of the zapped event is copied when it is one, and never a reason to refuse', () => {
  const kindOf = (extraTags) => parse(zapRequest({ extraTags })).zappedKind;
  assert.equal(kindOf([['k', '1']]), '1');
  assert.equal(kindOf([['k', '30023'], ['k', '1']]), '30023');
  assert.equal(kindOf([['k', 'one'], ['k'], ['k', '7']]), '7');
  assert.equal(kindOf([['k', 'one']]), null);
  assert.equal(kindOf([['k', '01']]), null);
  assert.equal(kindOf([]), null);
});

test('the amount of a zap request must be the amount asked for', () => {
  assert.ok(parse(zapRequest({ amountMsat: 21_000 })));
  refused(zapRequest({ amountMsat: 22_000 }), /amount differs/);
  refused(zapRequest({ amountMsat: 21_000 }), /amount differs/, { ...OPTIONS, amountMsat: 1_000n });
  refused(zapRequest({ tags: [['p', RECIPIENT], ['amount', '21000.0']] }), /invalid "amount"/);
  refused(zapRequest({ tags: [['p', RECIPIENT], ['amount', '21000'], ['amount', '21000']] }), /more than one/);
  // Without an amount tag, the query parameter alone decides.
  assert.ok(parse(zapRequest({ tags: [['p', RECIPIENT]] }), { ...OPTIONS, amountMsat: 5_000n }));
});

test('a zap request made for another receipt key is refused', () => {
  assert.ok(parse(zapRequest({ extraTags: [['P', RECEIPT_PUBKEY]] })));
  refused(zapRequest({ extraTags: [['P', 'ee'.repeat(32)]] }), /another receipt key/);
  refused(zapRequest({ extraTags: [['P', RECEIPT_PUBKEY], ['P', RECEIPT_PUBKEY]] }), /more than one "P"/);
});

test('a zap request changed after it was signed is refused', () => {
  refused(zapRequest({ change: (event) => (event.content = 'changed') }), /id does not match/);
  refused(zapRequest({ change: (event) => event.tags.push(['p', RECIPIENT]) }), /more than one "p"/);
  refused(zapRequest({ change: (event) => (event.tags[1][1] = '21001') }), /amount differs/);
  refused(
    zapRequest({ change: (event) => (event.created_at += 1) }),
    /id does not match/,
  );
});

test('a zap request with a field written twice is refused', () => {
  // Read by this server, the event below is the payer's own, signed. A reader
  // that keeps the first of two fields would see another sender in the
  // receipt: the text itself must be refused.
  const event = zapRequest();
  const honest = JSON.stringify(event);
  const victim = 'ee'.repeat(32);
  const backslash = String.fromCharCode(92);
  for (const raw of [
    '{"pubkey":"' + victim + '",' + honest.slice(1),
    honest.slice(0, -1) + ',"pubkey":"' + event.pubkey + '"}',
    '{"content":"shown to some",' + honest.slice(1),
    '{ "pub' + backslash + 'u006bey" : "' + victim + '",' + honest.slice(1),
    '{"tags":[["p","' + victim + '"]],' + honest.slice(1),
  ]) {
    assert.doesNotThrow(() => JSON.parse(raw));
    assert.throws(() => parseZapRequest(raw, OPTIONS), /field written twice/, raw.slice(0, 40));
  }
});

test('a zap request is read whatever its spacing and whatever its text holds', () => {
  const tricky = '"pubkey":"x","id":{"sig":["content"]} ' + String.fromCharCode(92) + ' "kind": } ] {"tags":';
  const event = zapRequest({ content: tricky, extraTags: [['t', '"pubkey":'], ['alt', '{"id":"x","id":"y"}']] });
  for (const raw of [JSON.stringify(event), JSON.stringify(event, null, 2), ' \n' + JSON.stringify(event, null, '\t') + '\n ']) {
    const zap = parseZapRequest(raw, OPTIONS);
    assert.equal(zap.content, tricky);
    assert.equal(zap.raw, raw);
    assert.equal(zapSignatureIsValid(zap), true);
  }
  // A field this server does not know is no reason to refuse.
  const extended = JSON.stringify({ ...event, extra: { pubkey: 'x', id: [1, 2] } });
  assert.equal(zapSignatureIsValid(parseZapRequest(extended, OPTIONS)), true);
});

test('a forged signature is caught by the signature check alone', () => {
  // The id is right, the signature is someone else's: reading passes, the
  // signature check does not.
  const forged = zapRequest({
    change: (event) => {
      event.sig = zapRequest({ content: 'another event' }).sig;
    },
  });
  assert.equal(zapSignatureIsValid(parse(forged)), false);

  const stolen = zapRequest({
    change: (event) => {
      event.pubkey = publicKeyOf(RECEIPT_KEY);
      event.id = nostrEventId(event);
    },
  });
  assert.equal(zapSignatureIsValid(parse(stolen)), false);
});

test('a zap request too long to be one is refused before it is parsed', () => {
  assert.throws(() => parseZapRequest('['.repeat(5000), OPTIONS), /too long/);
  refused(zapRequest({ content: 'a'.repeat(4096) }), /too long/);
});

// --- nesting -------------------------------------------------------------------

const nested = (depth, inside = '') => '['.repeat(depth) + inside + ']'.repeat(depth);

test('nesting is counted, not the brackets', () => {
  assert.equal(nestsDeeperThan('', 0), false);
  assert.equal(nestsDeeperThan('[]', 0), true);
  assert.equal(nestsDeeperThan(nested(8), 8), false);
  assert.equal(nestsDeeperThan(nested(9), 8), true);
  assert.equal(nestsDeeperThan('{"a":'.repeat(9) + '1' + '}'.repeat(9), 8), true);
  assert.equal(nestsDeeperThan('[{"a":['.repeat(3) + ']}]'.repeat(3), 8), true);
  // Side by side is not deep.
  assert.equal(nestsDeeperThan('[' + '[],{},'.repeat(500) + '[]]', 2), false);
  // Never closed, or closed by the wrong bracket: as deep.
  assert.equal(nestsDeeperThan('['.repeat(9), 8), true);
  assert.equal(nestsDeeperThan('[{'.repeat(5), 8), true);
});

test('the brackets of a string do not count, whatever is escaped in it', () => {
  const open = '[{'.repeat(50);
  for (const text of [open, '"' + open, '\\' + open, '\\"' + open + '\\\\', open + '"\\"' + open]) {
    const json = JSON.stringify([text, { [text]: text }]);
    assert.equal(nestsDeeperThan(json, 2), false, json);
    assert.deepEqual(parseOutsideJson(json), JSON.parse(json));
  }
  // The string is over: what follows counts again.
  assert.equal(nestsDeeperThan('["\\\\",' + nested(8) + ']', 8), true);
  assert.equal(nestsDeeperThan('["\\"",' + nested(8) + ']', 8), true);
  assert.equal(nestsDeeperThan('["\\"' + nested(8) + '"]', 8), false);
});

test('text nested too deep is refused before it is parsed', () => {
  assert.deepEqual(parseOutsideJson(nested(8)), JSON.parse(nested(8)));
  const real = JSON.parse;
  let parsed = 0;
  JSON.parse = (...args) => {
    parsed += 1;
    return real(...args);
  };
  try {
    for (const text of [nested(9), nested(1000), '{"tags":' + nested(8) + '}', '{"tags":' + '['.repeat(8)]) {
      assert.throws(() => parseOutsideJson(text), SyntaxError);
      assert.throws(() => parseZapRequest(text, OPTIONS), /not valid JSON/);
    }
  } finally {
    JSON.parse = real;
  }
  assert.equal(parsed, 0);
});

test('a real zap request is far from the limit, even with unknown fields and brackets in its message', () => {
  const raw = JSON.stringify(zapRequest({ content: '[{'.repeat(200) + '"', extraTags: [['client', '{"a":[[[[[[[[[[']] }));
  assert.equal(nestsDeeperThan(raw, 3), false);
  assert.equal(parseZapRequest(raw, OPTIONS).content.length, 401);
  // A field that is no part of an event is ignored, up to the limit.
  const extra = (depth) => parse(zapRequest({ change: (event) => (event.extra = JSON.parse(nested(depth))) }));
  assert.equal(extra(7).recipient, RECIPIENT);
  assert.throws(() => extra(8), /not valid JSON/);
});

// --- the query parameter -------------------------------------------------------

test('the zap request is read from the raw query string', () => {
  const event = zapRequest({ content: 'one + one = two & more' });
  const raw = JSON.stringify(event);
  assert.equal(zapRequestCandidates('amount=21000'), null);
  assert.equal(readZapRequest('amount=21000&comment=nostr%3Dx', OPTIONS), null);
  assert.equal(readZapRequest('amount=21000&nostr=' + encodeURIComponent(raw), OPTIONS).raw, raw);
  assert.equal(readZapRequest('nostr=' + encodeURIComponent(raw) + '&amount=21000', OPTIONS).raw, raw);
});

test('a plus sign in the query is read both ways', () => {
  const event = zapRequest({ content: 'two words' });
  const raw = JSON.stringify(event);
  // Form encoding, where a space travels as a plus sign.
  const form = new URLSearchParams({ nostr: raw }).toString();
  assert.match(form, /two\+words/);
  assert.equal(readZapRequest(form, OPTIONS).raw, raw);

  // A plus sign left as it is by a client that encodes little.
  const literal = zapRequest({ content: '1+1' });
  const loose = 'nostr=' + encodeURI(JSON.stringify(literal));
  assert.match(loose, /1\+1/);
  assert.equal(readZapRequest(loose, OPTIONS).raw, JSON.stringify(literal));
});

test('a query with a broken or repeated zap request is refused', () => {
  const encoded = encodeURIComponent(JSON.stringify(zapRequest()));
  assert.throws(() => readZapRequest('nostr=' + encoded + '&nostr=' + encoded, OPTIONS), /more than once/);
  assert.throws(() => readZapRequest('nostr=%E0%A4%A', OPTIONS), /not URI-encoded/);
  assert.throws(() => readZapRequest('nostr=', OPTIONS), /not valid JSON/);
  assert.throws(() => readZapRequest('nostr=%7B%7D', OPTIONS), LnurlError);
});

// --- receipt ---------------------------------------------------------------------

test('a zap receipt carries what NIP-57 asks, and is signed by the receipt key', () => {
  const event = zapRequest({ content: 'thanks', extraTags: [['k', '1'], ['a', '30023:' + 'ef'.repeat(32) + ':post']] });
  const zap = parse(event);
  const receipt = buildZapReceipt({
    zap,
    invoice: 'lnbc210n1example',
    paidAtSeconds: 1_780_000_123,
    secretKey: RECEIPT_KEY,
  });
  assert.deepEqual(Object.keys(receipt).sort(), ['content', 'created_at', 'id', 'kind', 'pubkey', 'sig', 'tags']);
  assert.equal(receipt.kind, 9735);
  assert.equal(receipt.content, '');
  assert.equal(receipt.created_at, 1_780_000_123);
  assert.equal(receipt.pubkey, RECEIPT_PUBKEY);
  assert.deepEqual(receipt.tags, [
    ['p', RECIPIENT],
    ['e', ZAPPED_EVENT],
    ['a', '30023:' + 'ef'.repeat(32) + ':post'],
    ['k', '1'],
    ['P', publicKeyOf(PAYER_KEY)],
    ['bolt11', 'lnbc210n1example'],
    ['description', JSON.stringify(event)],
  ]);
  assert.equal(receipt.id, nostrEventId(receipt));
  assert.equal(
    schnorrVerify(Buffer.from(receipt.pubkey, 'hex'), Buffer.from(receipt.id, 'hex'), Buffer.from(receipt.sig, 'hex')),
    true,
  );
  // The description is the zap request, byte for byte: wallets hash it.
  assert.equal(receipt.tags.at(-1)[1], zap.raw);
});

test('a receipt for a zap on a person has no event tag, and never a preimage', () => {
  const receipt = buildZapReceipt({
    zap: parse(zapRequest({ tags: [['p', RECIPIENT]] })),
    invoice: 'lnbc1example',
    paidAtSeconds: 1,
    secretKey: RECEIPT_KEY,
  });
  assert.deepEqual(receipt.tags.map(([name]) => name), ['p', 'P', 'bolt11', 'description']);
  assert.ok(!JSON.stringify(receipt).includes('preimage'));
});

// --- key file --------------------------------------------------------------------

const directory = () => mkdtempSync(join(tmpdir(), 'nostr-key-'));

test('the key is created once, readable by its owner only, then read again', () => {
  const home = directory();
  const path = join(home, 'key');
  const first = loadNostrKey(path);
  assert.equal(first.length, 32);
  assert.equal(statSync(path).mode & 0o777, 0o600);
  assert.match(readFileSync(path, 'utf8'), /^[0-9a-f]{64}\n$/);
  assert.deepEqual(readdirSync(home), ['key']);
  assert.deepEqual(loadNostrKey(path), first);
  assert.deepEqual(loadNostrKey(path), first);
  assert.notDeepEqual(loadNostrKey(join(directory(), 'key')), first);
});

test('whatever bears the name of the draft is removed, never written through', () => {
  // A draft left by a start that was cut short, open to everyone.
  const stale = directory();
  writeFileSync(join(stale, 'key.new'), 'half a k', { mode: 0o644 });
  const first = loadNostrKey(join(stale, 'key'));
  assert.deepEqual(readdirSync(stale), ['key']);
  assert.equal(statSync(join(stale, 'key')).mode & 0o777, 0o600);
  assert.equal(readFileSync(join(stale, 'key'), 'utf8').trim(), first.toString('hex'));

  // A link in its place: the key must not land where the link points to.
  const linked = directory();
  const elsewhere = join(directory(), 'target');
  writeFileSync(elsewhere, 'untouched');
  symlinkSync(elsewhere, join(linked, 'key.new'));
  loadNostrKey(join(linked, 'key'));
  assert.equal(readFileSync(elsewhere, 'utf8'), 'untouched');
  assert.deepEqual(readdirSync(linked), ['key']);
  assert.equal(lstatSync(join(linked, 'key')).isFile(), true);

  // A link in place of the key itself, to nothing: left as it is.
  const dangling = directory();
  symlinkSync(join(dangling, 'nowhere'), join(dangling, 'key'));
  assert.throws(() => loadNostrKey(join(dangling, 'key')), NostrKeyError);
  assert.deepEqual(readdirSync(dangling), ['key']);
  assert.equal(lstatSync(join(dangling, 'key')).isSymbolicLink(), true);
});

test('an existing key file is never replaced, even when it holds no key', () => {
  for (const content of ['', 'not a key\n', '00'.repeat(32), 'ff'.repeat(32), 'AB'.repeat(32), 'ab'.repeat(31)]) {
    const path = join(directory(), 'key');
    writeFileSync(path, content);
    assert.throws(() => loadNostrKey(path), NostrKeyError, content);
    assert.equal(readFileSync(path, 'utf8'), content);
  }
});

test('a key that cannot be stored is reported without a path or a key', { skip: process.getuid?.() === 0 }, () => {
  const home = directory();
  chmodSync(home, 0o500);
  assert.throws(
    () => loadNostrKey(join(home, 'key')),
    (error) => error instanceof NostrKeyError && /cannot create the Nostr key file \(EACCES\)/.test(error.message),
  );
  assert.throws(
    () => loadNostrKey(join(home, 'missing', 'key')),
    (error) => error instanceof NostrKeyError && /\(ENOENT\)/.test(error.message),
  );
  chmodSync(home, 0o700);
  assert.deepEqual(readdirSync(home), []);
});

test('a key file that cannot be read is reported, not replaced', { skip: process.getuid?.() === 0 }, () => {
  const path = join(directory(), 'key');
  writeFileSync(path, 'ab'.repeat(32), { mode: 0o000 });
  chmodSync(path, 0o000);
  assert.throws(() => loadNostrKey(path), /cannot read the Nostr key file \(EACCES\)/);
  chmodSync(path, 0o600);
  assert.equal(readFileSync(path, 'utf8'), 'ab'.repeat(32));
});

// --- relays ----------------------------------------------------------------------

test('relays are compared by host and path', () => {
  assert.equal(relayKey('wss://relay.example'), 'relay.example');
  assert.equal(relayKey('wss://relay.example/'), 'relay.example');
  assert.equal(relayKey('WSS://Relay.Example:443//'), 'relay.example');
  assert.equal(relayKey('wss://relay.example/inbox/'), 'relay.example/inbox');
  assert.equal(relayKey('wss://relay.example:8443'), 'relay.example:8443');
  for (const text of ['ws://relay.example', 'https://relay.example', 'relay.example', '', 'wss://user:pw@relay.example']) {
    assert.equal(relayKey(text), null, text);
  }
});

// The relays are reached the only way the server has: through a SOCKS proxy,
// here a local one that sends every name to this machine, and over TLS, with
// a certificate made for this run.
const certificate = throwawayCertificate(['relay.test']);
trustInThisProcess(certificate.cert);
const socks = createSocksProxy({ route: ({ port }) => ({ host: '127.0.0.1', port }) });
let proxy;
before(async () => {
  await new Promise((resolve) => socks.listen(0, '127.0.0.1', resolve));
  proxy = { host: '127.0.0.1', port: socks.address().port };
});

const servers = [];
after(() => {
  for (const server of servers) server.closeAllConnections?.();
  for (const server of servers) server.close();
  socks.close();
});

function startRelay(options) {
  const server = createServer(certificate, (request, response) => response.writeHead(404).end());
  servers.push(server);
  const events = attachRelay(server, options);
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve({ url: 'wss://relay.test:' + server.address().port, events, server });
    });
  });
}

const publish = (url, event, options = {}) => publishToRelay(url, event, { proxy, ...options });

const sampleReceipt = () =>
  buildZapReceipt({
    zap: parse(zapRequest()),
    invoice: 'lnbc210n1example',
    paidAtSeconds: 1_780_000_123,
    secretKey: RECEIPT_KEY,
  });

test('an event is sent to a relay, which takes it', async () => {
  const relay = await startRelay();
  const receipt = sampleReceipt();
  assert.equal(await publish(relay.url, receipt), true);
  assert.deepEqual(relay.events, [receipt]);
});

test('a relay may talk first: its answer about the event is the one that counts', async () => {
  const relay = await startRelay({
    greeting: [['AUTH', 'challenge'], ['NOTICE', 'hello']],
    answer: (event) => [['OK', 'ff'.repeat(32), true, ''], ['OK', event.id, true, '']],
  });
  assert.equal(await publish(relay.url, sampleReceipt()), true);
});

test('a relay that refuses, babbles, stays silent or is not there counts as a failure', async () => {
  const refusing = await startRelay({ answer: (event) => [['OK', event.id, false, 'blocked: no']] });
  assert.equal(await publish(refusing.url, sampleReceipt()), false);

  const babbling = await startRelay({ answer: () => Array.from({ length: 10 }, () => ['NOTICE', 'x']) });
  assert.equal(await publish(babbling.url, sampleReceipt()), false);

  const garbled = await startRelay({ answer: () => ['not json'] });
  assert.equal(await publish(garbled.url, sampleReceipt()), false);

  // The answer would do, but for how deep it nests.
  const deep = (depth) => (event) => ['["OK","' + event.id + '",true,"",' + nested(depth) + ']'];
  const deepest = await startRelay({ answer: deep(7) });
  assert.equal(await publish(deepest.url, sampleReceipt()), true);
  const tooDeep = await startRelay({ answer: deep(8) });
  assert.equal(await publish(tooDeep.url, sampleReceipt()), false);

  const oversized = await startRelay({ answer: (event) => [['OK', event.id, true, 'x'.repeat(5000)]] });
  assert.equal(await publish(oversized.url, sampleReceipt()), false);

  const silent = await startRelay({ answer: () => [] });
  const startedAt = Date.now();
  assert.equal(await publish(silent.url, sampleReceipt(), { timeoutMs: 300 }), false);
  assert.ok(Date.now() - startedAt < 2000, 'waited past the time limit');

  const closed = await startRelay();
  await new Promise((resolve) => closed.server.close(resolve));
  assert.equal(await publish(closed.url, sampleReceipt(), { timeoutMs: 2000 }), false);
  assert.equal(await publish('not a url', sampleReceipt(), { timeoutMs: 300 }), false);
});

// --- tracker ---------------------------------------------------------------------

const HASH = 'aa'.repeat(32);

function trackerWith({ relays = ['wss://one.example', 'wss://two.example'], payments = {}, maxPending } = {}) {
  const state = { now: 1_780_000_000_000, asked: [], published: [], logs: [], payments };
  const tracker = new ZapTracker({
    phoenixd: {
      async getIncomingPayment(paymentHash) {
        state.asked.push(paymentHash);
        const answer = state.payments[paymentHash];
        if (answer instanceof Error) throw answer;
        return answer ?? { known: true, paid: false, paidAtSeconds: null };
      },
    },
    secretKey: RECEIPT_KEY,
    relays,
    log: (entry) => state.logs.push(entry),
    clock: () => state.now,
    publish: async (url, event) => {
      state.published.push({ url, event });
      return !url.includes('down');
    },
    maxPending,
  });
  const register = (paymentHash = HASH, event = zapRequest(), expiresInSeconds = 3600) =>
    tracker.register({
      paymentHash,
      invoice: 'lnbc-' + paymentHash.slice(0, 4),
      zap: parse(event),
      expiresAtMs: state.now + expiresInSeconds * 1000,
    });
  const advance = async (seconds) => {
    state.now += seconds * 1000;
    await tracker.tick();
  };
  return { tracker, state, register, advance };
}

test('the tracker announces the public key of its secret key', () => {
  const { tracker } = trackerWith();
  assert.equal(tracker.publicKey, schnorrPublicKey(RECEIPT_KEY).toString('hex'));
});

test('an unpaid invoice is asked about less and less often, then forgotten', async () => {
  const { tracker, state, register, advance } = trackerWith();
  register(HASH, zapRequest(), 600);
  await advance(1);
  assert.equal(state.asked.length, 0, 'asked too early');
  const askedAt = [];
  for (let second = 2; second <= 700; second++) {
    const before = state.asked.length;
    await advance(1);
    if (state.asked.length > before) askedAt.push(second);
  }
  assert.deepEqual(askedAt.slice(0, 9), [2, 4, 7, 12, 17, 27, 42, 72, 132]);
  assert.ok(askedAt.every((second, index) => index === 0 || second - askedAt[index - 1] <= 60));
  // One last look after the expiry, then nothing.
  assert.ok(askedAt.at(-1) > 600 && askedAt.at(-1) <= 660);
  assert.equal(tracker.pending.size, 0);
  assert.deepEqual(state.published, []);
  assert.deepEqual(state.logs, []);
});

test('a paid invoice gets one receipt, on every relay, dated when it was paid', async () => {
  const { tracker, state, register, advance } = trackerWith({ relays: ['wss://one.example', 'wss://down.example'] });
  const event = zapRequest({ relays: ['wss://elsewhere.example'] });
  register(HASH, event);
  await advance(2);
  assert.equal(state.published.length, 0);
  state.payments[HASH] = { known: true, paid: true, paidAtSeconds: 1_780_000_003 };
  await advance(2);
  assert.deepEqual(state.published.map(({ url }) => url), ['wss://one.example', 'wss://down.example']);
  const receipt = state.published[0].event;
  assert.equal(receipt.created_at, 1_780_000_003);
  assert.equal(receipt.tags.find(([name]) => name === 'bolt11')[1], 'lnbc-aaaa');
  assert.equal(receipt.tags.find(([name]) => name === 'description')[1], JSON.stringify(event));
  assert.deepEqual(state.published[1].event, receipt);
  assert.deepEqual(state.logs, [{ event: 'zap-receipt', relays: 2, accepted: 1 }]);
  assert.equal(tracker.pending.size, 0);
  // The relay that took it never gets it again. The other one is tried three
  // more times, 10 seconds, 1 minute and 10 minutes apart, then given up.
  for (let second = 0; second < 200; second++) await advance(1);
  assert.deepEqual(state.published.slice(2).map(({ url }) => url), ['wss://down.example', 'wss://down.example']);
  for (let second = 0; second < 3600; second += 10) await advance(10);
  assert.deepEqual(state.published.slice(2).map(({ url }) => url), Array(3).fill('wss://down.example'));
  for (const { event: sent } of state.published) assert.deepEqual(sent, receipt);
  assert.deepEqual(state.logs, [
    { event: 'zap-receipt', relays: 2, accepted: 1 },
    { event: 'zap-receipt', relays: 1, accepted: 0, attempt: 2 },
    { event: 'zap-receipt', relays: 1, accepted: 0, attempt: 3 },
    { event: 'zap-receipt', relays: 1, accepted: 0, attempt: 4 },
    { event: 'zap-receipt-abandoned', relays: 1, reason: 'no relay took it' },
  ]);
  assert.equal(tracker.waiting.length, 0);
});

test('a payer never chooses where the receipt goes', async () => {
  const relays = ['wss://one.example', 'wss://two.example/inbox', 'wss://three.example'];
  const sentTo = async (requested) => {
    const { state, register, advance } = trackerWith({ relays });
    state.payments[HASH] = { known: true, paid: true, paidAtSeconds: 1 };
    register(HASH, zapRequest({ relays: requested }));
    await advance(2);
    return state.published.map(({ url }) => url);
  };
  // Named relays that are on the list, however they are written.
  assert.deepEqual(await sentTo(['wss://two.example/inbox/', 'WSS://ONE.EXAMPLE']), [
    'wss://two.example/inbox',
    'wss://one.example',
  ]);
  assert.deepEqual(await sentTo(['wss://three.example', 'wss://three.example/']), ['wss://three.example']);
  // Anything else is never contacted: the list is used instead.
  for (const requested of [
    [],
    ['wss://attacker.example'],
    ['ws://127.0.0.1:9740', 'wss://10.47.83.2', 'http://169.254.169.254/latest', 'wss://[::1]', 'file:///etc/passwd'],
    ['wss://one.example.attacker.example', 'wss://attacker.example/one.example', 'wss://one.example@attacker.example'],
    ['wss://one.example:8443', 'ws://one.example'],
  ]) {
    assert.deepEqual(await sentTo(requested), relays, JSON.stringify(requested));
  }
  // A named relay on the list does not bring the others along.
  assert.deepEqual(await sentTo(['wss://attacker.example', 'wss://one.example']), ['wss://one.example']);
});

test('phoenixd failing or not knowing the payment only delays the receipt', async () => {
  const { state, register, advance } = trackerWith();
  register();
  state.payments[HASH] = new Error('phoenixd is unreachable');
  await advance(2);
  state.payments[HASH] = { known: false, paid: false, paidAtSeconds: null };
  await advance(2);
  assert.equal(state.published.length, 0);
  state.payments[HASH] = { known: true, paid: true, paidAtSeconds: null };
  await advance(3);
  assert.equal(state.published.length, 2);
  // Without a payment date, the time the payment was seen.
  assert.equal(state.published[0].event.created_at, Math.floor(state.now / 1000));
});

test('a failing publication is logged without the event, and stops nothing', async () => {
  const { tracker, state, register, advance } = trackerWith();
  tracker.publish = async () => {
    throw new Error('boom');
  };
  state.payments[HASH] = { known: true, paid: true, paidAtSeconds: 1 };
  register();
  await advance(2);
  assert.deepEqual(state.logs, [{ event: 'zap-receipt-failed', error: 'boom' }]);
  assert.equal(tracker.pending.size, 0);
});

test('the tracker keeps a bounded number of zaps, the newest ones', async () => {
  const { tracker, register } = trackerWith({ maxPending: 3 });
  const hashes = ['01', '02', '03', '04', '05'].map((byte) => byte.repeat(32));
  for (const hash of hashes) register(hash);
  assert.deepEqual([...tracker.pending.keys()], hashes.slice(2));
  // Asking again for a tracked invoice takes no room.
  register(hashes[4]);
  assert.equal(tracker.pending.size, 3);
});

test('the tracker asks phoenixd about one invoice at a time', async () => {
  const state = { running: 0, most: 0, asked: 0, now: 0 };
  const tracker = new ZapTracker({
    phoenixd: {
      async getIncomingPayment() {
        state.asked += 1;
        state.running += 1;
        state.most = Math.max(state.most, state.running);
        await new Promise((resolve) => setTimeout(resolve, 5));
        state.running -= 1;
        return { known: true, paid: false, paidAtSeconds: null };
      },
    },
    secretKey: RECEIPT_KEY,
    relays: ['wss://one.example'],
    proxy: { host: '127.0.0.1', port: 9 },
    clock: () => state.now,
  });
  for (const byte of ['01', '02', '03', '04']) {
    tracker.register({ paymentHash: byte.repeat(32), invoice: 'x', zap: parse(zapRequest()), expiresAtMs: 1e7 });
  }
  state.now = 10_000;
  await Promise.all([tracker.tick(), tracker.tick(), tracker.tick()]);
  assert.equal(state.asked, 4);
  assert.equal(state.most, 1);
});

test('the signed event of the helper verifies', () => {
  const event = signEvent(PAYER_KEY, { kind: 1, tags: [], content: 'hello' });
  assert.equal(schnorrVerify(Buffer.from(event.pubkey, 'hex'), Buffer.from(event.id, 'hex'), Buffer.from(event.sig, 'hex')), true);
});
