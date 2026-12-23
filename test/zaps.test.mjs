// Nostr zaps over real sockets: an HTTP client, the LNURL server, a stand-in
// for phoenixd that can mark an invoice as paid, and a local relay behind a
// local SOCKS proxy, the only way the server has to it.

import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { createServer as createTlsServer } from 'node:https';
import { after, before, beforeEach, test } from 'node:test';

import { fakeInvoice } from './helpers/fake-invoice.mjs';
import {
  PhoenixdClient,
  PhoenixdError,
  ZapTracker,
  createHttpServer,
  decodeInvoice,
  loadConfig,
  nostrEventId,
  schnorrVerify,
  sha256Hex,
} from './helpers/load-server.mjs';
import { attachRelay } from './helpers/relay.mjs';
import { createSocksProxy } from './helpers/socks.mjs';
import { throwawayCertificate, trustInThisProcess } from './helpers/tls.mjs';
import { PAYER_KEY, RECEIPT_KEY, RECIPIENT, ZAPPED_EVENT, publicKeyOf, zapRequest } from './helpers/zap-request.mjs';

const PASSWORD = 'limited-access-test-password';
const RECEIPT_PUBKEY = publicKeyOf(RECEIPT_KEY);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function listen(server) {
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve('127.0.0.1:' + server.address().port));
  });
}

// --- stand-in for phoenixd ---------------------------------------------------

// `unknownStatus`: what an unknown payment hash gets. phoenixd 0.9.3 answers 404.
const phoenixd = { calls: [], payments: new Map(), unknownStatus: 404 };

const phoenixdServer = createServer((request, response) => {
  let body = '';
  request.on('data', (chunk) => (body += chunk));
  request.on('end', () => {
    const call = {
      method: request.method,
      path: request.url,
      authorization: request.headers.authorization,
      form: Object.fromEntries(new URLSearchParams(body)),
    };
    phoenixd.calls.push(call);
    if (call.authorization !== 'Basic ' + Buffer.from('lnurl:' + PASSWORD).toString('base64')) {
      response.writeHead(401).end('Invalid authentication');
      return;
    }
    const json = (value) => {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify(value));
    };
    if (request.method === 'POST' && request.url === '/createinvoice') {
      const preimage = randomBytes(32);
      const paymentHash = createHash('sha256').update(preimage).digest('hex');
      const invoice = fakeInvoice({
        amountSat: call.form.amountSat,
        descriptionHash: call.form.descriptionHash,
        expirySeconds: Number(call.form.expirySeconds),
        paymentHash,
      });
      phoenixd.payments.set(paymentHash, {
        subType: 'lightning',
        paymentHash,
        // phoenixd gives the preimage away, paid or not.
        preimage: preimage.toString('hex'),
        externalId: call.form.externalId ?? null,
        invoice,
        isPaid: false,
        isExpired: false,
        completedAt: null,
        createdAt: Date.now(),
      });
      return json({ amountSat: Number(call.form.amountSat), paymentHash, serialized: invoice });
    }
    const match = /^\/payments\/incoming\/([0-9a-f]{64})$/.exec(request.url);
    if (request.method === 'GET' && match) {
      const payment = phoenixd.payments.get(match[1]);
      if (!payment) return response.writeHead(phoenixd.unknownStatus).end();
      return json(payment.answer ?? payment);
    }
    response.writeHead(404).end('Not found');
  });
});

function pay(invoice, completedAt = Date.now()) {
  const payment = phoenixd.payments.get(decodeInvoice(invoice).paymentHash);
  payment.isPaid = true;
  payment.completedAt = completedAt;
  return payment;
}

// --- relay and server under test ---------------------------------------------

const certificate = throwawayCertificate(['relay.test']);
trustInThisProcess(certificate.cert);
const relayServer = createTlsServer(certificate, (request, response) => response.writeHead(404).end());
const relayEvents = attachRelay(relayServer);
const relay = { connections: 0 };
relayServer.on('connection', () => (relay.connections += 1));
let relayUrl;
// The proxy sends every name to this machine. It can be stopped and started
// again at the same address.
let socks = null;
let proxy;
async function startProxy(port = 0) {
  socks = createSocksProxy({ route: ({ port: asked }) => ({ host: '127.0.0.1', port: asked }) });
  await new Promise((resolve) => socks.listen(port, '127.0.0.1', resolve));
  proxy = { host: '127.0.0.1', port: socks.address().port };
}
async function stopProxy() {
  const server = socks;
  socks = null;
  server.closeAllConnections?.();
  await new Promise((resolve) => server.close(resolve));
}
let phoenixdUrl;
const running = [];
const trackers = [];

// Time runs fifty times faster for the tracker: its first look at an invoice,
// two seconds after it was handed out, comes after forty milliseconds.
function fastClock() {
  const startedAt = Date.now();
  return () => startedAt + (Date.now() - startedAt) * 50;
}

async function start(env = {}, { zaps = true, role } = {}) {
  const loaded = loadConfig({
    LNURL_IDENTIFIER: 'sats@pandul.fr',
    LNURL_PUBLIC_BASE_URL: 'https://pay.example.org',
    LNURL_DESCRIPTION: 'Sats for Loïc (Pandul). Thanks!',
    PHOENIXD_URL: phoenixdUrl,
    PHOENIXD_PASSWORD: PASSWORD,
    PHOENIXD_TIMEOUT_MS: '300',
    ...env,
  });
  const logs = [];
  const log = (entry) => logs.push(entry);
  const client = new PhoenixdClient({
    baseUrl: loaded.phoenixdUrl,
    password: loaded.phoenixdPassword,
    timeoutMs: loaded.phoenixdTimeoutMs,
  });
  let tracker = null;
  if (zaps) {
    tracker = new ZapTracker({
      phoenixd: client,
      secretKey: RECEIPT_KEY,
      relays: [relayUrl],
      proxy,
      log,
      clock: fastClock(),
    });
    tracker.start(5);
    trackers.push(tracker);
  }
  const config = { ...loaded, nostrPubkey: zaps ? RECEIPT_PUBKEY : null };
  const server = createHttpServer({ config, phoenixd: client, zaps: tracker, log, role });
  running.push(server);
  return { base: 'http://' + (await listen(server)), config, logs, tracker, client };
}

async function get(url) {
  const response = await fetch(url);
  const text = await response.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    // Not JSON: the caller asserts on the status.
  }
  return { status: response.status, json, text };
}

const callbackUrl = (base, event, amountMsat = 21_000, extra = '') =>
  base + '/lnurlp/sats/callback?amount=' + amountMsat + '&nostr=' + encodeURIComponent(JSON.stringify(event)) + extra;

async function waitFor(condition, label, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (condition()) return;
    await sleep(10);
  }
  assert.fail('timed out waiting for ' + label);
}

before(async () => {
  phoenixdUrl = 'http://' + (await listen(phoenixdServer));
  relayUrl = 'wss://relay.test:' + (await listen(relayServer)).split(':')[1];
  await startProxy();
});

beforeEach(async () => {
  // The trackers of the tests before would go on asking about their invoices.
  for (const tracker of trackers.splice(0)) tracker.stop();
  await sleep(30);
  phoenixd.calls.length = 0;
  phoenixd.payments.clear();
  phoenixd.unknownStatus = 404;
  relayEvents.length = 0;
  relay.connections = 0;
  if (socks === null) await startProxy(proxy.port);
  socks.requests.length = 0;
});

after(() => {
  for (const tracker of trackers) tracker.stop();
  for (const server of [...running, phoenixdServer, relayServer]) {
    server.close();
    server.closeAllConnections();
  }
  socks?.close();
});

const invoiceCalls = () => phoenixd.calls.filter(({ path }) => path === '/createinvoice');

// --- pay request -------------------------------------------------------------

test('the pay request announces zaps and the receipt key, on both listeners', async () => {
  for (const role of ['lnurl', 'status']) {
    const { base } = await start({}, { role });
    const { status, json } = await get(base + '/.well-known/lnurlp/sats');
    assert.equal(status, 200);
    assert.equal(json.allowsNostr, true, role);
    assert.equal(json.nostrPubkey, RECEIPT_PUBKEY, role);
    assert.equal(json.tag, 'payRequest');
  }
});

test('without a receipt key the pay request says nothing about zaps', async () => {
  const { base } = await start({}, { zaps: false });
  const { json } = await get(base + '/.well-known/lnurlp/sats');
  assert.equal('allowsNostr' in json, false);
  assert.equal('nostrPubkey' in json, false);
});

// --- zap request to receipt --------------------------------------------------

test('a zap request gets an invoice that commits to it, and a receipt once paid', async () => {
  const { base, logs } = await start();
  const event = zapRequest({ content: 'great post', relays: [relayUrl], extraTags: [['k', '1']] });
  const raw = JSON.stringify(event);
  const response = await get(callbackUrl(base, event));
  assert.equal(response.status, 200);
  assert.deepEqual(Object.keys(response.json).sort(), ['pr', 'routes']);

  // NIP-57: the description of the invoice is the zap request, and nothing else.
  const invoice = decodeInvoice(response.json.pr);
  assert.equal(invoice.amountMsat, 21_000n);
  assert.equal(invoice.descriptionHash, sha256Hex(raw));
  const [created] = invoiceCalls();
  assert.equal(created.form.descriptionHash, sha256Hex(raw));
  assert.equal(created.form.amountSat, '21');
  assert.equal(created.form.externalId, 'great post');

  // Not paid: asked about, no receipt.
  await waitFor(() => phoenixd.calls.some(({ path }) => path.startsWith('/payments/incoming/')), 'a first look');
  assert.deepEqual(relayEvents, []);

  const paidAt = Date.now() - 4321;
  const payment = pay(response.json.pr, paidAt);
  await waitFor(() => relayEvents.length > 0, 'the receipt');
  const [receipt] = relayEvents;
  assert.equal(receipt.kind, 9735);
  assert.equal(receipt.pubkey, RECEIPT_PUBKEY);
  assert.equal(receipt.content, '');
  assert.equal(receipt.created_at, Math.floor(paidAt / 1000));
  assert.deepEqual(receipt.tags, [
    ['p', RECIPIENT],
    ['e', ZAPPED_EVENT],
    ['k', '1'],
    ['P', publicKeyOf(PAYER_KEY)],
    ['bolt11', response.json.pr],
    ['description', raw],
  ]);
  assert.equal(receipt.id, nostrEventId(receipt));
  assert.equal(
    schnorrVerify(Buffer.from(receipt.pubkey, 'hex'), Buffer.from(receipt.id, 'hex'), Buffer.from(receipt.sig, 'hex')),
    true,
  );
  // What a wallet checks: the invoice of the receipt commits to its description.
  const description = receipt.tags.find(([name]) => name === 'description')[1];
  assert.equal(decodeInvoice(receipt.tags.find(([name]) => name === 'bolt11')[1]).descriptionHash, sha256Hex(description));

  // The preimage phoenixd hands over goes nowhere.
  await waitFor(() => logs.some((entry) => entry.event === 'zap-receipt'), 'the receipt log line');
  const said = JSON.stringify([relayEvents, logs]);
  assert.ok(!said.includes(payment.preimage));
  assert.deepEqual(logs.find((entry) => entry.event === 'zap-receipt'), { event: 'zap-receipt', relays: 1, accepted: 1 });

  // One receipt, and the invoice is not asked about again.
  const asked = phoenixd.calls.length;
  await sleep(300);
  assert.equal(relayEvents.length, 1);
  assert.equal(phoenixd.calls.length, asked);
});

test('the tracker speaks to phoenixd with the limited password, about that invoice only', async () => {
  const { base } = await start();
  const response = await get(callbackUrl(base, zapRequest()));
  const { paymentHash } = decodeInvoice(response.json.pr);
  await waitFor(() => phoenixd.calls.length >= 2, 'a first look');
  const looks = phoenixd.calls.filter(({ path }) => path !== '/createinvoice');
  for (const look of looks) {
    assert.equal(look.method, 'GET');
    assert.equal(look.path, '/payments/incoming/' + paymentHash);
    assert.equal(look.authorization, 'Basic ' + Buffer.from('lnurl:' + PASSWORD).toString('base64'));
  }
});

test('the logs of a zap hold neither the payer, the message nor the event', async () => {
  const { base, logs } = await start();
  const event = zapRequest({ content: 'a private word' });
  const response = await get(callbackUrl(base, event));
  pay(response.json.pr);
  await waitFor(() => logs.some((entry) => entry.event === 'zap-receipt'), 'the receipt log line');
  const callbackLine = logs.find((entry) => entry.route === 'callback');
  assert.deepEqual(Object.keys(callbackLine).sort(), ['amountSat', 'comment', 'method', 'ms', 'route', 'status', 'zap']);
  assert.equal(callbackLine.zap, true);
  const said = JSON.stringify(logs);
  for (const value of [event.pubkey, event.id, event.sig, 'a private word', RECIPIENT, response.json.pr]) {
    assert.ok(!said.includes(value), 'the logs contain ' + value.slice(0, 12));
  }
});

test('a plain payment is unchanged next to zaps, and gets no receipt', async () => {
  const { base, config } = await start();
  const response = await get(base + '/lnurlp/sats/callback?amount=21000&comment=hello');
  assert.equal(response.status, 200);
  assert.equal(decodeInvoice(response.json.pr).descriptionHash, sha256Hex(config.metadata));
  assert.equal(invoiceCalls()[0].form.externalId, 'hello');
  pay(response.json.pr);
  await sleep(300);
  assert.deepEqual(relayEvents, []);
  assert.deepEqual(phoenixd.calls.map(({ path }) => path), ['/createinvoice'], 'phoenixd was asked about a plain invoice');
});

test('the comment of the query wins over the message of the zap request', async () => {
  const { base } = await start();
  await get(callbackUrl(base, zapRequest({ content: 'in the event' }), 21_000, '&comment=in%20the%20query'));
  assert.equal(invoiceCalls()[0].form.externalId, 'in the query');
  const long = 'x'.repeat(400);
  await get(callbackUrl(base, zapRequest({ content: long })));
  assert.equal(invoiceCalls()[1].form.externalId, 'x'.repeat(255));
});

test('a zap request with a long message in any script fits in the URL', async () => {
  const { base } = await start();
  for (const character of ['a', 'é', '語', '\u{1f64f}']) {
    const response = await get(callbackUrl(base, zapRequest({ content: character.repeat(255) })));
    assert.equal(response.status, 200, character);
  }
});

// --- the proxy ---------------------------------------------------------------

test('the receipt of a paid zap reaches the relay through the proxy alone', async () => {
  const { base } = await start();
  const response = await get(callbackUrl(base, zapRequest()));
  pay(response.json.pr);
  await waitFor(() => relayEvents.length > 0, 'the receipt');
  // One connection to the relay, the one the proxy made for the server, which
  // gave it the name of the relay and no address.
  assert.equal(relay.connections, 1);
  assert.deepEqual(
    socks.requests.map(({ type, host, port }) => [type, host, port]),
    [['name', 'relay.test', Number(new URL(relayUrl).port)]],
  );
});

test('with the proxy down a paid zap gets no receipt; once it is back, the receipt leaves', async () => {
  const { base, logs } = await start();
  await stopProxy();
  const response = await get(callbackUrl(base, zapRequest()));
  assert.equal(response.status, 200, 'the invoice does not wait for the proxy');
  pay(response.json.pr);
  await waitFor(() => logs.some((entry) => entry.event === 'zap-receipt'), 'the first try');
  assert.deepEqual(
    logs.filter((entry) => entry.event?.startsWith('zap-')),
    [
      { event: 'zap-relay-failed', relay: new URL(relayUrl).host, reason: 'proxy unreachable' },
      { event: 'zap-receipt', relays: 1, accepted: 0 },
    ],
  );
  await sleep(100);
  assert.equal(relay.connections, 0, 'the relay was connected to without the proxy');
  assert.deepEqual(relayEvents, []);

  // The next tries come ten seconds, then a minute after the first, for a
  // tracker whose clock runs fifty times faster: the second or the third
  // finds the proxy back.
  await startProxy(proxy.port);
  await waitFor(() => relayEvents.length > 0, 'the receipt, at a later try', 5000);
  await waitFor(() => logs.some((entry) => entry.accepted === 1), 'the log line of that try');
  const { attempt } = logs.find((entry) => entry.accepted === 1);
  assert.ok(attempt === 2 || attempt === 3, 'try ' + attempt);
  assert.deepEqual(logs.find((entry) => entry.accepted === 1), { event: 'zap-receipt', relays: 1, accepted: 1, attempt });
  assert.equal(relayEvents.length, 1);
  assert.equal(relayEvents[0].kind, 9735);
  assert.equal(relay.connections, 1);
  assert.deepEqual(socks.requests.map(({ type, host }) => [type, host]), [['name', 'relay.test']]);
});

// --- refusals ----------------------------------------------------------------

test('an invalid zap request is refused and never reaches phoenixd', async () => {
  const { base } = await start({ INVOICE_RATE_PER_CLIENT_BURST: '50' });
  const cases = [
    [zapRequest({ kind: 1 }), /kind 9734/],
    [zapRequest({ amountMsat: 99_000 }), /amount differs/],
    [zapRequest({ tags: [['relays', 'wss://relay.example']] }), /no "p" tag/],
    [zapRequest({ extraTags: [['p', 'ee'.repeat(32)]] }), /more than one "p"/],
    [zapRequest({ extraTags: [['P', 'ee'.repeat(32)]] }), /another receipt key/],
    [zapRequest({ change: (event) => (event.content = 'changed') }), /id does not match/],
    [zapRequest({ change: (event) => (event.sig = '00'.repeat(64)) }), /signature is not valid/],
    [zapRequest({ change: (event) => (event.sig = zapRequest({ content: 'other' }).sig) }), /signature is not valid/],
  ];
  for (const [event, reason] of cases) {
    const response = await get(callbackUrl(base, event));
    assert.equal(response.status, 400, String(reason));
    assert.equal(response.json.status, 'ERROR');
    assert.match(response.json.reason, reason);
  }
  for (const [query, reason] of [
    ['&nostr=not-json', /not valid JSON/],
    ['&nostr=%7B%7D', /kind 9734/],
    ['&nostr=%E0%A4%A', /not URI-encoded/],
    ['&nostr=', /not valid JSON/],
    ['&nostr=' + encodeURIComponent('{"tags":' + '['.repeat(20) + ']'.repeat(20) + '}'), /not valid JSON/],
  ]) {
    const response = await get(base + '/lnurlp/sats/callback?amount=21000' + query);
    assert.equal(response.status, 400, query);
    assert.match(response.json.reason, reason);
  }
  const twice = await get(callbackUrl(base, zapRequest(), 21_000, '&nostr=' + encodeURIComponent(JSON.stringify(zapRequest()))));
  assert.equal(twice.status, 400);
  assert.match(twice.json.reason, /more than once/);
  assert.equal(phoenixd.calls.length, 0);
  assert.deepEqual(relayEvents, []);
});

test('the amount is checked before the zap request', async () => {
  const { base } = await start();
  const response = await get(callbackUrl(base, zapRequest({ amountMsat: 1500 }), 1500));
  assert.equal(response.status, 400);
  assert.match(response.json.reason, /whole number of satoshis/);
});

test('a server that takes no zaps treats a zap request as a plain payment', async () => {
  const { base, config } = await start({}, { zaps: false });
  for (const event of [zapRequest(), zapRequest({ kind: 1 })]) {
    const response = await get(callbackUrl(base, event));
    assert.equal(response.status, 200);
    assert.equal(decodeInvoice(response.json.pr).descriptionHash, sha256Hex(config.metadata));
  }
  await sleep(200);
  assert.deepEqual(phoenixd.calls.map(({ path }) => path), ['/createinvoice', '/createinvoice']);
});

test('forged zap requests cost no more signature checks than the shared budget of invoices', async () => {
  const { base } = await start({
    INVOICE_RATE_PER_CLIENT_BURST: '50',
    INVOICE_RATE_GLOBAL_BURST: '3',
    INVOICE_RATE_GLOBAL_PER_MINUTE: '1',
  });
  const forged = () => zapRequest({ change: (event) => (event.sig = '11'.repeat(64)) });
  const statuses = [];
  for (let round = 0; round < 6; round++) statuses.push((await get(callbackUrl(base, forged()))).status);
  assert.deepEqual(statuses, [400, 400, 400, 429, 429, 429]);
  // Requests that are not even events never spend that budget.
  const { base: other } = await start({ INVOICE_RATE_PER_CLIENT_BURST: '50', INVOICE_RATE_GLOBAL_BURST: '1' });
  for (let round = 0; round < 5; round++) {
    assert.equal((await get(other + '/lnurlp/sats/callback?amount=21000&nostr=%7B%7D')).status, 400);
  }
  assert.equal((await get(callbackUrl(other, zapRequest()))).status, 200);
  assert.equal(invoiceCalls().length, 1);
});

test('a URL longer than a zap request can be is refused', async () => {
  const { base } = await start();
  const response = await get(callbackUrl(base, zapRequest(), 21_000, '&x=' + 'a'.repeat(8192)));
  assert.equal(response.status, 414);
  assert.equal(phoenixd.calls.length, 0);
});

// --- phoenixd client ---------------------------------------------------------

test('the client reads whether an invoice was paid, and never its preimage', async () => {
  const { base, client } = await start({}, { zaps: false });
  for (const status of [404, 204]) {
    phoenixd.unknownStatus = status;
    const unknown = await client.getIncomingPayment('ee'.repeat(32));
    assert.deepEqual(unknown, { known: false, paid: false, paidAtSeconds: null }, String(status));
  }
  phoenixd.unknownStatus = 500;
  await assert.rejects(client.getIncomingPayment('ee'.repeat(32)), /phoenixd answered HTTP 500/);

  const response = await get(base + '/lnurlp/sats/callback?amount=21000');
  const { paymentHash } = decodeInvoice(response.json.pr);
  assert.deepEqual(await client.getIncomingPayment(paymentHash), { known: true, paid: false, paidAtSeconds: null });

  pay(response.json.pr, 1_780_000_123_456);
  const paid = await client.getIncomingPayment(paymentHash);
  assert.deepEqual(paid, { known: true, paid: true, paidAtSeconds: 1_780_000_123 });
  assert.ok(!JSON.stringify(paid).includes(phoenixd.payments.get(paymentHash).preimage));
});

test('an answer about another payment, or an unreadable one, is an error', async () => {
  const { base, client } = await start({}, { zaps: false });
  const response = await get(base + '/lnurlp/sats/callback?amount=21000');
  const { paymentHash } = decodeInvoice(response.json.pr);
  const payment = phoenixd.payments.get(paymentHash);
  payment.answer = { ...payment, paymentHash: 'ee'.repeat(32), isPaid: true, completedAt: 1 };
  await assert.rejects(client.getIncomingPayment(paymentHash), PhoenixdError);
  // "Paid" must be the boolean, and the date a number.
  payment.answer = { ...payment, isPaid: 'true', completedAt: '1780000123456' };
  assert.deepEqual(await client.getIncomingPayment(paymentHash), { known: true, paid: false, paidAtSeconds: null });
  payment.answer = { ...payment, isPaid: true, completedAt: 'soon' };
  assert.deepEqual(await client.getIncomingPayment(paymentHash), { known: true, paid: true, paidAtSeconds: null });
});
