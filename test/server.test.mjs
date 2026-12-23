// End-to-end tests over real sockets: an HTTP client, the LNURL server, and a
// stand-in for phoenixd that speaks its HTTP API.

import assert from 'node:assert/strict';
import { createServer, request as httpRequest } from 'node:http';
import { connect } from 'node:net';
import { after, before, beforeEach, test } from 'node:test';

import { fakeInvoice } from './helpers/fake-invoice.mjs';
import {
  PhoenixdClient,
  closeGracefully,
  createHttpServer,
  decodeInvoice,
  loadConfig,
  sha256Hex,
} from './helpers/load-server.mjs';

const PASSWORD = 'limited-access-test-password';

function listen(server) {
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve('http://127.0.0.1:' + server.address().port));
  });
}

// --- stand-in for phoenixd ---------------------------------------------------

const phoenixd = {
  calls: [],
  // What the next /createinvoice answers; reset before each test.
  respond: null,
  network: 'bc',
};

const phoenixdServer = createServer((request, response) => {
  let body = '';
  request.on('data', (chunk) => (body += chunk));
  request.on('end', async () => {
    const call = {
      method: request.method,
      path: request.url,
      authorization: request.headers.authorization,
      contentType: request.headers['content-type'],
      form: Object.fromEntries(new URLSearchParams(body)),
    };
    phoenixd.calls.push(call);
    const expected = 'Basic ' + Buffer.from('lnurl:' + PASSWORD).toString('base64');
    if (call.authorization !== expected) {
      response.writeHead(401).end('Invalid authentication');
      return;
    }
    if (request.method === 'GET' && request.url === '/getinfo') {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ nodeId: '02'.repeat(33), chain: 'mainnet', channels: [] }));
      return;
    }
    if (request.method === 'POST' && request.url === '/createinvoice') {
      if (phoenixd.respond) return phoenixd.respond(call, response);
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(
        JSON.stringify({
          amountSat: Number(call.form.amountSat),
          paymentHash: 'ab'.repeat(32),
          serialized: fakeInvoice({
            network: phoenixd.network,
            amountSat: call.form.amountSat,
            descriptionHash: call.form.descriptionHash,
            expirySeconds: Number(call.form.expirySeconds),
          }),
        }),
      );
      return;
    }
    response.writeHead(404).end('Not found');
  });
});

// --- server under test -------------------------------------------------------

let phoenixdUrl;
const running = [];

async function start(env = {}, { password = PASSWORD, url, role } = {}) {
  const config = loadConfig({
    LNURL_IDENTIFIER: 'sats@pandul.fr',
    LNURL_PUBLIC_BASE_URL: 'https://pay.example.org',
    LNURL_DESCRIPTION: 'Sats for Loïc (Pandul). Thanks!',
    PHOENIXD_URL: url ?? phoenixdUrl,
    PHOENIXD_PASSWORD: password,
    PHOENIXD_TIMEOUT_MS: '300',
    ...env,
  });
  const logs = [];
  const server = createHttpServer({
    config,
    phoenixd: new PhoenixdClient({
      baseUrl: config.phoenixdUrl,
      password: config.phoenixdPassword,
      timeoutMs: config.phoenixdTimeoutMs,
    }),
    log: (entry) => logs.push(entry),
    role,
  });
  running.push(server);
  return { base: await listen(server), config, logs, server };
}

// Sends the path exactly as written: parsing it as a URL would resolve "/../"
// before it reaches the server.
function get(url, { method = 'GET', headers = {}, localAddress } = {}) {
  const [, host, port, path] = /^http:\/\/([^:/]+):(\d+)(\/.*)$/.exec(url);
  return new Promise((resolve, reject) => {
    const options = { host, port, path, method, headers, agent: false, localAddress };
    const request = httpRequest(options, (response) => {
      let text = '';
      response.setEncoding('utf8');
      response.on('data', (chunk) => (text += chunk));
      response.on('end', () => {
        let json = null;
        try {
          json = JSON.parse(text);
        } catch {
          // Not JSON: the caller asserts on `text`.
        }
        resolve({ status: response.statusCode, headers: response.headers, text, json });
      });
    });
    request.on('error', reject);
    request.end();
  });
}

before(async () => {
  phoenixdUrl = await listen(phoenixdServer);
});

beforeEach(() => {
  phoenixd.calls.length = 0;
  phoenixd.respond = null;
  phoenixd.network = 'bc';
});

after(() => {
  for (const server of running) {
    server.close();
    server.closeAllConnections();
  }
  phoenixdServer.close();
  phoenixdServer.closeAllConnections();
});

// --- LUD-16 lookup -----------------------------------------------------------

test('lookup returns a LUD-06 pay request', async () => {
  const { base, config } = await start();
  const response = await get(base + '/.well-known/lnurlp/sats');
  assert.equal(response.status, 200);
  assert.match(response.headers['content-type'], /^application\/json/);
  assert.equal(response.headers['access-control-allow-origin'], '*');
  assert.equal(response.headers['cache-control'], 'no-store');
  assert.deepEqual(response.json, {
    tag: 'payRequest',
    callback: 'https://pay.example.org/lnurlp/sats/callback',
    minSendable: 1000,
    maxSendable: 2_000_000_000,
    metadata: config.metadata,
    commentAllowed: 255,
  });
  assert.deepEqual(JSON.parse(response.json.metadata), [
    ['text/identifier', 'sats@pandul.fr'],
    ['text/plain', 'Sats for Loïc (Pandul). Thanks!'],
  ]);
  assert.equal(phoenixd.calls.length, 0);
});

test('lookup ignores a query string and answers HEAD without a body', async () => {
  const { base } = await start();
  assert.equal((await get(base + '/.well-known/lnurlp/sats?x=1')).status, 200);
  const head = await get(base + '/.well-known/lnurlp/sats', { method: 'HEAD' });
  assert.equal(head.status, 200);
  assert.equal(head.text, '');
  assert.ok(Number(head.headers['content-length']) > 0);
});

// --- LUD-06 callback ---------------------------------------------------------

test('callback returns an invoice for the amount, committed to the metadata', async () => {
  const { base, config } = await start();
  const lookup = (await get(base + '/.well-known/lnurlp/sats')).json;
  const response = await get(base + '/lnurlp/sats/callback?amount=21000');
  assert.equal(response.status, 200);
  assert.deepEqual(Object.keys(response.json).sort(), ['pr', 'routes']);
  assert.deepEqual(response.json.routes, []);

  const invoice = decodeInvoice(response.json.pr);
  assert.equal(invoice.network, 'bc');
  assert.equal(invoice.amountMsat, 21_000n);
  // LUD-06: the wallet checks the invoice against the metadata it was served.
  assert.equal(invoice.descriptionHash, sha256Hex(lookup.metadata));
  assert.equal(invoice.expirySeconds, config.invoiceExpirySeconds);

  assert.equal(phoenixd.calls.length, 1);
  const [call] = phoenixd.calls;
  assert.equal(call.method, 'POST');
  assert.equal(call.path, '/createinvoice');
  assert.equal(call.contentType, 'application/x-www-form-urlencoded');
  assert.deepEqual(call.form, {
    amountSat: '21',
    descriptionHash: sha256Hex(lookup.metadata),
    expirySeconds: '3600',
  });
});

test('callback forwards a LUD-12 comment to phoenixd, stripped of control characters', async () => {
  const { base } = await start();
  const comment = 'merci\r\n\u001b[31m pour le dico 🙏';
  const response = await get(base + '/lnurlp/sats/callback?amount=1000&comment=' + encodeURIComponent(comment));
  assert.equal(response.status, 200);
  assert.equal(phoenixd.calls[0].form.externalId, 'merci [31m pour le dico 🙏');
});

test('callback refuses bad requests without calling phoenixd', async () => {
  const { base } = await start();
  const cases = [
    ['', /required/],
    ['?amount=abc', /positive integer/],
    ['?amount=999', /between/],
    ['?amount=2000001000', /between/],
    ['?amount=1500', /whole number of satoshis/],
    ['?amount=1000&amount=2000', /more than once/],
    ['?amount=1000&comment=' + 'a'.repeat(256), /longer than 255/],
  ];
  for (const [query, reason] of cases) {
    const response = await get(base + '/lnurlp/sats/callback' + query);
    assert.equal(response.status, 400, query);
    assert.equal(response.json.status, 'ERROR', query);
    assert.match(response.json.reason, reason, query);
  }
  assert.equal(phoenixd.calls.length, 0);
});

test('callback refuses a comment when comments are disabled', async () => {
  const { base } = await start({ LNURL_COMMENT_ALLOWED: '0' });
  const lookup = (await get(base + '/.well-known/lnurlp/sats')).json;
  assert.equal(lookup.commentAllowed, 0);
  const response = await get(base + '/lnurlp/sats/callback?amount=1000&comment=hi');
  assert.equal(response.status, 400);
  assert.equal(phoenixd.calls.length, 0);
});

// --- nothing else is exposed -------------------------------------------------

test('every other path is a 404', async () => {
  const { base } = await start();
  const paths = [
    '/',
    '/.well-known/lnurlp/other',
    '/.well-known/lnurlp/sats/',
    '/.well-known/lnurlp/SATS',
    '/.well-known/lnurlp/sats%2f..',
    '/.well-known/lnurlp/',
    '/lnurlp/sats',
    '/lnurlp/other/callback',
    '/lnurlp/sats/callback/',
    '/lnurlp/sats/callback/../callback',
    '//lnurlp/sats/callback',
    '/createinvoice',
    '/getinfo',
    '/getbalance',
    '/payinvoice',
    '/payments/incoming',
    '/health',
    '/metrics',
  ];
  for (const path of paths) {
    const response = await get(base + path + (path.includes('?') ? '' : '?amount=1000'));
    assert.equal(response.status, 404, path);
    assert.deepEqual(response.json, { status: 'ERROR', reason: 'Not found' }, path);
  }
  assert.equal(phoenixd.calls.length, 0);
});

test('the callback accepts GET only, the other paths GET and HEAD', async () => {
  const { base } = await start();
  for (const method of ['HEAD', 'POST', 'PUT', 'DELETE', 'PATCH', 'OPTIONS']) {
    const response = await get(base + '/lnurlp/sats/callback?amount=1000', { method });
    assert.equal(response.status, 405, method);
    assert.equal(response.headers.allow, 'GET', method);
  }
  for (const method of ['POST', 'PUT', 'DELETE', 'PATCH', 'OPTIONS']) {
    for (const path of ['/.well-known/lnurlp/sats', '/nowhere']) {
      const response = await get(base + path, { method });
      assert.equal(response.status, 405, method + ' ' + path);
      assert.equal(response.headers.allow, 'GET, HEAD', method + ' ' + path);
    }
  }
  assert.equal(phoenixd.calls.length, 0);
});

test('an oversized URL is refused', async () => {
  const { base } = await start();
  const response = await get(base + '/lnurlp/sats/callback?amount=1000&x=' + 'a'.repeat(9000));
  assert.equal(response.status, 414);
  assert.equal(phoenixd.calls.length, 0);
});

test('a comment of the advertised length fits in the URL, whatever its characters', async () => {
  const { base, config } = await start();
  for (const character of ['a', 'é', '語', '🙏']) {
    const comment = character.repeat(config.commentAllowed);
    const response = await get(
      base + '/lnurlp/sats/callback?amount=1000&comment=' + encodeURIComponent(comment),
    );
    assert.equal(response.status, 200, character);
    assert.equal(phoenixd.calls.at(-1).form.externalId, comment, character);
  }
});

// --- failures of phoenixd never leak ----------------------------------------

async function assertGenericFailure(base) {
  const response = await get(base + '/lnurlp/sats/callback?amount=1000');
  assert.equal(response.status, 502);
  assert.deepEqual(response.json, {
    status: 'ERROR',
    reason: 'Could not create an invoice, try again later',
  });
  assert.doesNotMatch(response.text, new RegExp(PASSWORD));
  return response;
}

test('an invoice for another network is not handed out', async () => {
  const { base, logs } = await start();
  phoenixd.network = 'tb';
  await assertGenericFailure(base);
  assert.match(logs.at(-1).error, /network/);
});

test('an invoice with another amount or description hash is not handed out', async () => {
  const { base, logs } = await start();
  phoenixd.respond = (call, response) => {
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(
      JSON.stringify({
        serialized: fakeInvoice({ amountSat: 2, descriptionHash: call.form.descriptionHash }),
      }),
    );
  };
  await assertGenericFailure(base);
  assert.match(logs.at(-1).error, /amount/);

  phoenixd.respond = (call, response) => {
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(
      JSON.stringify({ serialized: fakeInvoice({ amountSat: 1, descriptionHash: '00'.repeat(32) }) }),
    );
  };
  await assertGenericFailure(base);
  assert.match(logs.at(-1).error, /description hash/);
});

test('phoenixd errors, garbage and silence all end in the same generic answer', async () => {
  const { base, logs } = await start();

  phoenixd.respond = (call, response) => response.writeHead(500).end('secret stack trace');
  const failure = await assertGenericFailure(base);
  assert.doesNotMatch(failure.text, /stack trace/);
  assert.equal(logs.at(-1).error, 'phoenixd answered HTTP 500');

  phoenixd.respond = (call, response) => response.writeHead(200).end('not json');
  await assertGenericFailure(base);
  assert.equal(logs.at(-1).error, 'phoenixd sent an unreadable answer');

  phoenixd.respond = (call, response) => {
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end('{"paymentHash":"00"}');
  };
  await assertGenericFailure(base);
  assert.equal(logs.at(-1).error, 'phoenixd sent no invoice');

  phoenixd.respond = () => {}; // never answers
  await assertGenericFailure(base);
  assert.equal(logs.at(-1).error, 'phoenixd did not answer in time');
});

test('a wrong password or an unreachable phoenixd end in the same generic answer', async () => {
  const wrong = await start({}, { password: 'wrong-password' });
  await assertGenericFailure(wrong.base);
  assert.equal(wrong.logs.at(-1).error, 'phoenixd refused the password');

  const unreachable = await start({}, { url: 'http://127.0.0.1:9' });
  await assertGenericFailure(unreachable.base);
  assert.equal(unreachable.logs.at(-1).error, 'phoenixd is unreachable');
});

// --- rate limiting -----------------------------------------------------------

test('invoices are rate limited per client', async () => {
  const { base } = await start({
    INVOICE_RATE_PER_CLIENT_BURST: '2',
    INVOICE_RATE_PER_CLIENT_PER_MINUTE: '1',
  });
  const url = base + '/lnurlp/sats/callback?amount=1000';
  assert.equal((await get(url)).status, 200);
  assert.equal((await get(url)).status, 200);
  const refused = await get(url);
  assert.equal(refused.status, 429);
  assert.equal(refused.json.status, 'ERROR');
  assert.ok(Number(refused.headers['retry-after']) >= 1);
  assert.equal(phoenixd.calls.length, 2);
  // The lookup route has its own budget.
  assert.equal((await get(base + '/.well-known/lnurlp/sats')).status, 200);
});

test('invalid requests count against the invoice budget too', async () => {
  const { base } = await start({
    INVOICE_RATE_PER_CLIENT_BURST: '2',
    INVOICE_RATE_PER_CLIENT_PER_MINUTE: '1',
  });
  assert.equal((await get(base + '/lnurlp/sats/callback?amount=abc')).status, 400);
  assert.equal((await get(base + '/lnurlp/sats/callback?amount=abc')).status, 400);
  assert.equal((await get(base + '/lnurlp/sats/callback?amount=1000')).status, 429);
});

test('the proxy header separates clients only when it is configured', async () => {
  const limits = { INVOICE_RATE_PER_CLIENT_BURST: '1', INVOICE_RATE_PER_CLIENT_PER_MINUTE: '1' };
  const from = (address) => ({ headers: { 'cf-connecting-ip': address } });

  const trusting = await start({ ...limits, CLIENT_IP_HEADER: 'cf-connecting-ip' });
  const url = trusting.base + '/lnurlp/sats/callback?amount=1000';
  assert.equal((await get(url, from('203.0.113.1'))).status, 200);
  assert.equal((await get(url, from('203.0.113.1'))).status, 429);
  assert.equal((await get(url, from('203.0.113.2'))).status, 200);
  // Two addresses of the same IPv6 /56 are one client, even in different /64.
  assert.equal((await get(url, from('2001:db8:0:100::1'))).status, 200);
  assert.equal((await get(url, from('2001:db8:0:1ff::2'))).status, 429);
  assert.equal((await get(url, from('2001:db8:0:200::1'))).status, 200);

  const direct = await start(limits);
  const directUrl = direct.base + '/lnurlp/sats/callback?amount=1000';
  assert.equal((await get(directUrl, from('203.0.113.1'))).status, 200);
  assert.equal((await get(directUrl, from('203.0.113.2'))).status, 429);
});

test('the global budget caps all clients together', async () => {
  const { base } = await start({
    CLIENT_IP_HEADER: 'cf-connecting-ip',
    INVOICE_RATE_GLOBAL_BURST: '3',
    INVOICE_RATE_GLOBAL_PER_MINUTE: '1',
  });
  const url = base + '/lnurlp/sats/callback?amount=1000';
  for (let i = 1; i <= 3; i++) {
    assert.equal((await get(url, { headers: { 'cf-connecting-ip': '198.51.100.' + i } })).status, 200);
  }
  const refused = await get(url, { headers: { 'cf-connecting-ip': '198.51.100.99' } });
  assert.equal(refused.status, 429);
  assert.equal(phoenixd.calls.length, 3);
});

test('a client that takes all it can leaves the reserve to the others', async () => {
  const { base } = await start({
    CLIENT_IP_HEADER: 'cf-connecting-ip',
    INVOICE_RATE_GLOBAL_BURST: '4',
    INVOICE_RATE_GLOBAL_PER_MINUTE: '1',
    INVOICE_RATE_GLOBAL_RESERVE: '2',
  });
  const from = (address) =>
    get(base + '/lnurlp/sats/callback?amount=1000', { headers: { 'cf-connecting-ip': address } });
  const statuses = [];
  for (let i = 0; i < 4; i++) statuses.push((await from('198.51.100.1')).status);
  assert.deepEqual(statuses, [200, 200, 429, 429]);
  assert.equal((await from('203.0.113.1')).status, 200);
  assert.equal((await from('2001:db8::1')).status, 200);
  assert.equal((await from('203.0.113.2')).status, 429);
  assert.equal(phoenixd.calls.length, 4);
});

test('requests that cannot become an invoice leave the global budget alone', async () => {
  const { base } = await start({
    CLIENT_IP_HEADER: 'cf-connecting-ip',
    INVOICE_RATE_GLOBAL_BURST: '2',
    INVOICE_RATE_GLOBAL_PER_MINUTE: '1',
  });
  const from = (address) => ({ headers: { 'cf-connecting-ip': address } });
  // Many clients, each sending requests the server refuses on its own.
  for (let i = 1; i <= 20; i++) {
    const address = '198.51.100.' + i;
    assert.equal((await get(base + '/lnurlp/sats/callback?amount=abc', from(address))).status, 400);
    assert.equal((await get(base + '/lnurlp/sats/callback', from(address))).status, 400);
    assert.equal(
      (await get(base + '/lnurlp/sats/callback?amount=1000', { ...from(address), method: 'HEAD' })).status,
      405,
    );
  }
  assert.equal(phoenixd.calls.length, 0);
  // A payer still gets an invoice.
  const paid = await get(base + '/lnurlp/sats/callback?amount=21000', from('203.0.113.50'));
  assert.equal(paid.status, 200);
  assert.equal(phoenixd.calls.length, 1);
});

test('too many invoices at once get a 503 instead of queueing', async () => {
  const { base } = await start({ MAX_PENDING_INVOICES: '1', PHOENIXD_TIMEOUT_MS: '2000' });
  let release;
  phoenixd.respond = (call, response) => {
    release = () => {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(
        JSON.stringify({
          serialized: fakeInvoice({ amountSat: 1, descriptionHash: call.form.descriptionHash }),
        }),
      );
    };
  };
  const url = base + '/lnurlp/sats/callback?amount=1000';
  const first = get(url);
  while (!release) await new Promise((resolve) => setTimeout(resolve, 5));
  const second = await get(url);
  assert.equal(second.status, 503);
  assert.equal(second.headers['retry-after'], '2');
  release();
  assert.equal((await first).status, 200);
  // The slot is free again.
  phoenixd.respond = null;
  assert.equal((await get(url)).status, 200);
});

// --- logs --------------------------------------------------------------------

test('logs carry no address, comment, invoice, URL or password', async () => {
  const { base, logs } = await start({ CLIENT_IP_HEADER: 'cf-connecting-ip' });
  const headers = { 'cf-connecting-ip': '203.0.113.77', 'user-agent': 'SecretWallet/1.0' };
  await get(base + '/.well-known/lnurlp/sats', { headers });
  const paid = await get(base + '/lnurlp/sats/callback?amount=5000&comment=private-note', { headers });
  await get(base + '/lnurlp/sats/callback?amount=abc&comment=private-note', { headers });
  await get(base + '/nowhere?comment=private-note', { headers });
  phoenixd.respond = (call, response) => response.writeHead(500).end('boom');
  await get(base + '/lnurlp/sats/callback?amount=5000&comment=private-note', { headers });

  assert.equal(logs.length, 5);
  assert.deepEqual(
    logs.map((entry) => [entry.route, entry.method, entry.status]),
    [
      ['lookup', 'GET', 200],
      ['callback', 'GET', 200],
      ['callback', 'GET', 400],
      ['other', 'GET', 404],
      ['callback', 'GET', 502],
    ],
  );
  assert.equal(logs[1].amountSat, 5);
  assert.equal(logs[1].comment, true);
  const allowed = new Set(['route', 'method', 'status', 'ms', 'amountSat', 'comment', 'error']);
  for (const entry of logs) {
    assert.deepEqual(Object.keys(entry).filter((key) => !allowed.has(key)), []);
  }
  const text = JSON.stringify(logs);
  for (const secret of ['203.0.113.77', 'private-note', 'SecretWallet', PASSWORD, paid.json.pr, 'amount=']) {
    assert.ok(!text.includes(secret), secret);
  }
});

// --- a phoenixd that misbehaves ----------------------------------------------

function answerInvoice(build) {
  return (call, response) => {
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ serialized: build(call) }));
  };
}

test('a redirect from phoenixd is not followed', async () => {
  const { base, logs } = await start();
  const followed = [];
  const elsewhere = createServer((request, response) => {
    followed.push(request.method + ' ' + request.url);
    response.writeHead(200, { 'content-type': 'application/json' }).end('{}');
  });
  const target = await listen(elsewhere);
  try {
    for (const status of [301, 302, 307, 308]) {
      phoenixd.respond = (call, response) =>
        response.writeHead(status, { location: target + '/elsewhere' }).end();
      await assertGenericFailure(base);
      assert.equal(logs.at(-1).error, 'phoenixd answered HTTP ' + status);
    }
    assert.deepEqual(followed, []);
  } finally {
    elsewhere.close();
    elsewhere.closeAllConnections();
  }
});

test('an oversized answer from phoenixd is cut short', async () => {
  const { base, logs } = await start({ PHOENIXD_TIMEOUT_MS: '5000' });

  phoenixd.respond = answerInvoice(() => 'lnbc1' + 'q'.repeat(1024 * 1024));
  await assertGenericFailure(base);
  assert.equal(logs.at(-1).error, 'phoenixd sent an oversized answer');

  // A body that never ends is dropped long before the time limit.
  phoenixd.respond = (call, response) => {
    response.writeHead(200, { 'content-type': 'application/json' });
    response.write('{"serialized":"');
    const timer = setInterval(() => response.write('q'.repeat(16 * 1024)), 5);
    response.on('close', () => clearInterval(timer));
  };
  const startedAt = Date.now();
  await assertGenericFailure(base);
  assert.equal(logs.at(-1).error, 'phoenixd sent an oversized answer');
  assert.ok(Date.now() - startedAt < 2500, 'waited for the time limit');

  // A short answer that carries an invoice longer than any real one.
  phoenixd.respond = answerInvoice(() => 'lnbc1' + 'q'.repeat(5000));
  await assertGenericFailure(base);
  assert.match(logs.at(-1).error, /too long/);
});

test('an invoice a wallet could not pay is not handed out', async () => {
  const { base, logs } = await start();
  const now = Math.floor(Date.now() / 1000);
  const invoice = (call, overrides) =>
    fakeInvoice({ amountSat: 1, descriptionHash: call.form.descriptionHash, expirySeconds: 3600, ...overrides });

  // Upper case, with a Kelvin sign where a "K" should be: it lower-cases to "k".
  phoenixd.respond = answerInvoice((call) => {
    const upper = invoice(call, { timestamp: now }).toUpperCase();
    assert.ok(upper.includes('K'), 'the invoice has no K to replace');
    return upper.replace('K', '\u212a');
  });
  await assertGenericFailure(base);
  assert.match(logs.at(-1).error, /ASCII/);

  phoenixd.respond = answerInvoice((call) => invoice(call, { timestamp: now, paymentHash: false }));
  await assertGenericFailure(base);
  assert.match(logs.at(-1).error, /payment hash/);

  // Already expired, then ten seconds from expiring.
  for (const timestamp of [now - 7200, now - 3590]) {
    phoenixd.respond = answerInvoice((call) => invoice(call, { timestamp }));
    await assertGenericFailure(base);
    assert.match(logs.at(-1).error, /expire/);
  }

  phoenixd.respond = answerInvoice((call) => invoice(call, { timestamp: now }));
  assert.equal((await get(base + '/lnurlp/sats/callback?amount=1000')).status, 200);
});

test('invisible and text-reordering characters never reach phoenixd', async () => {
  const { base } = await start();
  const hidden = ['\u202e', '\u202c', '\u2066', '\u2069', '\u200b', '\u2028', '\u2029', '\ufeff', '\u061c', '\u{e0041}\u{e0042}'];
  const comment = 'a' + hidden.map((characters, index) => characters + String.fromCharCode(98 + index)).join('');
  const response = await get(base + '/lnurlp/sats/callback?amount=1000&comment=' + encodeURIComponent(comment));
  assert.equal(response.status, 200);
  assert.equal(phoenixd.calls[0].form.externalId, 'a b c d e f g h i j k');

  // Joiners that scripts and emoji sequences need are kept.
  const kept = 'merci 👨\u200d👩\u200d👧 می\u200cخواهم';
  await get(base + '/lnurlp/sats/callback?amount=1000&comment=' + encodeURIComponent(kept));
  assert.equal(phoenixd.calls[1].form.externalId, kept);

  // So are the tags that spell a flag, right after the black flag emoji.
  const scotland = String.fromCodePoint(0x1f3f4, 0xe0067, 0xe0062, 0xe0073, 0xe0063, 0xe0074, 0xe007f);
  await get(base + '/lnurlp/sats/callback?amount=1000&comment=' + encodeURIComponent('alba ' + scotland));
  assert.equal(phoenixd.calls[2].form.externalId, 'alba ' + scotland);
  // An unfinished one is no flag: its tags go.
  const unfinished = String.fromCodePoint(0x1f3f4, 0xe0067, 0xe0062);
  await get(base + '/lnurlp/sats/callback?amount=1000&comment=' + encodeURIComponent(unfinished + 'x'));
  assert.equal(phoenixd.calls[3].form.externalId, String.fromCodePoint(0x1f3f4) + ' x');
});

test('a refusal for being busy leaves the shared budget alone', async () => {
  const { base } = await start({
    CLIENT_IP_HEADER: 'cf-connecting-ip',
    MAX_PENDING_INVOICES: '1',
    PHOENIXD_TIMEOUT_MS: '2000',
    INVOICE_RATE_GLOBAL_BURST: '2',
    INVOICE_RATE_GLOBAL_PER_MINUTE: '1',
  });
  const from = (address) => ({ headers: { 'cf-connecting-ip': address } });
  let release;
  phoenixd.respond = (call, response) => {
    release = () => answerInvoice((held) => fakeInvoice({ amountSat: 1, descriptionHash: held.form.descriptionHash }))(call, response);
  };
  const url = base + '/lnurlp/sats/callback?amount=1000';
  const first = get(url, from('198.51.100.1'));
  while (!release) await new Promise((resolve) => setTimeout(resolve, 5));
  for (let i = 2; i <= 6; i++) {
    assert.equal((await get(url, from('198.51.100.' + i))).status, 503);
  }
  release();
  assert.equal((await first).status, 200);
  // One of the two shared tokens is left for the next payer.
  phoenixd.respond = null;
  assert.equal((await get(url, from('198.51.100.7'))).status, 200);
  assert.equal(phoenixd.calls.length, 2);
});

// --- who may connect -----------------------------------------------------------

test('only the allowed peer is answered', async () => {
  const { base, logs } = await start({ ALLOWED_PEER: '127.0.0.2' });
  const url = base + '/lnurlp/sats/callback?amount=1000';
  // This test connects from 127.0.0.1 unless told otherwise.
  await assert.rejects(get(url), /ECONNRESET|socket hang up/);
  await assert.rejects(get(base + '/.well-known/lnurlp/sats'), /ECONNRESET|socket hang up/);
  assert.equal(phoenixd.calls.length, 0);

  assert.equal((await get(url, { localAddress: '127.0.0.2' })).status, 200);
  assert.equal(phoenixd.calls.length, 1);
  // Reported once, not once per connection.
  assert.deepEqual(
    logs.filter((entry) => entry.event === 'peer-refused'),
    [{ event: 'peer-refused', peer: '127.0.0.1' }],
  );
});

test('other peers cannot use up the connections of the allowed one', async () => {
  const { base } = await start({ ALLOWED_PEER: '127.0.0.2' });
  const port = Number(new URL(base).port);
  // More idle connections than the server accepts at once.
  const sockets = [];
  await Promise.all(
    Array.from({ length: 300 }, () =>
      new Promise((resolve) => {
        const socket = connect({ port, host: '127.0.0.1' });
        sockets.push(socket);
        socket.on('connect', resolve);
        socket.on('error', resolve);
      }),
    ),
  );
  try {
    const served = await get(base + '/.well-known/lnurlp/sats', { localAddress: '127.0.0.2' });
    assert.equal(served.status, 200);
  } finally {
    for (const socket of sockets) socket.destroy();
  }
});

test('the status listener shows the pay request and creates no invoice', async () => {
  const { base } = await start({ ALLOWED_PEER: '127.0.0.2' }, { role: 'status' });
  // Open to any peer: it serves a public, constant answer.
  const lookup = await get(base + '/.well-known/lnurlp/sats');
  assert.equal(lookup.status, 200);
  assert.equal(lookup.json.callback, 'https://pay.example.org/lnurlp/sats/callback');

  for (const [method, status] of [['GET', 404], ['HEAD', 404], ['POST', 405]]) {
    const response = await get(base + '/lnurlp/sats/callback?amount=1000', { method });
    assert.equal(response.status, status, method);
  }
  assert.equal(phoenixd.calls.length, 0);
});

// --- stopping ------------------------------------------------------------------

test('stopping does not wait for idle or stalled connections', async () => {
  const { base, server } = await start();
  const port = Number(new URL(base).port);
  // One connection kept alive after an answer, one that never ends its headers.
  const keptAlive = connect({ port, host: '127.0.0.1' });
  keptAlive.write('GET /.well-known/lnurlp/sats HTTP/1.1\r\nhost: test\r\n\r\n');
  await new Promise((resolve) => keptAlive.once('data', resolve));
  const stalled = connect({ port, host: '127.0.0.1' });
  stalled.write('GET / HTTP/1.1\r\nhost: test\r\n');
  await new Promise((resolve) => setTimeout(resolve, 50));
  try {
    const startedAt = Date.now();
    await closeGracefully([server], 300);
    assert.ok(Date.now() - startedAt < 2000, 'took ' + (Date.now() - startedAt) + ' ms');
    assert.equal(server.listening, false);
  } finally {
    keptAlive.destroy();
    stalled.destroy();
  }
});

test('a request in flight is answered before the server stops', async () => {
  const { base, server } = await start({ PHOENIXD_TIMEOUT_MS: '3000' });
  let release;
  phoenixd.respond = (call, response) => {
    release = () => answerInvoice((held) => fakeInvoice({ amountSat: 1, descriptionHash: held.form.descriptionHash }))(call, response);
  };
  const pending = get(base + '/lnurlp/sats/callback?amount=1000');
  while (!release) await new Promise((resolve) => setTimeout(resolve, 5));
  const closed = closeGracefully([server], 3000);
  release();
  assert.equal((await pending).status, 200);
  const startedAt = Date.now();
  await closed;
  assert.ok(Date.now() - startedAt < 1500, 'waited for the grace period');
});
