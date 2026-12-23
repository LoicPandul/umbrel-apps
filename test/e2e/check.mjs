// Checks a running stack from the outside: a full LNURL-pay exchange through
// the stand-in of the tunnel, the invoice decoded by phoenixd itself, and what
// can and cannot be reached from each network.
//
// Usage: node test/e2e/check.mjs <public-url> <compose-project> <app-compose-file>

import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';

import { decodeInvoice, sha256Hex } from '../helpers/load-server.mjs';
import { zapRequest } from '../helpers/zap-request.mjs';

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
// What the payer reads is the message of the app's compose file, as Docker
// handed it to the container: the same string, accented letter included, and
// the metadata is that string and the address, written one way only.
const message = app.lnurl.environment.LNURL_DESCRIPTION;
assert.equal(message, 'Sats for Lo' + String.fromCodePoint(0xef) + 'c (Pandul). Thanks!');
assert.deepEqual(metadata, [['text/identifier', 'sats@pandul.fr'], ['text/plain', message]]);
assert.equal(lookup.metadata, JSON.stringify(metadata));
assert.equal(Buffer.byteLength(lookup.metadata, 'utf8'), lookup.metadata.length + 1);
const callback = new URL(lookup.callback);
step('lookup: ' + JSON.stringify({ ...lookup, metadata }));
step('the payer reads "' + message + '": metadata of ' + Buffer.byteLength(lookup.metadata, 'utf8') + ' bytes, sha256 ' + sha256Hex(lookup.metadata));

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
// its API, a container on the network shared with other apps does not. No
// container of the app is on that network: `neighbour`, which stands for
// another app, is alone there.
const tunnel = container('tunnel');
const inspected = (id) => JSON.parse(docker('inspect', id))[0];
const inspect = inspected(lnurl);
const phoenixdInspect = inspected(phoenixd);
const tunnelInspect = inspected(tunnel);
const networksOf = (details) => details.NetworkSettings.Networks;
const privateNetwork = project + '_phoenixd';
const tunnelNetwork = project + '_tunnel';
const sharedNetwork = project + '_default';
const torNetwork = project + '_tor';
const torOutNetwork = project + '_tor-out';
assert.deepEqual(Object.keys(networksOf(phoenixdInspect)), [privateNetwork]);
assert.deepEqual(Object.keys(networksOf(tunnelInspect)), [tunnelNetwork]);
assert.deepEqual(Object.keys(networksOf(inspect)).sort(), [privateNetwork, tunnelNetwork, torNetwork].sort());
const onSharedNetwork = Object.values(JSON.parse(docker('network', 'inspect', sharedNetwork))[0].Containers).map(
  (member) => member.Name,
);
assert.equal(onSharedNetwork.length, 1, onSharedNetwork.join(' '));
assert.match(onSharedNetwork[0], /neighbour/);
const environment = Object.fromEntries(
  inspect.Config.Env.map((entry) => [entry.slice(0, entry.indexOf('=')), entry.slice(entry.indexOf('=') + 1)]),
);
const phoenixdAddress = networksOf(phoenixdInspect)[privateNetwork].IPAddress;
assert.equal(environment.PHOENIXD_URL, 'http://' + phoenixdAddress + ':9740');
const connect =
  'const socket = require("node:net").connect({ host: process.argv[1], port: Number(process.argv[2] ?? 9740), timeout: 4000 });' +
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

// 8. Invoices are for the tunnel alone. The LNURL server has no address on
// the network shared with other apps, and from there the invoice listener
// cannot be reached at any address the server has; from the tunnel's own
// network, any other address than the tunnel is turned away.
const get =
  'fetch(process.argv[1], { signal: AbortSignal.timeout(4000) })' +
  '.then(async (answer) => console.log(answer.status + " " + (await answer.text())), () => console.log("closed"));';
const from = (network, url) =>
  docker('run', '--rm', '--network', network, '--entrypoint', 'node', inspect.Config.Image, '-e', get, url).trim();
assert.equal(networksOf(inspect)[sharedNetwork], undefined);
const tunnelSide = networksOf(inspect)[tunnelNetwork].IPAddress;
const serverAddresses = Object.values(networksOf(inspect)).map((membership) => membership.IPAddress);
assert.deepEqual([...serverAddresses].sort(), ['10.47.83.11', '10.47.83.27', '10.47.83.3']);
const invoicePort = environment.PORT ?? '8080';
assert.equal(environment.BIND_ADDRESS, tunnelSide);
assert.equal(environment.ALLOWED_PEER, networksOf(tunnelInspect)[tunnelNetwork].IPAddress);
// Several requests at once from one container put on a network.
const getAll =
  'Promise.all(process.argv.slice(1).map((url) => fetch(url, { signal: AbortSignal.timeout(4000) })' +
  '.then(async (answer) => answer.status + " " + (await answer.text()), () => "closed")))' +
  '.then((answers) => console.log(JSON.stringify(answers)));';
const fromAll = (network, urls) =>
  JSON.parse(docker('run', '--rm', '--network', network, '--entrypoint', 'node', inspect.Config.Image, '-e', getAll, ...urls));
const invoiceUrls = serverAddresses.map((address) => 'http://' + address + ':' + invoicePort + callback.pathname + query);
assert.deepEqual(fromAll(sharedNetwork, invoiceUrls), invoiceUrls.map(() => 'closed'));
// Not turned away by the server: never delivered to it. A connection that
// reached the server would open at the address it listens on and be refused
// at once at the others; from the shared network none gets any answer. From
// the network of the tunnel the same probe opens, before the server drops it.
const knock =
  'Promise.all(process.argv.slice(2).map((host) => new Promise((resolve) => {' +
  ' const socket = require("node:net").connect({ host, port: Number(process.argv[1]), timeout: 4000 });' +
  ' const end = (word) => { resolve(word); socket.destroy(); };' +
  ' socket.on("connect", () => end("open"));' +
  ' socket.on("timeout", () => end("no answer"));' +
  ' socket.on("error", (error) => end(error.code));' +
  '}))).then((answers) => console.log(JSON.stringify(answers)));';
const knockFrom = (network, addresses) =>
  JSON.parse(docker('run', '--rm', '--network', network, '--entrypoint', 'node', inspect.Config.Image, '-e', knock, invoicePort, ...addresses));
const knocks = knockFrom(sharedNetwork, serverAddresses);
for (const [index, answer] of knocks.entries()) {
  assert.match(answer, /^(no answer|EHOSTUNREACH|ENETUNREACH)$/, serverAddresses[index] + ' from the shared network: ' + answer);
}
assert.deepEqual(knockFrom(tunnelNetwork, [tunnelSide]), ['open']);
assert.equal(from(tunnelNetwork, 'http://' + tunnelSide + ':' + invoicePort + callback.pathname + query), 'closed');
step('the invoice listener answers the tunnel only: out of reach of the shared network (' + knocks.join(', ') + '), closed to its own');

// 9. The LNURL server has no second listener any more: what the app shows on
// the device is the page of another container (checks 19 to 25). Nothing of
// the server answers from the network shared with other apps, at any of its
// addresses.
assert.equal(environment.STATUS_PORT, undefined);
const lookupUrls = serverAddresses.flatMap((address) =>
  ['8081', '8082', invoicePort].map((port) => 'http://' + address + ':' + port + '/.well-known/lnurlp/sats'),
);
assert.equal(lookupUrls.length, 9);
assert.deepEqual(fromAll(sharedNetwork, lookupUrls), lookupUrls.map(() => 'closed'));
assert.equal(invoicesOfThisRun().length, 1, 'an invoice was created from the shared network');
step('the LNURL server is off the network shared with other apps: no address there, and nothing of it answers from there');

// The way out of the zap receipts: the proxy is on its two networks only,
// and its port is on a network that leads nowhere else. The LNURL server
// reaches it; a container on the network shared with other apps does not.
const torInspect = inspected(container('tor'));
assert.deepEqual(Object.keys(networksOf(torInspect)).sort(), [torNetwork, torOutNetwork].sort());
assert.equal(JSON.parse(docker('network', 'inspect', torNetwork))[0].Internal, true);
const proxyAddress = networksOf(torInspect)[torNetwork].IPAddress;
assert.equal(environment.NOSTR_PROXY, 'socks5h://' + proxyAddress + ':9050');
assert.equal(docker('exec', lnurl, 'node', '-e', connect, proxyAddress, '9050').trim(), 'open');
for (const address of [proxyAddress, networksOf(torInspect)[torOutNetwork].IPAddress]) {
  const fromShared = docker(
    'run', '--rm', '--network', sharedNetwork, '--entrypoint', 'node', inspect.Config.Image, '-e', connect, address, '9050',
  ).trim();
  assert.equal(fromShared, 'closed', 'the proxy answers on the shared network at ' + address);
}
step('the proxy of the zap receipts is on its own two networks: open to the LNURL server, closed to the shared network');

// 10. Every container runs without capabilities; all but phoenixd run as
// 1000:1000 on a read-only file system.
const sweep = container('sweep');
const dashboard = container('dashboard');
const sweepInspect = inspected(sweep);
const dashboardInspect = inspected(dashboard);
const all = [
  ['phoenixd', phoenixdInspect],
  ['lnurl', inspect],
  ['tunnel', tunnelInspect],
  ['tor', torInspect],
  ['sweep', sweepInspect],
  ['dashboard', dashboardInspect],
];
for (const [name, details] of all) {
  assert.deepEqual(details.HostConfig.CapDrop, ['ALL'], name);
  assert.deepEqual(details.HostConfig.SecurityOpt, ['no-new-privileges:true'], name);
  assert.equal(details.HostConfig.Privileged, false, name);
}
for (const [name, details] of all.slice(1)) {
  assert.equal(details.Config.User, '1000:1000', name);
  assert.equal(details.HostConfig.ReadonlyRootfs, true, name);
}
step('no container has capabilities; all but phoenixd run as 1000:1000, read-only');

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

// The Tor the app ships takes the app's command line: asked to check it, with
// no network, as the user and with the restrictions of the app.
const tor = spawnSync(
  'docker',
  [
    'run', '--rm', '--network', 'none', '--user', app.tor.user, '--read-only', '--cap-drop', 'ALL',
    '--security-opt', 'no-new-privileges:true', '--env', 'HOME=' + app.tor.environment.HOME,
    '--tmpfs', '/data:uid=1000,gid=1000,mode=700', app.tor.image, '--verify-config', ...app.tor.command,
  ],
  { encoding: 'utf8' },
);
assert.equal(tor.status, 0, tor.stdout + tor.stderr);
assert.match(tor.stdout, /Configuration was valid/);
assert.doesNotMatch(tor.stdout + tor.stderr, /\[warn\]|\[err\]/);
step('the Tor image accepts the app command line: ' + /Tor (version )?[0-9.]+/.exec(tor.stdout)?.[0]);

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
// comment, the invoice nor the password. That peer is the probe of check 8,
// at the one address left on the network of the tunnel: no connection from
// anywhere else ever reached the listener.
assert.match(logs, /"event":"peer-refused","peer":"10\.47\.83\.12"/);
assert.doesNotMatch(logs, /"event":"peer-refused","peer":"(?!10\.47\.83\.12")/);
const password = environment.PHOENIXD_PASSWORD;
assert.ok(password.length >= 32);
for (const secret of [COMMENT, encodeURIComponent(COMMENT), answer.pr, password]) {
  assert.ok(!logs.includes(secret), 'the logs contain a value they should not');
}
step('logs: ' + logs.trim().split('\n').length + ' lines, no comment, invoice or password');

// 14. Nostr zaps. The key of the receipts was created at the first start, in
// a file of its own that the LNURL container alone mounts, and the pay
// request announces its public key. The file itself is never read here.
assert.equal(lookup.allowsNostr, true);
assert.match(lookup.nostrPubkey, /^[0-9a-f]{64}$/);
assert.equal(docker('exec', lnurl, 'stat', '-c', '%a %u:%g %s', '/nostr/key').trim(), '600 1000:1000 65');
assert.match(logs, new RegExp('"event":"nostr-enabled","pubkey":"' + lookup.nostrPubkey + '","relays":1'));
const keyMount = inspect.Mounts.find((mount) => mount.Destination === '/nostr');
assert.equal(keyMount.RW, true);
for (const [name, details] of [['phoenixd', phoenixdInspect], ['tunnel', tunnelInspect]]) {
  assert.ok(!details.Mounts.some((mount) => mount.Source.startsWith(keyMount.Source)), name + ' mounts the key');
}
step('zaps: receipt key ' + lookup.nostrPubkey + ', in a file of mode 600 that the LNURL server alone mounts');

// 15. A zap request, on the same route: its invoice commits to the request
// and to nothing else, as phoenixd reads it.
const ZAP_MESSAGE = 'e2e zap';
const zap = zapRequest({
  amountMsat: AMOUNT_MSAT,
  content: ZAP_MESSAGE,
  relays: ['wss://relay.zaps.test:8443', 'wss://decoy.zaps.test:8443'],
});
const zapRaw = JSON.stringify(zap);
const zapQuery = (event) => '?amount=' + AMOUNT_MSAT + '&nostr=' + encodeURIComponent(JSON.stringify(event));
// The checks above used some of the invoices one client may ask for: wait
// for the allowance to come back rather than fail on it.
const askCallback = (event) =>
  waitFor('callback allowance', async () => {
    const result = await getJson(callback.pathname + zapQuery(event));
    return { done: result.status !== 429, value: result, reason: 'too many requests' };
  });
const zapAnswer = await askCallback(zap);
assert.equal(zapAnswer.status, 200, JSON.stringify(zapAnswer.body));
const zapInvoice = decodeInvoice(zapAnswer.body.pr);
assert.equal(zapInvoice.descriptionHash, sha256Hex(zapRaw));
assert.notEqual(zapInvoice.descriptionHash, sha256Hex(lookup.metadata));
const zapDecoded = JSON.parse(
  docker('exec', phoenixd, '/phoenix/phoenix-cli', 'decodeinvoice', '--invoice', zapAnswer.body.pr),
);
assert.equal(zapDecoded.descriptionHash, sha256Hex(zapRaw));
assert.equal(zapDecoded.amount, AMOUNT_MSAT);
assert.equal(zapDecoded.paymentHash, zapInvoice.paymentHash);
const zapsListed = () =>
  JSON.parse(
    docker('exec', phoenixd, '/phoenix/phoenix-cli', 'listincomingpayments', '--all', 'true', '--externalId', ZAP_MESSAGE),
  );
assert.equal(zapsListed().length, 1);
assert.equal(zapsListed()[0].paymentHash, zapInvoice.paymentHash);
step('zap request of ' + zapRaw.length + ' characters: phoenixd decodes its invoice, descriptionHash=sha256(zap request)');

// 16. Zap requests that must be refused, and create nothing.
const forged = { ...zap, sig: zapRequest({ content: 'another event' }).sig };
for (const [event, reason] of [
  [forged, /signature is not valid/],
  [zapRequest({ amountMsat: AMOUNT_MSAT + 1000, content: ZAP_MESSAGE }), /amount differs/],
  [zapRequest({ amountMsat: AMOUNT_MSAT, content: ZAP_MESSAGE, kind: 1 }), /kind 9734/],
]) {
  const { status, body } = await askCallback(event);
  assert.equal(status, 400, String(reason));
  assert.match(body.reason, reason);
}
assert.equal(zapsListed().length, 1, 'a refused zap request created an invoice');
step('a forged signature, another amount and another kind of event are refused; no invoice created');

// The same zap, still signed and valid, with one more field: taken as long as
// it stays shallow, refused unread once it nests deeper than any event does.
const withField = (depth) => ({ ...zap, extra: JSON.parse('['.repeat(depth) + ']'.repeat(depth)) });
const tooDeep = await askCallback(withField(20));
assert.equal(tooDeep.status, 400);
assert.match(tooDeep.body.reason, /not valid JSON/);
assert.equal(zapsListed().length, 1, 'a zap request nested too deep created an invoice');
const shallow = await askCallback(withField(2));
assert.equal(shallow.status, 200, JSON.stringify(shallow.body));
assert.equal(zapsListed().length, 2);
step('a zap request nested 21 deep is refused and creates no invoice; the same one, nested 3 deep, gets its own');

// 17. What the server asks phoenixd once an invoice is out, with the limited
// password: whether it was paid. Only that is printed, never the answer.
const ask =
  'fetch(process.env.PHOENIXD_URL + "/payments/incoming/" + process.argv[1], { headers: { authorization: ' +
  '"Basic " + Buffer.from("lnurl:" + process.env.PHOENIXD_PASSWORD).toString("base64") } })' +
  '.then(async (answer) => { const body = answer.status === 200 ? await answer.json() : {};' +
  ' console.log(answer.status + " " + body.isPaid + " " + (body.paymentHash === process.argv[1])); });';
assert.equal(docker('exec', lnurl, 'node', '-e', ask, zapInvoice.paymentHash).trim(), '200 false true');
assert.equal(docker('exec', lnurl, 'node', '-e', ask, 'ee'.repeat(32)).trim(), '404 undefined false');
step('phoenixd tells the limited password that the invoice is unpaid, and knows no other');

// 18. Unpaid: no receipt. The relay of the run was never sent an event, the
// relay the zap request names besides was never contacted, and the logs
// hold nothing of the zap request. Both relays are on a network of the
// server, which could have reached them without the proxy.
await sleep(8000);
for (const name of ['relay', 'decoy']) {
  assert.ok(Object.keys(networksOf(inspected(container(name)))).includes(tunnelNetwork), name + ' is out of reach of the server');
}
const relayLogs = docker('logs', container('relay'));
const decoyLogs = docker('logs', container('decoy'));
assert.match(relayLogs, /"listening":8443/);
assert.match(decoyLogs, /"listening":8443/);
assert.doesNotMatch(relayLogs, /"connection"|"event"/);
assert.doesNotMatch(decoyLogs, /"connection"|"event"/);
// The proxy was asked nothing either.
const proxyLogs = docker('logs', container('tor'));
assert.match(proxyLogs, /"listening":9050/);
assert.doesNotMatch(proxyLogs, /"socks"/);
const zapLogs = docker('logs', lnurl);
assert.doesNotMatch(zapLogs, /zap-receipt/);
assert.match(zapLogs, /"route":"callback","method":"GET","amountSat":21,"comment":true,"zap":true,"status":200/);
for (const value of [zap.pubkey, zap.id, zap.sig, ZAP_MESSAGE, zapAnswer.body.pr, password]) {
  assert.ok(!zapLogs.includes(value), 'the logs contain a value they should not');
}
step('unpaid zap: no receipt sent, no relay contacted, the proxy asked nothing, nothing of the zap request in the logs');

// --- The automatic transfer and the page of the app, on a real phoenixd ------
// phoenixd has no funds here: what is checked is who holds what, who reaches
// whom, and that the calls of the transfer are the ones phoenixd knows. A
// balance that leaves is the third part of the run (check-transfer.mjs).

const { dirname, join } = await import('node:path');
const appData = dirname(appCompose);
const image = inspect.Config.Image;
const envOf = (details) =>
  Object.fromEntries(details.Config.Env.map((entry) => [entry.slice(0, entry.indexOf('=')), entry.slice(entry.indexOf('=') + 1)]));
const sweepEnvironment = envOf(sweepInspect);
const dashboardEnvironment = envOf(dashboardInspect);
const mountsOf = (details) => details.Mounts.map((mount) => mount.Destination + (mount.RW ? ' rw' : ' ro')).sort();
const execIn = (id, ...command) => docker('exec', id, ...command).trim();
const sweepStatus = () => JSON.parse(execIn(dashboard, 'cat', '/status/sweep.json'));
const waitForStatus = (label, wanted) =>
  waitFor(label, async () => {
    const status = sweepStatus();
    return { done: wanted(status), value: status, reason: status.state };
  });

// A request made from the device itself ('host'), or from a container put on
// a network of Docker, with the headers and the body given.
const { fromDevice, fromNetwork } = await import('./device.mjs');
const request = (network, url, options) =>
  network === 'host' ? fromDevice(url, options) : fromNetwork(image, network, url, options);

// 19. phoenixd started on the empty file the app ships, and wrote its
// full-access password in it. The transfer mounts that one file and nothing
// else of phoenixd: the seed is out of its reach, and out of the page's.
assert.deepEqual(mountsOf(sweepInspect), [
  '/app/sweep.mjs ro',
  '/offer ro',
  '/phoenixd/phoenix.conf ro',
  '/settings ro',
  '/status rw',
]);
assert.deepEqual(mountsOf(dashboardInspect), ['/app/dashboard.mjs ro', '/settings rw', '/status ro']);
const phoenixdFiles = execIn(phoenixd, 'ls', '-A', '/phoenix/.phoenix').split('\n');
assert.ok(phoenixdFiles.includes('seed.dat') && phoenixdFiles.includes('phoenix.conf'), phoenixdFiles.join(' '));
assert.equal(execIn(sweep, 'ls', '-A', '/phoenixd'), 'phoenix.conf');
for (const [name, id] of [['sweep', sweep], ['dashboard', dashboard], ['lnurl', lnurl]]) {
  assert.equal(execIn(id, 'sh', '-c', 'find / -path /proc -prune -o -name "seed.dat" -print 2> /dev/null | wc -l'), '0', name + ' sees a seed');
}
for (const [name, id] of [['dashboard', dashboard], ['lnurl', lnurl]]) {
  assert.equal(execIn(id, 'sh', '-c', 'find / -path /proc -prune -o -name "phoenix.conf" -print 2> /dev/null | wc -l'), '0', name + ' sees the password file');
  assert.equal(execIn(id, 'sh', '-c', 'ls /offer 2> /dev/null | wc -l'), '0', name + ' sees the offer directory');
}
assert.equal(sweepEnvironment.PHOENIXD_PASSWORD, undefined);
assert.equal(dashboardEnvironment.PHOENIXD_PASSWORD, password);
step('the transfer mounts phoenix.conf alone; neither it, the page nor the LNURL server can see the seed');

// 20. The transfer listens to the payment events of the real phoenixd, with
// that password, and waits: no offer file yet.
const sweepLogs = () => docker('logs', sweep);
await waitFor('the payment events', async () => ({
  done: /"event":"listening"/.test(sweepLogs()),
  reason: 'the transfer is not listening yet',
}));
const waiting = await waitForStatus('the first report', (status) => status.state === 'no-offer');
assert.deepEqual(waiting.offer, { present: false, valid: false, hint: null });
assert.equal(waiting.thresholdSat, 1000);
// The one socket that listens in its container is the name resolver Docker
// puts in every container, on an address of the loopback.
assert.equal(execIn(sweep, 'sh', '-c', 'netstat -ltn | grep LISTEN | grep -v " 127\\.0\\.0\\.11:" | wc -l'), '0');
assert.match(execIn(dashboard, 'sh', '-c', 'netstat -ltn | grep LISTEN | grep -v " 127\\.0\\.0\\.11:"'), /^tcp\s+\d+\s+\d+\s+10\.47\.83\.18:8082\s/);
assert.deepEqual(Object.keys(networksOf(sweepInspect)), [privateNetwork]);
assert.equal(docker('port', sweep).trim(), '');
step('the transfer follows the payment events of phoenixd, listens on no port and reports: no offer, threshold 1000');

// 21. An offer is put in place, the way the owner does: a file in the app
// data. Real ones, on testnet, made by phoenixd itself. The offer it gives
// out for the node, with its "getoffer" command and in its log at each start,
// is the one an owner could take for the offer of a wallet: phoenixd reads it
// as an offer, and the transfer refuses it, since what is sent to it comes
// back less the fee. A string that only looks like an offer is turned down.
// Another offer, as "createoffer" makes them, stands for the one of a wallet.
const ownOffer = execIn(phoenixd, '/phoenix/phoenix-cli', 'getoffer');
assert.match(ownOffer, /^lno1[a-z0-9]{40,}$/);
assert.ok(docker('logs', phoenixd).includes(ownOffer), 'phoenixd no longer prints its offer at start');
const hintOf = (text) => text.slice(0, 10) + '...' + text.slice(-6);
const putOffer = (text) =>
  docker(
    'run', '--rm', '--user', '1000:1000', '--volume', join(appData, 'data', 'sweep') + ':/offer', '--entrypoint', 'sh', image,
    '-c', 'umask 077 && printf "%s\\n" "$1" > /offer/offer', 'sh', text,
  );
putOffer(ownOffer);
const ownRefused = await waitForStatus('the offer of the node to be refused', (status) => status.offer.valid === true);
assert.equal(ownRefused.state, 'own-offer');
assert.deepEqual(ownRefused.offer, { present: true, valid: true, hint: hintOf(ownOffer) });
assert.equal(ownRefused.lastTransfer, null);
assert.match(
  request('host', 'http://' + dashboardEnvironment.BIND_ADDRESS + ':' + dashboardEnvironment.PORT + '/').text,
  /The offer file holds an offer of the node itself, not the offer of your wallet\. Nothing is sent\./,
);
putOffer('lno1' + 'q'.repeat(120));
const turnedDown = await waitForStatus('the false offer to be refused', (status) => status.state === 'invalid-offer');
assert.deepEqual(turnedDown.offer, { present: true, valid: false, hint: 'lno1qqqqqq...qqqqqq' });
const offer = execIn(phoenixd, '/phoenix/phoenix-cli', 'createoffer', '--description', 'e2e');
assert.match(offer, /^lno1[a-z0-9]{40,}$/);
assert.notEqual(offer, ownOffer);
putOffer(offer);
const hint = hintOf(offer);
const ready = await waitForStatus('the offer to be read', (status) => status.offer.valid === true);
assert.deepEqual(ready.offer, { present: true, valid: true, hint });
assert.equal(ready.state, 'below-threshold');
assert.equal(ready.lastTransfer, null);
step('an offer file is read within seconds: the offer of the node itself is refused, a false one too, another one is accepted; nothing to send');

// 22. Spending is closed to the limited-access password, the one the page
// and the LNURL server hold, and open to the one of the transfer. Nothing is
// sent: the node has no funds. The password is read inside the container and
// never printed.
const pay =
  'const fs = require("node:fs");' +
  'const password = process.env.PHOENIXD_PASSWORD ?? /^http-password=(\\S+)$/m.exec(fs.readFileSync(process.env.PHOENIXD_CONF_FILE, "utf8"))[1];' +
  'fetch(process.env.PHOENIXD_URL + "/payoffer", { method: "POST", headers: { authorization: "Basic " + Buffer.from(":" + password).toString("base64"),' +
  ' "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ offer: process.argv[1], sendAll: "true" }) })' +
  '.then((answer) => console.log(answer.status));';
assert.equal(execIn(dashboard, 'node', '-e', pay, offer), '401');
assert.equal(execIn(lnurl, 'node', '-e', pay, offer), '401');
const withFullAccess = execIn(sweep, 'node', '-e', pay, offer);
assert.notEqual(withFullAccess, '401');
assert.notEqual(withFullAccess, '404');
step('phoenixd refuses a payment to the page and to the LNURL server (401), not to the transfer (' + withFullAccess + ', no funds)');

// 22b. The two questions the transfer asks to tell an offer of the node
// itself, put to the real phoenixd by the code the app ships: which offer is
// its own, and whether it received a given payment. It knows the invoice of
// step 2 as one of its own, and has never heard of another payment hash.
const ownOfferQuestions =
  'const fs = require("node:fs");' +
  'const password = /^http-password=(\\S+)$/m.exec(fs.readFileSync(process.env.PHOENIXD_CONF_FILE, "utf8"))[1];' +
  'import("/app/sweep.mjs").then(async ({ PhoenixdClient }) => {' +
  '  const client = new PhoenixdClient({ baseUrl: process.env.PHOENIXD_URL, password, timeoutMs: 10000, payTimeoutMs: 10000 });' +
  '  const [own, unknown, ...offers] = process.argv.slice(1);' +
  '  const ownOffer = await client.getOwnOffer();' +
  '  console.log(JSON.stringify({ own: await client.hasReceived(own), unknown: await client.hasReceived(unknown),' +
  '    offers: offers.map((text) => text === ownOffer) }));' +
  '});';
assert.deepEqual(
  JSON.parse(execIn(sweep, 'node', '-e', ownOfferQuestions, invoice.paymentHash, sha256Hex('no such payment'), ownOffer, offer)),
  { own: true, unknown: false, offers: [true, false] },
);
step('the real phoenixd tells the transfer which offer is its own, and which payment it received itself');

// 23. The page answers the device, and the device alone. From the device its
// address is reached from the first address of its network, which is where
// the gateway of umbrelOS connects from. Another app, a container of this
// app, or a container put on the page's own network gets nothing.
const pageNetwork = project + '_dashboard';
assert.deepEqual(Object.keys(networksOf(dashboardInspect)).sort(), [pageNetwork, privateNetwork].sort());
const pageAddress = networksOf(dashboardInspect)[pageNetwork].IPAddress;
assert.equal(pageAddress, dashboardEnvironment.BIND_ADDRESS);
assert.equal(dashboardEnvironment.ALLOWED_PEER, networksOf(dashboardInspect)[pageNetwork].Gateway);
const pageUrl = 'http://' + pageAddress + ':' + dashboardEnvironment.PORT;
const page = request('host', pageUrl + '/');
assert.equal(page.status, 200, JSON.stringify(page).slice(0, 300));
assert.match(page.text, /<h1 translate="no"><svg class="sign"[^>]*>.*?<\/svg><span>sats@pandul\.fr<\/span><\/h1>/);
assert.match(page.text, /<span class="amount">0 sat<\/span> <span class="unit">in the node<\/span>/);
assert.match(page.text, /Nothing sent yet/);
assert.match(page.text, /phoenixd [0-9.]+[^<]* on testnet3/);
assert.match(page.text, /No donations yet/);
assert.ok(page.text.includes('<code>' + hint + '</code>'));
assert.ok(!page.text.includes(offer));
assert.doesNotMatch(page.text, /<script|The node is not answering|did not load|The node runs on/);
assert.match(page.csp, /^default-src 'none'; style-src 'self'/);
assert.equal(request('host', pageUrl + '/style.css').status, 200);
const insideAddress = networksOf(dashboardInspect)[privateNetwork].IPAddress;
for (const [network, url] of [
  [sharedNetwork, pageUrl],
  [tunnelNetwork, pageUrl],
  [privateNetwork, pageUrl],
  [privateNetwork, 'http://' + insideAddress + ':' + dashboardEnvironment.PORT],
  [pageNetwork, pageUrl],
]) {
  assert.equal(request(network, url + '/').status, 'closed', network + ' ' + url);
}
assert.match(docker('logs', dashboard), /"event":"peer-refused","peer":"10\.47\.83\.(19|2[0-2])"/);
assert.equal(docker('port', dashboard).trim(), '');
// And the tunnel carries nothing of it to the Internet.
for (const path of ['/', '/style.css', '/threshold']) assert.equal((await getJson(path)).status, 404, path);
step('the page answers the device (balance, channel, chain, offer hint) and is closed to every other network and to the tunnel');

// 24. The threshold is set from the page, by its own form alone, and the
// transfer takes it within seconds.
const token = /name="token" value="([0-9a-f]{64})"/.exec(page.text)[1];
const form = (fields, headers = {}) =>
  request('host', pageUrl + '/threshold', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', origin: pageUrl, ...headers },
    body: new URLSearchParams(fields).toString(),
  });
assert.equal(form({ token, thresholdSat: '2500' }, { origin: 'http://evil.example' }).status, 403);
assert.equal(form({ token, thresholdSat: '2500' }, { origin: 'http://' + pageAddress + ':8080' }).status, 403);
assert.equal(form({ token: 'f'.repeat(64), thresholdSat: '2500' }).status, 403);
assert.equal(form({ token, thresholdSat: '50' }).status, 422);
assert.equal(form({ token, thresholdSat: '5000001' }).status, 422);
// None of these left a file: the directory holds what the app ships, no more.
assert.equal(execIn(dashboard, 'ls', '-A', '/settings'), '.gitkeep');
const saved = form({ token, thresholdSat: '2500' });
assert.equal(saved.status, 303);
assert.equal(saved.location, '/?saved=1#transfer');
assert.equal(execIn(dashboard, 'cat', '/settings/sweep.json'), '{"thresholdSat":2500}');
const taken = await waitForStatus('the new threshold', (status) => status.thresholdSat === 2500);
assert.equal(taken.state, 'below-threshold');
assert.match(request('host', pageUrl + '/?saved=1').text, /Threshold saved\./);
// The page cannot write where the transfer reads its destination or reports.
assert.notEqual(spawnSync('docker', ['exec', dashboard, 'sh', '-c', 'echo x > /status/sweep.json']).status, 0);
assert.notEqual(spawnSync('docker', ['exec', sweep, 'sh', '-c', 'echo x > /offer/offer']).status, 0);
assert.notEqual(spawnSync('docker', ['exec', sweep, 'sh', '-c', 'echo x > /settings/sweep.json']).status, 0);
step('threshold: forged, unsigned and out-of-bounds requests refused; 2500 saved from the page and taken by the transfer');

// 25. The logs of the two new containers hold no password and no offer.
const newLogs = sweepLogs() + docker('logs', dashboard);
assert.ok(!newLogs.includes(offer) && !newLogs.includes(offer.slice(20, 60)));
assert.ok(newLogs.includes(hint));
assert.ok(!newLogs.includes(password));
assert.ok(!newLogs.includes(token));
const leaked = spawnSync(
  'docker',
  [
    'exec', '--interactive', sweep, 'node', '-e',
    'const fs = require("node:fs");' +
      'const password = /^http-password=(\\S+)$/m.exec(fs.readFileSync(process.env.PHOENIXD_CONF_FILE, "utf8"))[1];' +
      'console.log(password.length >= 32 && fs.readFileSync(0, "utf8").includes(password));',
  ],
  { input: newLogs + docker('logs', lnurl) + docker('logs', phoenixd), encoding: 'utf8' },
);
assert.equal(leaked.stdout.trim(), 'false', leaked.stderr);
step('logs of the transfer and of the page: ' + newLogs.trim().split('\n').length + ' lines, no password, no offer beyond its two ends');

console.log('All end-to-end checks passed.');
