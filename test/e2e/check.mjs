// Checks a running stack from the outside: a full LNURL-pay exchange through
// the stand-in of the tunnel, the invoice decoded by phoenixd itself, and what
// can and cannot be reached from each network.
//
// Usage: node test/e2e/check.mjs <public-url> <compose-project> <app-compose-file>

import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';

import { decodeInvoice, sha256Hex } from '../helpers/load-server.mjs';

const [base, project, appCompose] = process.argv.slice(2);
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

// The app's compose file as Docker reads it, without the overrides of this run.
const app = JSON.parse(
  execFileSync('docker', ['compose', '--file', appCompose, '--file', '-', 'config', '--format', 'json'], {
    encoding: 'utf8',
    input: 'services:\n  app_proxy: !reset null\n',
    stdio: ['pipe', 'pipe', 'pipe'],
  }),
).services;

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

const invoicesOfThisRun = () =>
  JSON.parse(
    docker('exec', phoenixd, '/phoenix/phoenix-cli', 'listincomingpayments', '--all', 'true', '--externalId', COMMENT),
  );
const pending = invoicesOfThisRun();
assert.equal(pending.length, 1);
assert.equal(pending[0].paymentHash, invoice.paymentHash);
assert.equal(pending[0].externalId, COMMENT);
assert.equal(pending[0].isPaid, false);
step('phoenixd lists it as unpaid, with the comment as external id');

// 5. Nothing but the two LNURL routes answers, and neither phoenixd nor the
// LNURL server has a published port.
for (const path of ['/', '/getinfo', '/getbalance', '/createinvoice', '/payments/incoming', '/payinvoice']) {
  const { status, body } = await getJson(path);
  assert.equal(status, 404, path);
  assert.equal(body.status, 'ERROR', path);
}
const refused = await fetch(base + callback.pathname + '?amount=1000', { method: 'POST' });
assert.equal(refused.status, 405);
const lnurl = container('lnurl');
for (const [name, id] of [['phoenixd', phoenixd], ['lnurl', lnurl]]) {
  const published = docker('port', id).trim();
  assert.equal(published, '', name + ' publishes a port: ' + published);
}
step('no other route answers; phoenixd and the LNURL server publish no port');

// 6. phoenixd sits on its private network only: the LNURL container reaches
// its API, a container on the network shared with other apps does not.
const tunnel = container('tunnel');
const inspected = (id) => JSON.parse(docker('inspect', id))[0];
const inspect = inspected(lnurl);
const phoenixdInspect = inspected(phoenixd);
const tunnelInspect = inspected(tunnel);
const networksOf = (details) => details.NetworkSettings.Networks;
const privateNetwork = project + '_phoenixd';
const tunnelNetwork = project + '_tunnel';
const sharedNetwork = project + '_default';
assert.deepEqual(Object.keys(networksOf(phoenixdInspect)), [privateNetwork]);
assert.deepEqual(Object.keys(networksOf(tunnelInspect)), [tunnelNetwork]);
assert.deepEqual(Object.keys(networksOf(inspect)).sort(), [sharedNetwork, privateNetwork, tunnelNetwork].sort());
const environment = Object.fromEntries(
  inspect.Config.Env.map((entry) => [entry.slice(0, entry.indexOf('=')), entry.slice(entry.indexOf('=') + 1)]),
);
const phoenixdAddress = networksOf(phoenixdInspect)[privateNetwork].IPAddress;
assert.equal(environment.PHOENIXD_URL, 'http://' + phoenixdAddress + ':9740');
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
step('phoenixd is on its private network only; its API is closed to the shared network');

// 7. phoenixd runs with the options of the app, on the test chain.
assert.deepEqual(phoenixdInspect.Config.Cmd, ['--chain', 'testnet', ...app.phoenixd.command]);
step('phoenixd runs with the app options: ' + app.phoenixd.command.slice(2).join(' '));

// 8. Invoices are for the tunnel alone. From the network shared with other
// apps, the invoice listener cannot be reached at either of its addresses;
// from the tunnel's own network, any other address is turned away.
const get =
  'fetch(process.argv[1], { signal: AbortSignal.timeout(4000) })' +
  '.then(async (answer) => console.log(answer.status + " " + (await answer.text())), () => console.log("closed"));';
const from = (network, url) =>
  docker('run', '--rm', '--network', network, '--entrypoint', 'node', inspect.Config.Image, '-e', get, url).trim();
const sharedSide = networksOf(inspect)[sharedNetwork].IPAddress;
const tunnelSide = networksOf(inspect)[tunnelNetwork].IPAddress;
const invoicePort = environment.PORT ?? '8080';
assert.equal(environment.BIND_ADDRESS, tunnelSide);
assert.equal(environment.ALLOWED_PEER, networksOf(tunnelInspect)[tunnelNetwork].IPAddress);
assert.equal(from(sharedNetwork, 'http://' + sharedSide + ':' + invoicePort + callback.pathname + query), 'closed');
assert.equal(from(sharedNetwork, 'http://' + tunnelSide + ':' + invoicePort + callback.pathname + query), 'closed');
assert.equal(from(tunnelNetwork, 'http://' + tunnelSide + ':' + invoicePort + callback.pathname + query), 'closed');
step('the invoice listener answers the tunnel only: closed to the shared network and to its own');

// 9. What the app shows on the device: the pay request, and no invoice.
const statusBase = 'http://' + sharedSide + ':' + environment.STATUS_PORT;
const shown = from(sharedNetwork, statusBase + '/.well-known/lnurlp/sats');
assert.equal(shown.slice(0, 4), '200 ');
assert.deepEqual(JSON.parse(shown.slice(4)), lookup);
assert.match(from(sharedNetwork, statusBase + callback.pathname + query), /^404 /);
assert.equal(invoicesOfThisRun().length, 1, 'an invoice was created from the shared network');
step('the status listener shows the same pay request and creates no invoice');

// 10. Every container runs without capabilities; the two that face a network
// other than phoenixd's run as 1000:1000 on a read-only file system.
for (const [name, details] of [['phoenixd', phoenixdInspect], ['lnurl', inspect], ['tunnel', tunnelInspect]]) {
  assert.deepEqual(details.HostConfig.CapDrop, ['ALL'], name);
  assert.deepEqual(details.HostConfig.SecurityOpt, ['no-new-privileges:true'], name);
  assert.equal(details.HostConfig.Privileged, false, name);
}
for (const [name, details] of [['lnurl', inspect], ['tunnel', tunnelInspect]]) {
  assert.equal(details.Config.User, '1000:1000', name);
  assert.equal(details.HostConfig.ReadonlyRootfs, true, name);
}
step('no container has capabilities; LNURL server and tunnel run as 1000:1000, read-only');

// 11. The connector the app ships takes the app's command line: started with
// no network and no token, it stops on the missing token, not on an option.
const connector = spawnSync(
  'docker',
  [
    'run', '--rm', '--network', 'none', '--user', app.tunnel.user, '--read-only', '--cap-drop', 'ALL',
    '--security-opt', 'no-new-privileges:true', app.tunnel.image, ...app.tunnel.command,
  ],
  { encoding: 'utf8' },
);
const said = connector.stdout + connector.stderr;
assert.notEqual(connector.status, 0);
assert.match(said, /Failed to read token file: open \/tunnel\/token: no such file or directory/);
assert.doesNotMatch(said, /flag provided but not defined|Incorrect Usage/);
step('the connector image accepts the app command line and waits for its token');

// 12. The start-up probe reports phoenixd on the expected chain. It retries
// every 15 seconds, so the line may come after the checks above.
const logs = await waitFor('start-up probe', async () => {
  const text = docker('logs', lnurl);
  return { done: /"event":"phoenixd-(ready|wrong-chain)"/.test(text), value: text, reason: 'no probe result yet' };
});
assert.match(logs, /"event":"phoenixd-ready","chain":"testnet3"/);
assert.doesNotMatch(logs, /phoenixd-wrong-chain/);
step('the start-up probe reports phoenixd ready on testnet3');

// 13. The logs name the peer that was turned away, and hold neither the
// comment, the invoice nor the password.
assert.match(logs, /"event":"peer-refused","peer":"10\.47\.83\.1[2-4]"/);
const password = environment.PHOENIXD_PASSWORD;
assert.ok(password.length >= 32);
for (const secret of [COMMENT, encodeURIComponent(COMMENT), answer.pr, password]) {
  assert.ok(!logs.includes(secret), 'the logs contain a value they should not');
}
step('logs: ' + logs.trim().split('\n').length + ' lines, no comment, invoice or password');

console.log('All end-to-end checks passed.');
