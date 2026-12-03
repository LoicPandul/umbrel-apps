// Checks a running stack from the outside: a full LNURL-pay exchange, the
// invoice decoded by phoenixd itself, and no way to reach the phoenixd API.
//
// Usage: node test/e2e/check.mjs <lnurl-server-url> <compose-project>

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';

import { decodeInvoice, sha256Hex } from '../helpers/load-server.mjs';

const [base, project] = process.argv.slice(2);
const AMOUNT_MSAT = 21_000;
const COMMENT = 'e2e test';
// phoenixd opens its API once connected to its peers.
const READY_TIMEOUT_MS = 180_000;

const step = (label) => console.log('ok - ' + label);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function getJson(path) {
  const response = await fetch(base + path);
  return { status: response.status, body: await response.json() };
}

function docker(...args) {
  return execFileSync('docker', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

function container(service) {
  const id = docker(
    'ps',
    '--quiet',
    '--filter',
    'label=com.docker.compose.project=' + project,
    '--filter',
    'label=com.docker.compose.service=' + service,
  ).trim();
  assert.ok(id, 'no running container for service ' + service);
  return id;
}

async function waitFor(label, attempt) {
  const deadline = Date.now() + READY_TIMEOUT_MS;
  let last;
  while (Date.now() < deadline) {
    try {
      last = await attempt();
      if (last.done) return last.value;
    } catch (error) {
      last = { reason: error.message };
    }
    await sleep(3000);
  }
  throw new Error(label + ' timed out: ' + JSON.stringify(last?.reason ?? last));
}

// 1. LUD-16 lookup.
const lookup = await waitFor('lookup', async () => {
  const { status, body } = await getJson('/.well-known/lnurlp/sats');
  return { done: status === 200, value: body, reason: status };
});
assert.equal(lookup.tag, 'payRequest');
assert.equal(typeof lookup.metadata, 'string');
assert.ok(lookup.minSendable >= 1 && lookup.minSendable <= lookup.maxSendable);
assert.ok(AMOUNT_MSAT >= lookup.minSendable && AMOUNT_MSAT <= lookup.maxSendable);
const metadata = JSON.parse(lookup.metadata);
assert.ok(metadata.some(([type]) => type === 'text/plain'));
assert.ok(metadata.some(([type, value]) => type === 'text/identifier' && value === 'sats@pandul.fr'));
const callback = new URL(lookup.callback);
step('lookup: ' + JSON.stringify({ ...lookup, metadata }));

// 2. LUD-06 callback, on the path the pay request announces.
const query = '?amount=' + AMOUNT_MSAT + '&comment=' + encodeURIComponent(COMMENT);
const answer = await waitFor('callback', async () => {
  const { status, body } = await getJson(callback.pathname + query);
  return { done: status === 200, value: body, reason: body.reason ?? status };
});
assert.deepEqual(Object.keys(answer).sort(), ['pr', 'routes']);
assert.deepEqual(answer.routes, []);
step('callback returned an invoice of ' + answer.pr.length + ' characters');

// 3. The invoice, read by this repository's decoder.
const invoice = decodeInvoice(answer.pr);
assert.equal(invoice.network, 'tb');
assert.equal(invoice.amountMsat, BigInt(AMOUNT_MSAT));
assert.equal(invoice.descriptionHash, sha256Hex(lookup.metadata));
assert.equal(invoice.description, null);
assert.ok(invoice.timestamp + invoice.expirySeconds > Date.now() / 1000, 'invoice already expired');
step(
  'invoice: network=' + invoice.network + ' amountMsat=' + invoice.amountMsat +
    ' expirySeconds=' + invoice.expirySeconds + ' descriptionHash=sha256(metadata)',
);

// 4. The same invoice, decoded by phoenixd, and found in its payment list.
const phoenixd = container('phoenixd');
const decoded = JSON.parse(
  docker('exec', phoenixd, '/phoenix/phoenix-cli', 'decodeinvoice', '--invoice', answer.pr),
);
assert.equal(decoded.chain, 'testnet3');
assert.equal(decoded.amount, AMOUNT_MSAT);
assert.equal(decoded.paymentHash, invoice.paymentHash);
assert.equal(decoded.descriptionHash, sha256Hex(lookup.metadata));
assert.equal(decoded.expirySeconds, invoice.expirySeconds);
step('phoenixd decodes it: chain=' + decoded.chain + ' amount=' + decoded.amount + ' msat');

const pending = JSON.parse(
  docker('exec', phoenixd, '/phoenix/phoenix-cli', 'listincomingpayments', '--all', 'true', '--externalId', COMMENT),
);
assert.equal(pending.length, 1);
assert.equal(pending[0].paymentHash, invoice.paymentHash);
assert.equal(pending[0].externalId, COMMENT);
assert.equal(pending[0].isPaid, false);
step('phoenixd lists it as unpaid, with the comment as external id');

// 5. Nothing but the two LNURL routes answers, and the phoenixd API has no
// published port.
for (const path of ['/', '/getinfo', '/getbalance', '/createinvoice', '/payments/incoming', '/payinvoice']) {
  const { status, body } = await getJson(path);
  assert.equal(status, 404, path);
  assert.equal(body.status, 'ERROR', path);
}
const refused = await fetch(base + callback.pathname + '?amount=1000', { method: 'POST' });
assert.equal(refused.status, 405);
const published = docker('port', phoenixd).trim();
assert.equal(published, '', 'phoenixd publishes a port: ' + published);
step('no other route answers, and phoenixd publishes no port');

// 6. phoenixd sits on the app's private network only: the LNURL container
// reaches its API, a container on the network shared with other apps does not.
const lnurl = container('lnurl');
const inspect = JSON.parse(docker('inspect', lnurl))[0];
const phoenixdNetworks = JSON.parse(docker('inspect', phoenixd))[0].NetworkSettings.Networks;
const privateNetwork = project + '_phoenixd';
const sharedNetwork = project + '_default';
assert.deepEqual(Object.keys(phoenixdNetworks), [privateNetwork]);
assert.deepEqual(Object.keys(inspect.NetworkSettings.Networks).sort(), [sharedNetwork, privateNetwork].sort());
const phoenixdAddress = phoenixdNetworks[privateNetwork].IPAddress;
const phoenixdUrl = inspect.Config.Env.find((entry) => entry.startsWith('PHOENIXD_URL=')).split('=')[1];
assert.equal(phoenixdUrl, 'http://' + phoenixdAddress + ':9740');
const connect =
  'const socket = require("node:net").connect({ host: process.argv[1], port: 9740, timeout: 4000 });' +
  'const end = (word) => { console.log(word); socket.destroy(); };' +
  'socket.on("connect", () => end("open"));' +
  'socket.on("timeout", () => end("closed"));' +
  'socket.on("error", () => end("closed"));';
assert.equal(docker('exec', lnurl, 'node', '-e', connect, phoenixdAddress).trim(), 'open');
const outsider = docker(
  'run', '--rm', '--network', sharedNetwork, '--entrypoint', 'node', inspect.Config.Image, '-e', connect, phoenixdAddress,
).trim();
assert.equal(outsider, 'closed', 'the phoenixd API answers on the shared network');
step('phoenixd is on the private network only; its API is closed to the shared network');

// 7. The LNURL container runs unprivileged on a read-only file system.
assert.equal(inspect.Config.User, '1000:1000');
assert.equal(inspect.HostConfig.ReadonlyRootfs, true);
assert.deepEqual(inspect.HostConfig.CapDrop, ['ALL']);
step('the LNURL container runs as 1000:1000, read-only, without capabilities');

// 8. The start-up probe reports phoenixd on the expected chain. It retries
// every 15 seconds, so the line may come after the checks above.
const logs = await waitFor('start-up probe', async () => {
  const text = docker('logs', lnurl);
  return { done: /"event":"phoenixd-(ready|wrong-chain)"/.test(text), value: text, reason: 'no probe result yet' };
});
assert.match(logs, /"event":"phoenixd-ready","chain":"testnet3"/);
assert.doesNotMatch(logs, /phoenixd-wrong-chain/);
step('the start-up probe reports phoenixd ready on testnet3');

// 9. The logs hold neither the comment, the invoice nor the password.
const password = inspect.Config.Env.find((entry) => entry.startsWith('PHOENIXD_PASSWORD=')).split('=')[1];
assert.ok(password.length >= 32);
for (const secret of [COMMENT, encodeURIComponent(COMMENT), answer.pr, password]) {
  assert.ok(!logs.includes(secret), 'the logs contain a value they should not');
}
step('logs: ' + logs.trim().split('\n').length + ' lines, no comment, invoice or password');

console.log('All end-to-end checks passed.');
