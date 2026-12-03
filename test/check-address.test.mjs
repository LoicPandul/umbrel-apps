// tools/check-address.mjs against the real server, with `fetch` wired to it
// in place of the public host names.

import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';

import { checkAddress } from '../tools/check-address.mjs';
import { fakeInvoice } from './helpers/fake-invoice.mjs';
import { createHttpServer, loadConfig } from './helpers/load-server.mjs';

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
