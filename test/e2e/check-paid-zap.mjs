// Second part of the end-to-end run: an installation that was updated, and a
// zap whose invoice gets paid. phoenixd is a stand-in here (see
// phoenixd-stand-in.mjs): no test can pay a real invoice without funds.
// Everything else is the app as it ships.
//
// Usage: node test/e2e/check-paid-zap.mjs <public-url> <compose-project> <app-data-directory>

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { statSync } from 'node:fs';
import { join } from 'node:path';

import { decodeInvoice, nostrEventId, schnorrVerify, sha256Hex } from '../helpers/load-server.mjs';
import { PAYER_KEY, RECIPIENT, ZAPPED_EVENT, publicKeyOf, zapRequest } from '../helpers/zap-request.mjs';

const [base, project, appData] = process.argv.slice(2);
const PAID_MSAT = 21_000;
const UNPAID_MSAT = 22_000;
const ZAP_MESSAGE = 'e2e paid zap';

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
    'ps', '--quiet',
    '--filter', 'label=com.docker.compose.project=' + project,
    '--filter', 'label=com.docker.compose.service=' + service,
  ).trim();
  assert.ok(id, 'no running container for service ' + service);
  return id;
}

async function waitFor(label, attempt, timeoutMs = 60_000) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    try {
      last = await attempt();
      if (last.done) return last.value;
    } catch (error) {
      last = { reason: error.message };
    }
    await sleep(1000);
  }
  throw new Error(label + ' timed out: ' + JSON.stringify(last?.reason ?? last));
}

// The lines a stand-in printed, as objects.
const linesOf = (service) =>
  docker('logs', container(service))
    .split('\n')
    .filter((line) => line.startsWith('{'))
    .map((line) => JSON.parse(line));

// 1. The update left no directory for the key: the hook created it, for the
// user the server runs as, and the server stored its key there.
assert.equal(statSync(join(appData, 'data', 'nostr')).mode & 0o777, 0o700);
const lookup = await waitFor('lookup', async () => {
  const { status, body } = await getJson('/.well-known/lnurlp/sats');
  return { done: status === 200, value: body, reason: status };
});
assert.equal(lookup.allowsNostr, true);
assert.match(lookup.nostrPubkey, /^[0-9a-f]{64}$/);
const lnurl = container('lnurl');
assert.equal(docker('exec', lnurl, 'stat', '-c', '%a %u:%g', '/nostr').trim(), '700 1000:1000');
assert.equal(docker('exec', lnurl, 'stat', '-c', '%a %u:%g %s', '/nostr/key').trim(), '600 1000:1000 65');
const callback = new URL(lookup.callback);
step('after an update: the hook created the key directory (700, uid 1000), receipt key ' + lookup.nostrPubkey);

// 2. A zap on an event. The request names the relay of the run and another
// one, which is not on the list of the server.
const zap = zapRequest({
  amountMsat: PAID_MSAT,
  content: ZAP_MESSAGE,
  relays: ['wss://decoy.zaps.test:8443', 'wss://relay.zaps.test:8443/'],
  extraTags: [['k', '1']],
});
const zapRaw = JSON.stringify(zap);
const query = (event, amountMsat) => '?amount=' + amountMsat + '&nostr=' + encodeURIComponent(JSON.stringify(event));
const answer = await waitFor('callback', async () => {
  const { status, body } = await getJson(callback.pathname + query(zap, PAID_MSAT));
  return { done: status === 200, value: body, reason: body.reason ?? status };
});
const invoice = decodeInvoice(answer.pr);
assert.equal(invoice.amountMsat, BigInt(PAID_MSAT));
assert.equal(invoice.descriptionHash, sha256Hex(zapRaw));
step('zap request accepted: invoice of ' + PAID_MSAT + ' msat, descriptionHash=sha256(zap request)');

// 3. A second zap, which nobody pays.
const unpaidZap = zapRequest({ amountMsat: UNPAID_MSAT, content: ZAP_MESSAGE, relays: ['wss://relay.zaps.test:8443'] });
const unpaid = await getJson(callback.pathname + query(unpaidZap, UNPAID_MSAT));
assert.equal(unpaid.status, 200);
const unpaidInvoice = decodeInvoice(unpaid.body.pr);

// 4. The stand-in marks the first invoice as paid: the receipt reaches the relay.
const received = await waitFor('the zap receipt', async () => {
  const events = linesOf('relay').filter((line) => line.event).map((line) => line.event);
  return { done: events.length > 0, value: events, reason: 'no event yet' };
});
const paid = linesOf('phoenixd').find((line) => line.paid === invoice.paymentHash);
assert.ok(paid, 'the stand-in never marked the invoice as paid');
assert.equal(received.length, 1);
const [receipt] = received;
assert.equal(receipt.kind, 9735);
assert.equal(receipt.pubkey, lookup.nostrPubkey);
assert.equal(receipt.content, '');
assert.equal(receipt.created_at, Math.floor(paid.completedAt / 1000));
assert.deepEqual(receipt.tags, [
  ['p', RECIPIENT],
  ['e', ZAPPED_EVENT],
  ['k', '1'],
  ['P', publicKeyOf(PAYER_KEY)],
  ['bolt11', answer.pr],
  ['description', zapRaw],
]);
step('paid: the relay received a kind 9735 event for the invoice, dated when it was paid');

// 5. What a wallet checks on a receipt (NIP-57 appendix F), plus the
// signature, with the BIP-340 code the test vectors cover.
assert.equal(receipt.id, nostrEventId(receipt));
assert.equal(
  schnorrVerify(Buffer.from(receipt.pubkey, 'hex'), Buffer.from(receipt.id, 'hex'), Buffer.from(receipt.sig, 'hex')),
  true,
);
const tag = (name) => receipt.tags.find(([tagName]) => tagName === name)[1];
assert.equal(decodeInvoice(tag('bolt11')).descriptionHash, sha256Hex(tag('description')));
assert.equal(decodeInvoice(tag('bolt11')).amountMsat, BigInt(JSON.parse(tag('description')).tags.find(([name]) => name === 'amount')[1]));
step('the receipt is signed by the announced key (id ' + receipt.id + '), and its invoice commits to its description');

// 6. The preimage phoenixd hands over, paid or not, went nowhere.
const created = linesOf('phoenixd').filter((line) => line.created);
assert.equal(created.length, 2);
const lnurlLogs = () => docker('logs', lnurl);
for (const { preimage } of created) {
  assert.match(preimage, /^[0-9a-f]{64}$/);
  assert.ok(!JSON.stringify(received).includes(preimage), 'the receipt holds a preimage');
  assert.ok(!lnurlLogs().includes(preimage), 'the logs hold a preimage');
}
assert.ok(!receipt.tags.some(([name]) => name === 'preimage'));
step('the preimage is neither in the receipt nor in the logs');

// 7. The other relay the zap request names was never contacted, the unpaid
// zap got no receipt, and the paid one got a single receipt.
await sleep(12_000);
const asked = linesOf('phoenixd').filter((line) => line.asked);
assert.ok(asked.some((line) => line.asked === unpaidInvoice.paymentHash), 'the unpaid invoice was never asked about');
assert.equal(linesOf('relay').filter((line) => line.event).length, 1);
assert.equal(linesOf('relay').filter((line) => line.connection).length, 1);
assert.deepEqual(
  linesOf('decoy').map((line) => Object.keys(line)[0]),
  ['listening'],
);
const askedAboutPaid = asked.filter((line) => line.asked === invoice.paymentHash).length;
assert.ok(askedAboutPaid >= 1 && askedAboutPaid <= 3, askedAboutPaid + ' looks at the paid invoice');
step('one receipt, one connection to the listed relay, none to the relay the payer added');

// 8. The logs count the relays and say nothing of the payer or the message.
const logs = lnurlLogs();
assert.match(logs, /"event":"zap-receipt","relays":1,"accepted":1/);
assert.equal(logs.match(/zap-receipt/g).length, 1);
assert.match(logs, /"event":"phoenixd-ready","chain":"testnet3"/);
for (const value of [zap.pubkey, zap.id, zap.sig, ZAP_MESSAGE, answer.pr, receipt.id, receipt.sig]) {
  assert.ok(!logs.includes(value), 'the logs contain a value they should not');
}
step('logs: one zap-receipt line with counts only');

console.log('All paid-zap checks passed.');
