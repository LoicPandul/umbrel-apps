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
const torNetwork = project + '_tor';
const torOutNetwork = project + '_tor-out';
assert.deepEqual(Object.keys(networksOf(phoenixdInspect)), [privateNetwork]);
assert.deepEqual(Object.keys(networksOf(tunnelInspect)), [tunnelNetwork]);
assert.deepEqual(
  Object.keys(networksOf(inspect)).sort(),
  [sharedNetwork, privateNetwork, tunnelNetwork, torNetwork].sort(),
);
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

// 10. Every container runs without capabilities; the ones that face a network
// other than phoenixd's run as 1000:1000 on a read-only file system.
for (const [name, details] of [['phoenixd', phoenixdInspect], ['lnurl', inspect], ['tunnel', tunnelInspect], ['tor', torInspect]]) {
  assert.deepEqual(details.HostConfig.CapDrop, ['ALL'], name);
  assert.deepEqual(details.HostConfig.SecurityOpt, ['no-new-privileges:true'], name);
  assert.equal(details.HostConfig.Privileged, false, name);
}
for (const [name, details] of [['lnurl', inspect], ['tunnel', tunnelInspect], ['tor', torInspect]]) {
  assert.equal(details.Config.User, '1000:1000', name);
  assert.equal(details.HostConfig.ReadonlyRootfs, true, name);
}
step('no container has capabilities; LNURL server, tunnel and proxy run as 1000:1000, read-only');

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
// comment, the invoice nor the password.
assert.match(logs, /"event":"peer-refused","peer":"10\.47\.83\.1[2-4]"/);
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
// hold nothing of the zap request.
await sleep(8000);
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

console.log('All end-to-end checks passed.');
