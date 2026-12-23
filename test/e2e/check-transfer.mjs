// Third part of the end-to-end run: an installation that was updated, and a
// balance that the automatic transfer sends. phoenixd is a stand-in here (see
// phoenixd-with-balance.mjs): no test can hold funds on a real network. The
// transfer, the page and everything around them are the app as it ships.
//
// Usage: node test/e2e/check-transfer.mjs <compose-project> <app-data-directory>

import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { join } from 'node:path';

import { NODE_OFFER, NODE_SECOND_OFFER, OTHER_OFFER, TEST_OFFER } from '../helpers/fake-phoenixd.mjs';
import { fromDevice } from './device.mjs';

const [project, appData] = process.argv.slice(2);
const HINT = TEST_OFFER.slice(0, 10) + '...' + TEST_OFFER.slice(-6);

const step = (label) => console.log('ok - ' + label);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function docker(...args) {
  return execFileSync('docker', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

function container(service) {
  const id = docker(
    'ps', '--all', '--quiet',
    '--filter', 'label=com.docker.compose.project=' + project,
    '--filter', 'label=com.docker.compose.service=' + service,
  ).trim();
  assert.ok(id, 'no container for service ' + service);
  return id;
}

async function waitFor(label, attempt, timeoutMs = 120_000) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    try {
      last = await attempt();
      if (last.done) return last.value;
    } catch (error) {
      last = { reason: error.message.slice(0, 300) };
    }
    await sleep(1000);
  }
  throw new Error(label + ' timed out: ' + JSON.stringify(last?.reason ?? last));
}

const phoenixd = container('phoenixd');
const sweep = container('sweep');
const dashboard = container('dashboard');
const image = JSON.parse(docker('inspect', sweep))[0].Config.Image;
const execIn = (id, ...command) => docker('exec', id, ...command).trim();

// The stand-in of phoenixd, driven from inside its container.
const node = (command = {}) =>
  JSON.parse(execIn(phoenixd, 'node', '/test/e2e/phoenixd-with-balance.mjs', 'ask', JSON.stringify(command)));
const receive = (amountSat, externalId) => node({ action: 'receive', amountSat, externalId });
const status = () => JSON.parse(execIn(dashboard, 'cat', '/status/sweep.json'));
const waitForStatus = (label, wanted, timeoutMs) =>
  waitFor(
    label,
    async () => {
      const report = status();
      return { done: wanted(report), value: report, reason: report.state };
    },
    timeoutMs,
  );
const sweepLogs = () => docker('logs', sweep);
const events = (name) =>
  sweepLogs()
    .split('\n')
    .filter((line) => line.startsWith('{'))
    .map((line) => JSON.parse(line))
    .filter((line) => line.event === name);

// The page, asked from the device: the only place it answers.
const PAGE = 'http://10.47.83.18:8082';
const ask = (path, options) => fromDevice(PAGE + path, options);
const textOf = (html) =>
  html
    .replace(/<\/?(time|code|span)\b[^>]*>/g, '')
    .replace(/<[^>]*>/g, ' ')
    .replace(/\s+/g, ' ');
const putOffer = (text) =>
  docker(
    'run', '--rm', '--user', '1000:1000', '--volume', join(appData, 'data', 'sweep') + ':/offer', '--entrypoint', 'sh', image,
    '-c', 'umask 077 && printf "%s\\n" "$1" > /offer/offer', 'sh', text,
  );

// 1. The update left no directory for the transfer: the hook made them, for
// the user of the containers, and both new containers run.
await waitFor('the containers', async () => {
  const running = docker('ps', '--filter', 'label=com.docker.compose.project=' + project, '--format', '{{.Label "com.docker.compose.service"}}');
  return { done: ['sweep', 'dashboard', 'phoenixd'].every((name) => running.includes(name)), reason: running };
});
for (const [id, path] of [[sweep, '/offer'], [sweep, '/settings'], [sweep, '/status'], [dashboard, '/settings'], [dashboard, '/status']]) {
  assert.equal(execIn(id, 'stat', '-c', '%a %u:%g', path), '700 1000:1000', path);
}
await waitForStatus('the first report', (report) => report.state === 'no-offer');
await waitFor('the payment events', async () => ({ done: events('listening').length >= 1, reason: 'not listening' }));
step('after an update: directories created for the user 1000, mode 700; the transfer runs and listens for payments');

// 2. Donations arrive, well over the threshold, and no offer is in place:
// nothing leaves, however long it lasts, and the page says why.
receive(3000, 'Thanks for the tutorials!');
receive(2000, '<script>alert(1)</script><img src=x onerror=alert(2)>');
await sleep(50_000);
let state = node();
assert.equal(state.balanceSat, 5000);
assert.deepEqual(state.payments, []);
assert.equal(status().state, 'no-offer');
let page = ask('/');
assert.equal(page.status, 200);
assert.match(textOf(page.text), /5,000 sat in the node/);
assert.match(
  textOf(page.text),
  /The transfer is off There is no offer file yet\. Nothing is sent until the offer of your wallet is in place\./,
);
// The comment written to act in the page is there, as text.
assert.ok(page.text.includes('&lt;script&gt;alert(1)&lt;/script&gt;&lt;img src=x onerror=alert(2)&gt;'));
assert.doesNotMatch(page.text, /<script|<img/);
assert.match(textOf(page.text), /Thanks for the tutorials!/);
step('no offer: 5000 sats over the threshold for 50 s, nothing sent; the page shows the balance, why, and a hostile comment as text');

// 3. The owner puts the offer in place: the whole balance leaves, once, to
// that offer, and the amount and its fee stay within the balance.
putOffer(TEST_OFFER);
let report = await waitForStatus('the first transfer', (current) => current.lastTransfer !== null);
state = node();
assert.equal(state.balanceSat, 0);
assert.equal(state.payments.length, 1);
assert.deepEqual(state.payments[0], { access: 'full', form: { offer: TEST_OFFER, sendAll: 'true' } });
assert.deepEqual(report.offer, { present: true, valid: true, hint: HINT });
assert.ok(report.lastTransfer.amountSat > 4900);
assert.ok(report.lastTransfer.amountSat + report.lastTransfer.feeSat <= 5000);
page = ask('/');
assert.match(textOf(page.text), / 0 sat in the node/);
// What the wallet got is what phoenixd answered; the page adds the cost that
// makes the whole balance.
const got = report.lastTransfer.amountSat;
assert.match(
  textOf(page.text),
  new RegExp(' ' + got.toLocaleString('en-US') + ' sat sent in 30 days The balance is sent once it reaches 1,000 sat\\.'),
);
assert.match(
  textOf(page.text),
  new RegExp(' ' + got.toLocaleString('en-US') + ' sat sent to your wallet, fee ' + (5000 - got) + ' sat '),
);
step(
  'offer in place: one transfer of ' + report.lastTransfer.amountSat + ' sats, fee ' + report.lastTransfer.feeSat +
    ', sent with sendAll to the offer of the file; the page shows it',
);

// 4. Under the threshold nothing leaves; the payment that reaches it starts
// the transfer at once, without waiting for the next periodic check.
receive(600);
await sleep(12_000);
assert.equal(node().payments.length, 1);
assert.equal(status().state, 'below-threshold');
receive(399);
await sleep(12_000);
assert.equal(node().payments.length, 1, '999 sats were sent');
const before = Date.now();
receive(1);
await waitFor('the second transfer', async () => ({ done: node().payments.length === 2, reason: 'not sent' }), 4000);
step('600 then 999 sats stay; at 1000 the transfer leaves ' + (Date.now() - before) + ' ms after the payment');

// 5. The threshold set on the page is the one the transfer uses.
page = ask('/');
const token = /name="token" value="([0-9a-f]{64})"/.exec(page.text)[1];
const saved = ask('/threshold', {
  method: 'POST',
  headers: { 'content-type': 'application/x-www-form-urlencoded', origin: PAGE },
  body: new URLSearchParams({ token, thresholdSat: '3000' }).toString(),
});
assert.equal(saved.status, 303);
await waitForStatus('the new threshold', (current) => current.thresholdSat === 3000);
receive(2500);
await sleep(12_000);
assert.equal(node().payments.length, 2, 'sent under the new threshold');
receive(500);
await waitFor('the third transfer', async () => ({ done: node().payments.length === 3, reason: 'not sent' }), 15_000);
assert.equal(node().balanceSat, 0);
step('threshold raised to 3000 on the page: 2500 sats stay, 3000 leave');

// 6. The wallet cannot receive: one attempt, then a wait, never a loop. Once
// it can again, the balance leaves at the next attempt.
node({ action: 'outcome', payOutcome: 'failed' });
receive(4000);
report = await waitForStatus('the failure', (current) => current.failures === 1);
const failedAt = Date.now();
assert.equal(report.lastFailure.reason, 'recipient is offline or does not have enough inbound liquidity');
for (let round = 0; round < 3; round += 1) receive(100);
await sleep(30_000);
assert.equal(node().payments.length, 4, 'more than one attempt in 30 s');
assert.equal(status().state, 'retry-later');
assert.match(
  textOf(ask('/').text),
  /The last transfer failed Next try (in \d+ min|within a minute)\. The balance stays in the node\./,
);
node({ action: 'outcome', payOutcome: 'sent' });
await waitFor('the retry', async () => ({ done: node().payments.length === 5, reason: 'not retried' }), 60_000);
const retriedAfter = Math.round((Date.now() - failedAt) / 1000);
assert.ok(retriedAfter >= 55, 'retried after ' + retriedAfter + ' s');
report = await waitForStatus('the count to start afresh', (current) => current.failures === 0);
assert.equal(node().balanceSat, 0);
assert.match(textOf(ask('/').text), /Last failure .* recipient is offline or does not have enough inbound liquidity/);
step('failure: one attempt, none for 30 s despite new payments, retried after ' + retriedAfter + ' s and sent');

// 7. The container is killed in the middle of a transfer, and started again:
// while phoenixd still has the payment on its way, nothing more is sent.
node({ action: 'outcome', payOutcome: 'hang' });
receive(6000);
await waitFor('the transfer to be asked', async () => ({ done: node().payments.length === 6, reason: 'not asked' }), 15_000);
assert.equal(status().state, 'sending');
docker('kill', '--signal', 'KILL', sweep);
// New donations, enough to pass the threshold again while the first transfer is out.
receive(5000);
docker('start', sweep);
await sleep(60_000);
state = node();
assert.equal(state.payments.length, 6, 'a second transfer was asked after the restart');
assert.equal(status().state, 'payment-pending');
assert.match(textOf(ask('/').text), /A transfer is on its way The whole balance goes to your wallet\./);
// The payment goes through at last: it is recorded, and what arrived since leaves in its turn.
node({ action: 'settle', paid: true });
node({ action: 'outcome', payOutcome: 'sent' });
await waitFor('the last transfer', async () => ({ done: node().payments.length === 7, reason: 'not sent' }), 30_000);
await waitForStatus('the balance to be empty', (current) => current.state === 'below-threshold');
assert.equal(node().balanceSat, 0);
assert.ok(events('transfer-sent').some((line) => line.late === true));
step('killed during a transfer and restarted: nothing sent for 60 s while the payment was pending, then the new donations left');

// 8. All along, every payment went to the offer of the file, with sendAll and
// the full-access password, and the page asked phoenixd for nothing but reads.
state = node();
assert.equal(state.payments.length, 7);
for (const payment of state.payments) {
  assert.deepEqual(payment, { access: 'full', form: { offer: TEST_OFFER, sendAll: 'true' } });
}
const limited = state.asked.filter((line) => line.startsWith('limited '));
assert.ok(limited.length > 10);
assert.deepEqual(
  [...new Set(limited.map((line) => line.replace(/(\/payments\/(?:incoming|outgoing)).*/, '$1')))].sort(),
  ['limited GET /getbalance', 'limited GET /getinfo', 'limited GET /payments/incoming', 'limited GET /payments/outgoing'],
);
// Another offer in the file changes the destination; nothing else can.
putOffer(OTHER_OFFER);
await waitForStatus('the other offer', (current) => current.offer.hint === OTHER_OFFER.slice(0, 10) + '...' + OTHER_OFFER.slice(-6));
step('7 transfers in all, each to the offer of the file with sendAll; the page only ever read phoenixd');

// 9. The logs hold neither the offers, the passwords nor a comment.
const logs = sweepLogs() + docker('logs', dashboard);
assert.ok(logs.includes(HINT));
for (const secret of [TEST_OFFER, OTHER_OFFER, TEST_OFFER.slice(20, 60), 'Thanks for the tutorials', 'alert(1)', token]) {
  assert.ok(!logs.includes(secret), 'the logs contain a value they should not');
}
const leaked = spawnSync(
  'docker',
  [
    'exec', '--interactive', sweep, 'node', '-e',
    'const fs = require("node:fs");' +
      'const passwords = [...fs.readFileSync(process.env.PHOENIXD_CONF_FILE, "utf8").matchAll(/^http-password=(\\S+)$/gm)].map((match) => match[1]);' +
      'const said = fs.readFileSync(0, "utf8");' +
      'console.log(passwords.length + " " + passwords.some((password) => said.includes(password)));',
  ],
  { input: logs, encoding: 'utf8' },
);
assert.equal(leaked.stdout.trim(), '1 false', leaked.stderr);
// Every line of the transfer is one of these, and each transfer has its line.
const said = sweepLogs().split('\n').filter((line) => line.startsWith('{')).map((line) => JSON.parse(line).event);
const known = ['listener-closed', 'listening', 'offer', 'started', 'state', 'status-file', 'threshold', 'transfer-failed', 'transfer-sent', 'transfer-unanswered'];
assert.deepEqual([...new Set(said)].filter((name) => !known.includes(name)), []);
assert.equal(said.filter((name) => name === 'transfer-sent').length, 6);
assert.equal(said.filter((name) => name === 'transfer-failed').length, 1);
step('logs: ' + logs.trim().split('\n').length + ' lines, no offer beyond its two ends, no password, no comment');

// 10. The owner takes an offer of the node itself for the one of a wallet.
// What is sent to such an offer comes back less the fee, over the threshold
// again: without a guard it would leave again at once, until the fees have
// eaten the balance. The offer phoenixd gives out for the node is never paid.
const sentence =
  /The transfer is off The offer file holds an offer of the node itself, not the offer of your wallet\. Nothing is sent\./;
putOffer(NODE_OFFER);
await waitForStatus('the offer of the node to be refused', (current) => current.state === 'own-offer', 30_000);
receive(5000);
await sleep(15_000);
state = node();
assert.equal(state.payments.length, 7, 'a transfer was sent to the offer of the node');
assert.equal(state.balanceSat, 5000);
assert.match(textOf(ask('/').text), sentence);
// Another offer of the node, which nothing tells from the one of a wallet
// before it is paid: one transfer leaves and comes back, and it is the last.
putOffer(NODE_SECOND_OFFER);
await waitFor('the transfer that comes back', async () => ({ done: node().payments.length === 8, reason: 'not sent' }), 30_000);
report = await waitForStatus('the offer to be refused in its turn', (current) => current.state === 'own-offer', 30_000);
const cameBack = report.lastTransfer.amountSat;
assert.equal(node().balanceSat, cameBack);
assert.ok(cameBack > 4900 && cameBack < 5000);
for (let round = 0; round < 4; round += 1) {
  receive(500);
  await sleep(5000);
}
state = node();
assert.equal(state.payments.length, 8, 'the balance left again after it came back');
assert.equal(state.balanceSat, cameBack + 2000);
assert.match(textOf(ask('/').text), sentence);
// Nor after a restart of the transfer, once its start-up wait is over.
docker('restart', sweep);
await sleep(60_000);
assert.equal(node().payments.length, 8, 'a transfer was sent after the restart');
assert.equal(status().state, 'own-offer');
assert.equal(events('transfer-came-back').length, 2);
const ownLogs = sweepLogs() + docker('logs', dashboard);
for (const text of [NODE_OFFER, NODE_SECOND_OFFER, NODE_OFFER.slice(20, 60), NODE_SECOND_OFFER.slice(20, 60)]) {
  assert.ok(!ownLogs.includes(text), 'the logs contain an offer of the node');
}
// With the offer of the wallet back in the file, everything leaves.
putOffer(TEST_OFFER);
await waitFor('the balance to leave', async () => ({ done: node().balanceSat === 0, reason: 'not sent' }), 30_000);
state = node();
assert.equal(state.payments.length, 9);
assert.deepEqual(state.payments.map((payment) => payment.form.offer).slice(7), [NODE_SECOND_OFFER, TEST_OFFER]);
step(
  'an offer of the node itself in the file: its own offer is never paid; another one costs one fee (' +
    (5000 - cameBack) + ' sats), then nothing is sent for 80 s and a restart; the offer of the wallet takes the balance',
);

console.log('All transfer checks passed.');
