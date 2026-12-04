// tools/check-address.mjs against the real server, with `fetch` wired to it
// in place of the public host names.

import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';

import { checkAddress } from '../tools/check-address.mjs';
import { fakeInvoice } from './helpers/fake-invoice.mjs';
import { ZapTracker, createHttpServer, decodeInvoice, loadConfig, sha256Hex } from './helpers/load-server.mjs';
import { RECEIPT_KEY, publicKeyOf } from './helpers/zap-request.mjs';

const config = loadConfig({
  LNURL_IDENTIFIER: 'sats@pandul.fr',
  LNURL_PUBLIC_BASE_URL: 'https://pay.example.org',
  PHOENIXD_URL: 'http://unused',
  PHOENIXD_PASSWORD: 'unused',
});

// What the stand-in for phoenixd puts in its invoices.
let invoiceOverrides = {};
const phoenixd = {
  createInvoice: async ({ amountSat, descriptionHash, expirySeconds }) =>
    fakeInvoice({
      amountSat,
      descriptionHash,
      expirySeconds,
      timestamp: Math.floor(Date.now() / 1000),
      ...invoiceOverrides,
    }),
};

const server = createHttpServer({ config, phoenixd });
let local;
const requested = [];

// Both public hosts (the website and the callback host) reach the server.
async function fetchImpl(url, init) {
  requested.push(url);
  const { pathname, search } = new URL(url);
  return fetch(local + pathname + search, init);
}

before(async () => {
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  local = 'http://127.0.0.1:' + server.address().port;
});

after(() => {
  server.close();
  server.closeAllConnections();
});

test('a working address passes, with the minimum amount by default', async () => {
  requested.length = 0;
  const facts = await checkAddress('sats@pandul.fr', { fetchImpl });
  assert.deepEqual(requested, [
    'https://pandul.fr/.well-known/lnurlp/sats',
    'https://pay.example.org/lnurlp/sats/callback?amount=1000',
  ]);
  assert.equal(facts.length, 5);
  assert.match(facts[3], /invoice for 1 sat on "bc", valid 3600 s/);
});

test('a chosen amount is used', async () => {
  requested.length = 0;
  await checkAddress('sats@pandul.fr', { amountSat: 21, fetchImpl });
  assert.match(requested[1], /amount=21000$/);
  await assert.rejects(checkAddress('sats@pandul.fr', { amountSat: 3_000_000, fetchImpl }), /outside the range/);
});

test('an address the server does not serve fails', async () => {
  await assert.rejects(checkAddress('other@example.org', { fetchImpl }), /answered an error: Not found/);
  await assert.rejects(checkAddress('not an address', { fetchImpl }), /not a Lightning address/);
});

test('an invoice on the wrong network fails', async () => {
  await assert.rejects(checkAddress('sats@pandul.fr', { network: 'tb', fetchImpl }), /network is "bc", expected "tb"/);
});

test('a lookup that names another address fails', async () => {
  const lying = async (url, init) => {
    const response = await fetchImpl(url, init);
    if (!url.includes('.well-known')) return response;
    const body = await response.json();
    body.metadata = body.metadata.replace('sats@pandul.fr', 'sats@example.org');
    return Response.json(body);
  };
  await assert.rejects(checkAddress('sats@pandul.fr', { fetchImpl: lying }), /does not name sats@pandul.fr/);
});

test('a lookup whose metadata differs from the server one fails on the invoice', async () => {
  // The static file of the website drifted from the server configuration.
  const drifted = async (url, init) => {
    const response = await fetchImpl(url, init);
    if (!url.includes('.well-known')) return response;
    const body = await response.json();
    body.metadata = body.metadata.replace('Payment to', 'Donation to');
    return Response.json(body);
  };
  await assert.rejects(checkAddress('sats@pandul.fr', { fetchImpl: drifted }), /description hash is not the hash of the metadata/);
});

// --- The message the payer reads ----------------------------------------------

// The website serves a file written by hand, and the app builds the metadata
// from its own configuration: two copies of one string, which a wallet
// compares through a hash. The accented letter is where they could part.
const ACCENT = String.fromCodePoint(0xef);
const MESSAGE = 'Sats for Lo' + ACCENT + 'c (Pandul). Thanks!';
const messageServer = createHttpServer({
  config: loadConfig({
    LNURL_IDENTIFIER: 'sats@pandul.fr',
    LNURL_PUBLIC_BASE_URL: 'https://pay.example.org',
    LNURL_DESCRIPTION: MESSAGE,
    PHOENIXD_URL: 'http://unused',
    PHOENIXD_PASSWORD: 'unused',
    INVOICE_RATE_PER_CLIENT_BURST: '100',
  }),
  phoenixd,
});
let messageLocal;

before(async () => {
  await new Promise((resolve) => messageServer.listen(0, '127.0.0.1', resolve));
  messageLocal = 'http://127.0.0.1:' + messageServer.address().port;
});

after(() => {
  messageServer.close();
  messageServer.closeAllConnections();
});

// The file of the website, as the text it is, with `text` for the payer. The
// metadata is a string inside the file: JSON inside JSON.
const websiteFile = (text, encode = JSON.stringify) =>
  '{"tag":"payRequest","callback":"https://pay.example.org/lnurlp/sats/callback","minSendable":1000,' +
  '"maxSendable":2000000000,"metadata":' +
  encode('[["text/identifier","sats@pandul.fr"],["text/plain","' + text + '"]]') +
  ',"commentAllowed":255}';

// The website answers with that file, the callback host with the app.
const withWebsiteFile = (file) => async (url, init) => {
  const { pathname, search } = new URL(url);
  if (pathname.startsWith('/.well-known/')) {
    return new Response(file, { headers: { 'content-type': 'application/json' } });
  }
  return fetch(messageLocal + pathname + search, init);
};

test('the app and a website file that carry the same message pass', async () => {
  const file = websiteFile(MESSAGE);
  assert.ok(Buffer.from(file, 'utf8').includes(Buffer.from([0xc3, 0xaf])));
  const facts = await checkAddress('sats@pandul.fr', { fetchImpl: withWebsiteFile(file) });
  assert.equal(facts[4], 'invoice commits to the metadata of the lookup');
  // The file may escape the letter for its own JSON: a wallet reads the same
  // string out of it.
  const escaped = websiteFile(MESSAGE, (metadata) => JSON.stringify(metadata).replace(ACCENT, '\\u00ef'));
  assert.ok(escaped.includes('Lo\\u00efc') && !escaped.includes(ACCENT));
  assert.equal((await checkAddress('sats@pandul.fr', { fetchImpl: withWebsiteFile(escaped) })).length, 5);
});

test('a website file that still carries the message of the version before fails on the invoice', async () => {
  // What a payer meets between the update of the app and the one of the file.
  await assert.rejects(
    checkAddress('sats@pandul.fr', { fetchImpl: withWebsiteFile(websiteFile('Sats for pandul.fr')) }),
    /description hash is not the hash of the metadata/,
  );
});

test('a website file that writes the accented letter another way fails on the invoice', async () => {
  const fails = (text) =>
    assert.rejects(
      checkAddress('sats@pandul.fr', { fetchImpl: withWebsiteFile(websiteFile(text)) }),
      /description hash is not the hash of the metadata/,
      text,
    );
  // A plain letter followed by a combining mark: the same on a screen.
  const decomposed = MESSAGE.normalize('NFD');
  assert.notEqual(decomposed, MESSAGE);
  assert.equal(decomposed.normalize('NFC'), MESSAGE);
  await fails(decomposed);
  // An escape inside the metadata itself: it reads as the same letter once
  // the metadata is parsed, and stays an escape, six other bytes, in the
  // string the wallet hashes.
  const escapedInside = MESSAGE.replace(ACCENT, '\\u00ef');
  assert.equal(JSON.parse('"' + escapedInside + '"'), MESSAGE);
  await fails(escapedInside);
  await fails(MESSAGE.replace(ACCENT, 'i'));
});

// --- Nostr zaps ----------------------------------------------------------------

const RECEIPT_PUBKEY = publicKeyOf(RECEIPT_KEY);
// No invoice is paid here: no receipt leaves, and nothing listens at the proxy.
const zaps = new ZapTracker({
  phoenixd,
  secretKey: RECEIPT_KEY,
  relays: ['wss://relay.example'],
  proxy: { host: '127.0.0.1', port: 9 },
});
// Many checks come from one address here: more room than one payer gets.
const zapConfig = loadConfig({
  LNURL_IDENTIFIER: 'sats@pandul.fr',
  LNURL_PUBLIC_BASE_URL: 'https://pay.example.org',
  PHOENIXD_URL: 'http://unused',
  PHOENIXD_PASSWORD: 'unused',
  INVOICE_RATE_PER_CLIENT_BURST: '100',
});
const zapServer = createHttpServer({ config: { ...zapConfig, nostrPubkey: RECEIPT_PUBKEY }, phoenixd, zaps });
let zapLocal;

before(async () => {
  await new Promise((resolve) => zapServer.listen(0, '127.0.0.1', resolve));
  zapLocal = 'http://127.0.0.1:' + zapServer.address().port;
});

after(() => {
  zapServer.close();
  zapServer.closeAllConnections();
});

// `lookupFrom` and `callbackFrom`: which of the two servers stands behind the
// website and behind the callback host. `edit` changes the lookup on its way.
function wired({ lookupFrom, callbackFrom, edit = null }) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push(url);
    const { pathname, search } = new URL(url);
    const isLookup = pathname.startsWith('/.well-known/');
    const response = await fetch((isLookup ? lookupFrom : callbackFrom) + pathname + search, init);
    if (!isLookup || edit === null) return response;
    const body = await response.json();
    edit(body);
    return Response.json(body);
  };
  return { calls, fetchImpl };
}

test('an address that takes zaps gets a zap request, and its invoice is checked', async () => {
  const { calls, fetchImpl: zapFetch } = wired({ lookupFrom: zapLocal, callbackFrom: zapLocal });
  const facts = await checkAddress('sats@pandul.fr', { fetchImpl: zapFetch });
  assert.equal(facts.length, 7);
  assert.equal(facts[5], 'zap request accepted for the receipt key ' + RECEIPT_PUBKEY);
  assert.equal(facts[6], 'zap invoice commits to the zap request');
  assert.equal(calls.length, 3);
  const sent = new URL(calls[2]).searchParams;
  assert.equal(sent.get('amount'), '1000');
  const event = JSON.parse(sent.get('nostr'));
  assert.equal(event.kind, 9734);
  assert.deepEqual(event.tags.find(([name]) => name === 'P'), ['P', RECEIPT_PUBKEY]);
  assert.deepEqual(event.tags.find(([name]) => name === 'amount'), ['amount', '1000']);
  // A key made for this call: never the same twice.
  await checkAddress('sats@pandul.fr', { fetchImpl: zapFetch });
  assert.notEqual(JSON.parse(new URL(calls[5]).searchParams.get('nostr')).pubkey, event.pubkey);
});

test('a receipt key can be checked before the website announces it', async () => {
  // The website still serves the lookup of the version before.
  const { fetchImpl: before } = wired({ lookupFrom: local, callbackFrom: zapLocal });
  assert.equal((await checkAddress('sats@pandul.fr', { fetchImpl: before })).length, 5);
  const facts = await checkAddress('sats@pandul.fr', { fetchImpl: before, nostrPubkey: RECEIPT_PUBKEY });
  assert.equal(facts[5], 'zap request accepted for the receipt key ' + RECEIPT_PUBKEY);

  await assert.rejects(
    checkAddress('sats@pandul.fr', { fetchImpl: before, nostrPubkey: 'ee'.repeat(32) }),
    /answered an error: the zap request names another receipt key/,
  );
  await assert.rejects(
    checkAddress('sats@pandul.fr', { fetchImpl: before, nostrPubkey: 'npub1notakey' }),
    /not 64 hex digits/,
  );
});

test('a website that announces another key than the one of the server fails', async () => {
  const { fetchImpl: wrongKey } = wired({
    lookupFrom: zapLocal,
    callbackFrom: zapLocal,
    edit: (body) => (body.nostrPubkey = 'ee'.repeat(32)),
  });
  await assert.rejects(checkAddress('sats@pandul.fr', { fetchImpl: wrongKey }), /names another receipt key/);

  const { fetchImpl: noKey } = wired({
    lookupFrom: zapLocal,
    callbackFrom: zapLocal,
    edit: (body) => (body.nostrPubkey = 'REPLACE_WITH_THE_KEY_SHOWN_BY_THE_APP'),
  });
  await assert.rejects(checkAddress('sats@pandul.fr', { fetchImpl: noKey }), /allowsNostr without a valid nostrPubkey/);
});

test('a website that announces zaps a server does not take fails', async () => {
  const { fetchImpl: ahead } = wired({ lookupFrom: zapLocal, callbackFrom: local });
  await assert.rejects(checkAddress('sats@pandul.fr', { fetchImpl: ahead }), /ignored the zap request/);
});

test('the zap invoice of the checker commits to the zap request it sent', async () => {
  const { calls, fetchImpl: zapFetch } = wired({ lookupFrom: zapLocal, callbackFrom: zapLocal });
  await checkAddress('sats@pandul.fr', { fetchImpl: zapFetch });
  const raw = new URL(calls[2]).searchParams.get('nostr');
  const answer = await (await fetch(zapLocal + '/lnurlp/sats/callback?amount=1000&nostr=' + encodeURIComponent(raw))).json();
  assert.equal(decodeInvoice(answer.pr).descriptionHash, sha256Hex(raw));
});
