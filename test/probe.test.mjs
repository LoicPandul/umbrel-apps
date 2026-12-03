// The start-up probe that reports when phoenixd becomes reachable.

import assert from 'node:assert/strict';
import { getEventListeners } from 'node:events';
import { createServer } from 'node:http';
import { after, before, test } from 'node:test';

import { PhoenixdClient, loadConfig, reportPhoenixd } from './helpers/load-server.mjs';

// Chain names as phoenixd 0.9.3 reports them in /getinfo.
let reportedChain = 'mainnet';
let failuresLeft = 0;
let url;

const phoenixdServer = createServer((request, response) => {
  if (failuresLeft > 0) {
    failuresLeft -= 1;
    response.writeHead(503).end();
    return;
  }
  response.writeHead(200, { 'content-type': 'application/json' });
  response.end(JSON.stringify({ chain: reportedChain, version: '0.9.3', channels: [] }));
});

before(async () => {
  await new Promise((resolve) => phoenixdServer.listen(0, '127.0.0.1', resolve));
  url = 'http://127.0.0.1:' + phoenixdServer.address().port;
});

after(() => {
  phoenixdServer.close();
  phoenixdServer.closeAllConnections();
});

async function probe(chain, phoenixdUrl = url) {
  const config = loadConfig({
    LNURL_IDENTIFIER: 'sats@pandul.fr',
    LNURL_PUBLIC_BASE_URL: 'https://pay.example.org',
    PHOENIXD_URL: phoenixdUrl,
    PHOENIXD_PASSWORD: 'test-password',
    PHOENIXD_CHAIN: chain,
  });
  const logs = [];
  const stopping = new AbortController();
  const phoenixd = new PhoenixdClient({ baseUrl: config.phoenixdUrl, password: 'test-password', timeoutMs: 300 });
  const done = reportPhoenixd({
    config,
    phoenixd,
    signal: stopping.signal,
    log: (entry) => logs.push(entry),
    intervalMs: 10,
  });
  return { logs, stopping, done };
}

test('reports mainnet as ready', async () => {
  reportedChain = 'mainnet';
  const { logs, done } = await probe('mainnet');
  await done;
  assert.deepEqual(logs, [{ event: 'phoenixd-ready', chain: 'mainnet' }]);
});

test('reports testnet as ready when phoenixd says testnet3', async () => {
  reportedChain = 'testnet3';
  const { logs, done } = await probe('testnet');
  await done;
  assert.deepEqual(logs, [{ event: 'phoenixd-ready', chain: 'testnet3' }]);
});

test('reports a chain that differs from the configuration', async () => {
  reportedChain = 'testnet3';
  const { logs, done } = await probe('mainnet');
  await done;
  assert.deepEqual(logs, [{ event: 'phoenixd-wrong-chain', chain: 'testnet3', expected: 'mainnet' }]);
});

test('keeps trying until phoenixd answers, logging each kind of failure once', async () => {
  reportedChain = 'mainnet';
  failuresLeft = 3;
  const { logs, done } = await probe('mainnet');
  await done;
  assert.deepEqual(logs, [
    { event: 'phoenixd-not-ready', error: 'phoenixd answered HTTP 503' },
    { event: 'phoenixd-ready', chain: 'mainnet' },
  ]);
});

test('retrying piles up no listener on the stop signal', async () => {
  reportedChain = 'mainnet';
  failuresLeft = 20;
  const { stopping, done } = await probe('mainnet');
  // While it retries, at most the listener of the current wait is attached.
  let most = 0;
  const watch = setInterval(() => {
    most = Math.max(most, getEventListeners(stopping.signal, 'abort').length);
  }, 2);
  await done;
  clearInterval(watch);
  assert.ok(most <= 1, 'saw ' + most + ' listeners at once');
  assert.equal(getEventListeners(stopping.signal, 'abort').length, 0);
});

test('stops when asked to', async () => {
  const { logs, stopping, done } = await probe('mainnet', 'http://127.0.0.1:9');
  await new Promise((resolve) => setTimeout(resolve, 50));
  stopping.abort();
  await done;
  assert.deepEqual(logs, [{ event: 'phoenixd-not-ready', error: 'phoenixd is unreachable' }]);
});
