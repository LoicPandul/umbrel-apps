// The page of the app: what it shows, that nothing a donor writes can act in
// it, that it cannot spend, and that the one thing it writes, the threshold
// of the transfer, is taken from its own form alone.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';

import { FULL_PASSWORD, LIMITED_PASSWORD, TEST_OFFER, startFakePhoenixd } from './helpers/fake-phoenixd.mjs';
import { loadTemplate } from './helpers/load-template.mjs';

const { module: dashboard, source } = await loadTemplate('dashboard.mjs');
const { module: sweep } = await loadTemplate('sweep.mjs');
const { createHttpServer, escapeHtml, loadConfig, parseThreshold, plainText, readSweepStatus } = dashboard;

const TOKEN = 'c'.repeat(64);
const HOST = 'device.example:4753';
const NOW = Date.UTC(2026, 10, 30, 12);
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

const stops = [];
after(async () => {
  for (const stop of stops) await stop();
});

// The page, served on this machine, in front of a phoenixd made for the tests.
async function setup({ files = {}, phoenixd = {}, env = {}, options = {} } = {}) {
  const time = { now: NOW };
  const fake = await startFakePhoenixd({ clock: () => time.now, feeCreditSat: 1200, balanceSat: 12_345, ...phoenixd });
  const world = { time, fake, logs: [], writes: [], files: { ...files } };
  world.config = loadConfig({
    LNURL_IDENTIFIER: 'sats@pandul.fr',
    PHOENIXD_URL: fake.url,
    PHOENIXD_PASSWORD: LIMITED_PASSWORD,
    SWEEP_SETTINGS_FILE: 'settings',
    SWEEP_STATUS_FILE: 'status',
    ...env,
  });
  world.phoenixd = new dashboard.PhoenixdReader({ baseUrl: world.config.phoenixdUrl, password: world.config.phoenixdPassword, timeoutMs: 2000 });
  const server = createHttpServer({
    config: world.config,
    phoenixd: world.phoenixd,
    // A busy machine is not a slow node: the tests of the wait set their own.
    slowAfterMs: 60_000,
    log: (entry) => world.logs.push(entry),
    clock: () => time.now,
    readFileText: async (path) => world.files[path] ?? null,
    writeSettings: async (path, text) => {
      world.writes.push({ path, text });
      world.files[path] = text;
    },
    token: TOKEN,
    ...options,
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  world.port = server.address().port;
  stops.push(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    await fake.stop();
  });

  // A request with exactly these headers: no browser rule applies here.
  world.request = (method, path, { headers = {}, body } = {}) =>
    new Promise((resolve, reject) => {
      const outgoing = httpRequest(
        { host: '127.0.0.1', port: world.port, method, path, headers: { host: HOST, ...headers } },
        (response) => {
          const chunks = [];
          response.on('data', (chunk) => chunks.push(chunk));
          response.on('end', () =>
            resolve({ status: response.statusCode, headers: response.headers, text: Buffer.concat(chunks).toString('utf8') }),
          );
        },
      );
      outgoing.on('error', reject);
      outgoing.end(body);
    });
  world.get = (path = '/') => world.request('GET', path);
  // The form as the browser of the owner posts it, unless told otherwise.
  world.post = (fields, { headers = {}, path = '/threshold' } = {}) => {
    const sent = {
      'content-type': 'application/x-www-form-urlencoded',
      origin: 'http://' + HOST,
      'x-forwarded-host': HOST,
      'sec-fetch-site': 'same-origin',
      ...headers,
    };
    for (const name of Object.keys(sent)) if (sent[name] === undefined) delete sent[name];
    const body = typeof fields === 'string' ? fields : new URLSearchParams(fields).toString();
    return world.request('POST', path, { headers: sent, body });
  };
  return world;
}

// A node that answers, but for one of its parts.
async function readerWithout(part) {
  const fake = await startFakePhoenixd({ clock: () => NOW, balanceSat: 651 });
  stops.push(() => fake.stop());
  const reader = new dashboard.PhoenixdReader({ baseUrl: fake.url, password: LIMITED_PASSWORD, timeoutMs: 2000 });
  reader[part] = async () => {
    throw new dashboard.PhoenixdError('phoenixd answered HTTP 500');
  };
  return reader;
}

const FONT_PATH = '/familjen-grotesk-414d5dfe.woff2';

const sweepStatus = (now, fields = {}) =>
  JSON.stringify({
    version: 1,
    updatedAt: now - 20_000,
    state: 'below-threshold',
    detail: null,
    thresholdSat: 1000,
    offer: { present: true, valid: true, hint: TEST_OFFER.slice(0, 10) + '...' + TEST_OFFER.slice(-6) },
    failures: 0,
    nextAttemptAt: 0,
    unansweredSince: null,
    lastTransfer: null,
    lastFailure: null,
    ...fields,
  });

// The tags of a page, in order: what a browser would build, not what it would print.
const tagsOf = (html) => [...html.matchAll(/<\/?([a-zA-Z][a-zA-Z0-9]*)\b[^>]*>/g)].map((match) => match[0]);
const tagNamesOf = (html) => [...html.matchAll(/<([a-zA-Z][a-zA-Z0-9]*)\b/g)].map((match) => match[1].toLowerCase());
// The text of a page: inline tags leave no gap, the others end a run of text.
const textOf = (html) =>
  html
    .replace(/<\/?(time|code|span|b|q|i)\b[^>]*>/g, '')
    .replace(/<[^>]*>/g, ' ')
    .replace(/\s+/g, ' ');

// A payment that left the node, as phoenixd lists it: 'sent' counts the fee.
const sendOut = (world, amountSat, feeSat, at, fields = {}) =>
  world.fake.state.outgoing.push({
    subType: 'lightning',
    paymentId: 'payment-' + at,
    paymentHash: 'a'.repeat(64),
    isPaid: true,
    sent: amountSat + feeSat,
    fees: feeSat * 1000,
    completedAt: at + 3000,
    createdAt: at,
    ...fields,
  });

// The page as a browser that was here before asks for it.
const getSeen = (world, since, loadedAt) =>
  world.request('GET', '/', { headers: { cookie: 'lightning_address_seen=' + since + '.' + loadedAt } });

// --- what the page shows ----------------------------------------------------

test('the page shows the balance, the fee credit, the channel and the transfer', async () => {
  const world = await setup({
    files: {
      status: sweepStatus(NOW, { lastTransfer: { at: NOW - 3 * HOUR, amountSat: 20_873, feeSat: 87 } }),
    },
  });
  world.fake.receive(2100, { externalId: 'Thanks for the tutorials!', at: Date.UTC(2026, 10, 28, 9, 5) });
  sendOut(world, 20_873, 87, NOW - 3 * HOUR);
  world.fake.state.balanceSat = 12_345;
  const page = await world.get('/');
  assert.equal(page.status, 200);
  assert.equal(page.headers['content-type'], 'text/html; charset=utf-8');
  const text = textOf(page.text);

  assert.match(text, /sats@pandul\.fr/);
  assert.match(text, /12,345 sat in the node/);
  assert.match(text, /Fee credit 1,200 sat Set aside by ACINQ, which opens the channels, to pay for the next one\. It cannot be withdrawn\./);
  assert.match(text, /1,950,000 sat can still come in/);
  assert.match(text, /The channel is open: donations can come in\. 12,345 sat in the node less than 1% full /);
  assert.match(text, /The balance is sent once it reaches 1,000 sat\./);
  assert.match(text, /Sends to lno1qgsqvg\.\.\.7xyfzr The offer of your wallet, a payment address it can reuse\. Only its two ends are shown\. /);
  assert.match(text, /20,873 sat sent in 30 days/);
  assert.match(text, /20,873 sat sent to your wallet, fee 87 sat 2 h ago/);
  assert.match(text, /2,100 sat Thanks for the tutorials! 2 days ago/);
  // How long ago to read, the date in UTC for whoever points at it.
  assert.match(page.text, /<time datetime="2026-11-28T09:05:00\.000Z" title="28 Nov 2026,? (at )?09:05 UTC">2 days ago<\/time>/);
  assert.match(text, /phoenixd 0\.9\.3-test on mainnet/);
  // The threshold in use, in the form that changes it.
  assert.match(page.text, /<input id="threshold" name="thresholdSat"[^>]* value="1000"/);
  assert.match(text, /Between 500 and 5,000,000 sat\. Each transfer costs 4 sat plus 0\.4%\./);
  // Where the seed is read, never the seed.
  assert.match(text, /The seed is the 12 words that bring back the node and its sats\. This page never shows them\./);
  assert.match(text, /cat \/phoenix\/\.phoenix\/seed\.dat/);
});

test('the page shows the last 20 donations, the newest first, and folds the older ones', async () => {
  const world = await setup();
  for (let index = 1; index <= 25; index += 1) {
    world.fake.receive(index, { externalId: 'donation number ' + index, at: NOW - (26 - index) * MINUTE });
  }
  const page = await world.get('/');
  const comments = [...page.text.matchAll(/donation number (\d+)/g)].map((match) => Number(match[1]));
  assert.deepEqual(comments, Array.from({ length: 25 }, (unused, index) => 25 - index));
  const [shown, older] = page.text.split('<details class="older">');
  assert.equal(shown.match(/donation number/g).length, 20);
  assert.equal(older.match(/donation number/g).length, 5);
  assert.match(textOf(older), /^ Show Hide 5 older donations /);
  for (const list of ['incoming', 'outgoing']) {
    assert.equal(world.fake.state.requests.find((request) => request.path === '/payments/' + list).query, 'limit=100');
  }
});

test('the page says what is missing instead of showing nothing', async () => {
  const empty = await setup({ phoenixd: { channels: [], balanceSat: 0, feeCreditSat: 800 } });
  const text = textOf((await empty.get('/')).text);
  assert.match(text, /800 sat held as fee credit until the first channel opens/);
  assert.match(text, /No channel yet A channel is what donations come in through\. The first ones pay for opening it\./);
  assert.match(text, /No donations yet The first one shows up here, with its message\./);
  assert.match(text, /The transfer service has not reported yet\./);
  assert.doesNotMatch(text, /Last transfers/);
  // The transfer works and nothing left yet.
  empty.files.status = sweepStatus(NOW);
  assert.match(textOf((await empty.get('/')).text), /Nothing sent yet The balance is sent once it reaches 1,000 sat\./);

  // phoenixd is down: the page still answers, and the form is still there.
  const down = await setup({ env: { PHOENIXD_URL: 'http://127.0.0.1:9' } });
  const page = await down.get('/');
  assert.equal(page.status, 200);
  assert.match(textOf(page.text), /The node is not answering It may still be starting\. Refresh this page in a minute\. Refresh/);
  assert.doesNotMatch(textOf(page.text), /No donations yet/);
  assert.match(page.text, /<form method="post" action="\/threshold"/);

  const testnet = await setup({ phoenixd: { chain: 'testnet3' } });
  assert.match(textOf((await testnet.get('/')).text), /The node runs on testnet3, not on mainnet\./);

  // The node answers, and one of its lists does not come.
  const partial = await setup({ options: { phoenixd: await readerWithout('donations') } });
  assert.match(textOf((await partial.get('/')).text), /Donations did not load The node answers, but did not send its payments\./);
});

test('each state of the transfer has its sentence', async () => {
  const sentences = {
    'no-offer': /The transfer is off There is no offer file yet\. Nothing is sent until the offer of your wallet is in place\./,
    'invalid-offer': /The transfer is off The offer file does not hold a BOLT12 offer\. Nothing is sent\./,
    'own-offer': /The transfer is off The offer file holds an offer of the node itself, not the offer of your wallet\. Nothing is sent\./,
    'no-password': /The transfer is stopped The transfer service cannot reach the node\. Nothing is sent\./,
    'wrong-chain': /The transfer is stopped The transfer service cannot reach the node\. Nothing is sent\./,
    'phoenixd-unreachable': /The transfer is stopped The transfer service cannot reach the node\. Nothing is sent\./,
    'no-channel': /The transfer is waiting No channel can send yet\./,
    starting: /A transfer is on its way The whole balance goes to your wallet\./,
    sending: /A transfer is on its way The whole balance goes to your wallet\./,
    'payment-pending': /A transfer is on its way The whole balance goes to your wallet\./,
    'retry-later': /The last transfer failed Next try in 5 min\. The balance stays in the node\./,
    failed: /The last transfer failed Next try in 5 min\. The balance stays in the node\./,
    'below-threshold': /Nothing sent yet The balance is sent once it reaches 1,000 sat\./,
    sent: /Nothing sent yet The balance is sent once it reaches 1,000 sat\./,
    'something-new': /The transfer is not reporting The transfer service reports a state this page does not know\./,
  };
  // The word at the top of the page, which leads to the view that explains it.
  const words = {
    'no-offer': 'Transfer off', 'invalid-offer': 'Transfer off', 'own-offer': 'Transfer off',
    'no-password': 'Transfer stopped', 'wrong-chain': 'Transfer stopped', 'phoenixd-unreachable': 'Transfer stopped',
    'retry-later': 'Transfer failed', failed: 'Transfer failed', 'something-new': 'Transfer stopped',
  };
  const world = await setup();
  for (const [state, sentence] of Object.entries(sentences)) {
    world.files.status = sweepStatus(NOW, {
      state,
      nextAttemptAt: NOW + 5 * MINUTE,
      lastFailure: { at: NOW - MINUTE, reason: 'recipient is offline' },
    });
    const page = (await world.get('/')).text;
    const text = textOf(page);
    assert.match(text, sentence, state);
    assert.match(text, /Last failure 1 min ago recipient is offline\. /, state);
    const [, problem, href, word] = /<a class="state( problem)?" href="(#[a-z]+)">.*?([A-Z][a-z ]+)<\/a>/.exec(page);
    assert.deepEqual([word, href, Boolean(problem)], words[state] ? [words[state], '#transfer', true] : ['Ready', '#node', false], state);
  }
  // A report that stopped coming is said to be old.
  world.files.status = sweepStatus(NOW - 10 * MINUTE);
  assert.match(textOf((await world.get('/')).text), /The last report of the transfer service came 10 min ago\./);
});

test('an offer of the node itself in the file is said, with where to put the right one', async () => {
  const world = await setup();
  world.files.status = sweepStatus(NOW, { state: 'own-offer' });
  const page = (await world.get('/')).text;
  const text = textOf(page);
  assert.match(page, /<p class="note">The offer file holds an offer of the node itself, not the offer of your wallet\. Nothing is sent\.<\/p>/);
  // Where the offer of the wallet goes, as when the file is missing.
  assert.match(text, /write the BOLT12 offer of your wallet to the file below\. An offer is a payment address your wallet can reuse, and starts with lno1\./);
  // The two ends of the offer of the file are there to tell it from the one
  // of the wallet, and not as a destination.
  assert.match(text, /Offer in the file lno1qgsqvg\.\.\.7xyfzr Only its two ends are shown\. /);
  assert.doesNotMatch(text, /Sends to/);

  // While it sends, the same two ends name the destination.
  world.files.status = sweepStatus(NOW);
  assert.match(textOf((await world.get('/')).text), /Sends to lno1qgsqvg\.\.\.7xyfzr /);
});

test('the strip draws how far the balance is from the threshold, while the transfer is on', async () => {
  const world = await setup({ files: { status: sweepStatus(NOW) } });
  // How much of the strip is filled and left, in hundredths, what the empty
  // block says, and the line under the strip.
  const stripOf = async () => {
    const page = (await world.get('/')).text;
    const strip = /<div class="strip n[1-6]" aria-hidden="true">((?:<span class="(?:part|rest) [^"]*">(?:<b>[^<]*<\/b>)?<\/span>)*)<\/div><p class="level">.*?<\/p>/.exec(page.split('<section id="transfer"')[0]);
    if (strip === null) {
      assert.doesNotMatch(page.split('<section id="transfer"')[0], /class="strip |class="next"/);
      return null;
    }
    const width = (kind) => [...strip[1].matchAll(new RegExp('"' + kind + '[a-z0-9 ]* w([0-9]+)', 'g'))].reduce((sum, match) => sum + Number(match[1]), 0);
    // Every block says its number, and what is left comes last.
    assert.match(strip[1], /^(<span class="part [^>]*><b>[^<]+<\/b><\/span>)*(<span class="rest [^>]*><b>[^<]+<\/b><\/span>)?$/);
    return {
      filled: width('part'),
      left: width('rest'),
      toGo: /<span class="rest [^>]*><b>([^<]*)</.exec(strip[1])?.[1] ?? null,
      next: /<span class="next">([^<]*)<\/span>/.exec(strip[0])[1],
    };
  };
  const next = 'next transfer at 1,000 sat';
  for (const [balanceSat, filled, left, toGo, caption] of [
    [0, 0, 100, '1,000 to go', next],
    [5, 1, 100, '995 to go', next],
    [640, 64, 36, '360 to go', next],
    // Never full before the threshold is reached.
    [999, 100, 1, '1 to go', next],
    [1000, 100, 0, null, 'threshold of 1,000 sat reached'],
    [12_345, 100, 0, null, 'threshold of 1,000 sat reached'],
  ]) {
    world.fake.state.balanceSat = balanceSat;
    assert.deepEqual(await stripOf(), { filled, left, toGo, next: caption }, balanceSat + ' sat');
  }

  // Against the threshold the transfer uses, not the one just saved.
  world.fake.state.balanceSat = 1250;
  world.files.settings = '{"thresholdSat":5000}\n';
  world.files.status = sweepStatus(NOW, { thresholdSat: 2500 });
  assert.deepEqual(await stripOf(), { filled: 50, left: 50, toGo: '1,250 to go', next: 'next transfer at 2,500 sat' });
  // A report that names none: the one of the page.
  world.files.status = sweepStatus(NOW, { thresholdSat: null });
  assert.deepEqual(await stripOf(), { filled: 25, left: 75, toGo: '3,750 to go', next: 'next transfer at 5,000 sat' });
  world.files.settings = undefined;

  // Drawn while the balance is on its way to the wallet, a failed try included.
  for (const [state, caption] of [
    ['below-threshold', 'threshold of 1,000 sat reached'],
    ['sent', 'threshold of 1,000 sat reached'],
    ['no-channel', 'waiting for a channel'],
    ['starting', 'on its way to your wallet'],
    ['sending', 'on its way to your wallet'],
    ['payment-pending', 'on its way to your wallet'],
    ['retry-later', 'next try in 5 min'],
    ['failed', 'next try in 5 min'],
  ]) {
    world.files.status = sweepStatus(NOW, { state, nextAttemptAt: NOW + 5 * MINUTE });
    assert.deepEqual(await stripOf(), { filled: 100, left: 0, toGo: null, next: caption }, state);
  }
  // Not drawn when the balance is not on its way anywhere, or not known.
  for (const state of ['no-offer', 'invalid-offer', 'own-offer', 'no-password', 'wrong-chain', 'phoenixd-unreachable', 'something-new']) {
    world.files.status = sweepStatus(NOW, { state });
    assert.equal(await stripOf(), null, state);
  }
  world.files.status = sweepStatus(NOW - 10 * MINUTE);
  assert.equal(await stripOf(), null, 'a report that stopped coming');
  world.files.status = undefined;
  assert.equal(await stripOf(), null, 'no report');

  const down = await setup({ env: { PHOENIXD_URL: 'http://127.0.0.1:9' }, files: { status: sweepStatus(NOW) } });
  assert.doesNotMatch((await down.get('/')).text, /class="strip |class="level"/);
});

test('before the first channel, what came in is shown as fee credit and not as a balance of zero', async () => {
  const world = await setup({ phoenixd: { channels: [], balanceSat: 0, feeCreditSat: 651 }, files: { status: sweepStatus(NOW) } });
  world.fake.receive(420, { at: NOW - 3 * HOUR });
  world.fake.receive(231, { at: NOW - HOUR });
  world.fake.state.balanceSat = 0;
  const donations = (await world.get('/')).text.split('<section id="transfer"')[0];
  assert.match(textOf(donations), /651 sat held as fee credit until the first channel opens/);
  assert.doesNotMatch(textOf(donations), /0 sat in the node|next transfer/);
  assert.match(donations, /<div class="strip held n2" aria-hidden="true"><span class="part p0 w35 c3"><b>231<\/b><\/span><span class="part p1 w65 c3"><b>420<\/b><\/span><\/div>/);
  // Once there is a channel, or a balance, the credit is back among the facts of the node.
  world.fake.state.channels = [{ state: 'Normal', inboundLiquiditySat: 5000 }];
  assert.match(textOf((await world.get('/')).text), /0 sat in the node/);
});

test('the balance is written whole, whatever its size', async () => {
  const world = await setup();
  for (const [balanceSat, amount] of [
    [0, '0 sat'],
    [100_000_000, '100,000,000 sat'],
    [2_100_000_000_000_000, '2,100,000,000,000,000 sat'],
  ]) {
    world.fake.state.balanceSat = balanceSat;
    const page = (await world.get('/')).text;
    assert.ok(page.includes('<span class="amount">' + amount + '</span> <span class="unit">in the node</span>'), amount);
  }
});

test('the strip is made of the donations still in the node, in the order of the list', async () => {
  const donations = [{ amountSat: 210 }, { amountSat: 21 }, { amountSat: 420 }, { amountSat: 1000 }];
  const sats = (parts) => parts.map((part) => [part.sat, part.index]);
  assert.deepEqual(sats(dashboard.partsOf(651, donations)), [[210, 0], [21, 1], [420, 2]]);
  // A donation partly gone, and an amount no known donation explains.
  assert.deepEqual(sats(dashboard.partsOf(300, donations)), [[210, 0], [21, 1], [69, 2]]);
  assert.deepEqual(sats(dashboard.partsOf(5000, donations)), [[210, 0], [21, 1], [420, 2], [1000, 3], [3349, null]]);
  assert.deepEqual(dashboard.partsOf(0, donations), []);
  // Five fit; of more, the older ones are one part, which counts them when it
  // is made of nothing else.
  const several = (count) => Array.from({ length: count }, () => ({ amountSat: 5 }));
  assert.deepEqual(sats(dashboard.partsOf(25, several(9))), [[5, 0], [5, 1], [5, 2], [5, 3], [5, 4]]);
  const many = dashboard.partsOf(500, several(100));
  assert.deepEqual(sats(many), [[5, 0], [5, 1], [5, 2], [5, 3], [480, null]]);
  assert.equal(many[4].older, 96);
  assert.equal(dashboard.partsOf(501, several(100))[4].older, undefined);

  // On the page: the newest first, as in the list, each with its number.
  const world = await setup({ files: { status: sweepStatus(NOW) } });
  for (let index = 1; index <= 8; index += 1) world.fake.receive(index * 10, { at: NOW - (9 - index) * HOUR });
  world.fake.state.balanceSat = 360;
  const page = (await world.get('/')).text;
  const labels = /<div class="strip n6"[^>]*>(.*?)<\/div>/.exec(page)[1].match(/(?<=<b>)[^<]*/g);
  assert.deepEqual(labels, ['80', '70', '60', '50', '4 older', '640 to go']);
});

test('the channel says in words how full it is, however small its share', async () => {
  const world = await setup();
  for (const [balanceSat, inboundLiquiditySat, words, blocks] of [
    [0, 1_861_204, '0 sat in the node empty', ['rest w100']],
    [651, 1_861_204, '651 sat in the node less than 1% full', ['part w1', 'rest w100']],
    [500_000, 1_500_000, '500,000 sat in the node 25% full', ['part w25', 'rest w75']],
    // Never full while something can still come in.
    [999_999, 1, '999,999 sat in the node 99% full', ['part w100', 'rest w1']],
    [1000, 0, '1,000 sat in the node 100% full', ['part w100']],
  ]) {
    world.fake.state.balanceSat = balanceSat;
    world.fake.state.channels = [{ state: 'Normal', inboundLiquiditySat }];
    const node = (await world.get('/')).text.split('<section id="node"')[1];
    assert.match(textOf(node), new RegExp(' ' + words + ' '));
    assert.deepEqual(/<div class="strip room"[^>]*>(.*?)<\/div>/.exec(node)[1].match(/(?<=class=")[^"]*/g), blocks);
  }
  // One open channel is said once; anything else is listed.
  assert.doesNotMatch(textOf((await world.get('/')).text), /Channels? (Open|Offline)/);
  world.fake.state.channels = [{ state: 'Normal', inboundLiquiditySat: 5 }, { state: 'Offline', inboundLiquiditySat: 0 }];
  assert.match(textOf((await world.get('/')).text), /Channels Open, Offline/);
});

test('what left for the wallet stands in the list, right before the donations it carried', async () => {
  const world = await setup({ files: { status: sweepStatus(NOW) } });
  world.fake.receive(700, { externalId: 'first', at: NOW - 5 * HOUR });
  world.fake.receive(400, { externalId: 'second', at: NOW - 4 * HOUR });
  // What sendAll does of 1,100 sat: 1,091.633 sat for the wallet, which
  // phoenixd says is 1,091, and a fee of 8.367.
  world.fake.state.outgoing.unshift({
    type: 'outgoing_payment', subType: 'lightning', paymentId: 'fractions', isPaid: true,
    sent: 1100, fees: 8367, completedAt: NOW - 4 * HOUR + MINUTE, createdAt: NOW - 4 * HOUR + MINUTE,
  });
  world.fake.receive(300, { externalId: 'third', at: NOW - 2 * HOUR });
  // Neither a payment that failed nor one that is not Lightning is a transfer.
  sendOut(world, 5000, 24, NOW - 3 * HOUR, { isPaid: false });
  sendOut(world, 5000, 24, NOW - 3 * HOUR, { subType: 'splice_out' });
  const page = (await world.get('/')).text;
  const feed = /<ol class="feed">(.*?)<\/ol>/.exec(page)[1];
  assert.match(
    textOf(feed),
    /^ 300 sat third 2 h ago 1,091 sat sent to your wallet, fee 9 sat 3 h ago 400 sat second 4 h ago 700 sat first 5 h ago $/,
  );
  assert.match(textOf(page), /Automatic transfer 1,091 sat sent in 30 days/);
  assert.match(textOf(page), /Last transfers 1,091 sat sent to your wallet, fee 9 sat 3 h ago/);

  // Paid by hand, to an invoice: not what the transfer does, and not counted as sent.
  sendOut(world, 50, 4, NOW - HOUR, { invoice: 'lnbc1' });
  const after = textOf((await world.get('/')).text);
  assert.match(after, /50 sat paid to an invoice, fee 4 sat/);
  assert.match(after, /Automatic transfer 1,091 sat sent in 30 days/);

  // Without the list, the one transfer the report names.
  const reported = await setup({
    files: { status: sweepStatus(NOW, { lastTransfer: { at: NOW - 3 * HOUR, amountSat: 20_873, feeSat: 87 } }) },
    options: { phoenixd: await readerWithout('transfers') },
  });
  const told = textOf((await reported.get('/')).text);
  assert.match(told, /20,873 sat sent 3 h ago/);
  // Its fee is counted otherwise in the report: left out rather than told twice.
  assert.match(told, /Last transfers 20,873 sat sent to your wallet 3 h ago/);
});

test('only a Lightning payment that succeeded counts as sent, whatever phoenixd lists', async () => {
  const paid = { subType: 'lightning', isPaid: true, sent: 1100, fees: 8400, createdAt: NOW - HOUR, completedAt: NOW - HOUR + 5 };
  const list = [
    { ...paid, sent: 10, fees: 4000, createdAt: NOW - DAY, completedAt: null, invoice: 'lnbc1' },
    paid,
    { ...paid, isPaid: false },
    { ...paid, subType: 'splice_out' },
    { ...paid, sent: '1100' },
    { ...paid, fees: undefined },
    { ...paid, createdAt: '<b>' },
    null,
  ];
  const reader = new dashboard.PhoenixdReader({
    baseUrl: 'http://phoenixd.example',
    password: LIMITED_PASSWORD,
    fetchImpl: async () => new Response(JSON.stringify(list)),
  });
  // The newest first. The wallet got 1,091.6 sat: 1,091 whole ones, as phoenixd
  // counts them, and the rest of what left is the cost.
  assert.deepEqual(await reader.transfers(), [
    { at: NOW - HOUR + 5, startedAt: NOW - HOUR, amountSat: 1091, feeSat: 9, toOffer: true },
    { at: NOW - DAY, startedAt: NOW - DAY, amountSat: 6, feeSat: 4, toOffer: false },
  ]);
});

test('what came in since the last visit is said first, and marked in the list', async () => {
  const world = await setup();
  world.fake.receive(1000, { externalId: 'long ago', at: NOW - 40 * DAY });
  world.fake.receive(500, { externalId: 'seen', at: NOW - 3 * DAY });
  world.fake.receive(210, { externalId: 'not seen', at: NOW - 5 * HOUR });
  world.fake.receive(21, { externalId: 'not seen either', at: NOW - 10 * MINUTE });
  const newOnes = (page) => [...page.matchAll(/<li class="gift g[0-9]+ new( fresh)?">.*?<q>([^<]*)<\/q>/g)].map((match) => match[2] + (match[1] ?? ''));

  // Never here before: the last days, and nothing is called new.
  const first = await world.get('/');
  assert.match(textOf(first.text), /3 donations, 731 sat in the last 30 days/);
  assert.deepEqual(newOnes(first.text), []);
  assert.equal(
    first.headers['set-cookie'][0],
    'lightning_address_seen=0.' + NOW + '; Path=/; Max-Age=34560000; HttpOnly; SameSite=Lax',
  );

  // Back two days later.
  const back = await getSeen(world, NOW - 9 * DAY, NOW - 2 * DAY);
  assert.match(textOf(back.text), /2 new donations, 231 sat since your last visit, 2 days ago/);
  assert.deepEqual(newOnes(back.text), ['not seen either fresh', 'not seen fresh']);
  assert.match(back.headers['set-cookie'][0], new RegExp('^lightning_address_seen=' + (NOW - 2 * DAY) + '\\.' + NOW + ';'));

  // The same visit, a moment later: still new, no longer moving in.
  const again = await getSeen(world, NOW - 2 * DAY, NOW - MINUTE);
  assert.match(textOf(again.text), /2 new donations, 231 sat since your last visit, 2 days ago/);
  assert.deepEqual(newOnes(again.text), ['not seen either', 'not seen']);
  assert.doesNotMatch(again.text, /class="was"/);

  // One of the two came in since the last load: the numbers roll from what
  // they were, which is not read aloud.
  const between = await getSeen(world, NOW - 2 * DAY, NOW - 20 * MINUTE);
  const rolls = [...between.text.matchAll(/<span class="roll"><span class="is">([^<]*)<\/span><span class="was" aria-hidden="true">([^<]*)<\/span><\/span>/g)];
  assert.deepEqual(rolls.map((roll) => [roll[1], roll[2]]), [['2', '1'], ['31', '10'], ['76', '55']]);
  assert.match(textOf(between.text.replaceAll(/<span class="was"[^>]*>[^<]*<\/span>/g, '')), /2 new donations, 231 sat since .* 14,076 sat in the node/);
  // Not the balance, once a transfer has left in between.
  sendOut(world, 100, 4, NOW - 5 * MINUTE);
  assert.equal((await getSeen(world, NOW - 2 * DAY, NOW - 20 * MINUTE)).text.match(/class="was"/g).length, 2);

  // One, and none.
  assert.match(textOf((await getSeen(world, NOW - 9 * DAY, NOW - HOUR)).text), /1 new donation, 21 sat since your last visit, 1 h ago/);
  world.time.now = NOW + DAY;
  assert.match(textOf((await getSeen(world, 0, NOW)).text), /No new donations since your last visit, 1 day ago/);
});

test('the cookie of the last visit is two times, and anything else is no visit', async () => {
  const none = { since: 0, loadedAt: 0 };
  const name = 'lightning_address_seen=';
  assert.deepEqual(dashboard.readVisit('a=1; ' + name + (NOW - DAY) + '.' + (NOW - HOUR) + '; b=2', NOW), { since: NOW - HOUR, loadedAt: NOW - HOUR });
  for (const cookie of [
    undefined, '', name, name + 'x', name + NOW, name + '1.2', name + NOW + '.' + NOW + '.' + NOW,
    // Ahead of the clock, or in the wrong order.
    name + '0.' + (NOW + 1), name + (NOW - 1) + '.' + (NOW - 2),
    name + '<script>.' + NOW, 'x' + name + '0.' + NOW, name + '0.' + NOW + 'e9',
  ]) {
    assert.deepEqual(dashboard.readVisit(cookie, NOW), none, String(cookie));
  }

  // Told by the page alone, and only when the donations were read.
  const world = await setup();
  for (const answer of [
    await world.get('/style.css'), await world.get('/nothing-here'), await world.request('HEAD', '/'),
    await world.post({ token: TOKEN, thresholdSat: 'x' }), await world.post({ token: TOKEN, thresholdSat: '2000' }),
  ]) {
    assert.equal(answer.headers['set-cookie'], undefined);
  }
  const down = await setup({ env: { PHOENIXD_URL: 'http://127.0.0.1:9' } });
  assert.equal((await down.get('/')).headers['set-cookie'], undefined);
});

test('a node that stops answering leaves what it said last on the page, with its age', async () => {
  const world = await setup({ files: { status: sweepStatus(NOW) } });
  world.fake.receive(210, { externalId: 'still here', at: NOW - HOUR });
  await world.get('/');
  await world.fake.stop();
  world.time.now = NOW + 10 * MINUTE;
  world.files.status = sweepStatus(world.time.now);
  const page = await world.get('/');
  assert.equal(page.status, 200);
  const text = textOf(page.text);
  assert.match(text, /The node is not answering It last answered 10 min ago\. Refresh/);
  assert.match(text, /12,555 sat in the node/);
  // Nothing on it is given as true now: neither the channel nor what is next.
  assert.match(text, /Channel Unknown/);
  assert.doesNotMatch(text, /Channel Open|next transfer|threshold of/);
  assert.match(text, /still here/);
  assert.match(page.text, /<a class="state problem" href="#node">/);
  assert.match(page.text, /<div class="charge stale">/);
  // Nothing of it was written anywhere, and that visit does not count.
  assert.deepEqual(world.writes, []);
  assert.equal(page.headers['set-cookie'], undefined);
});

test('a node that takes its time gets the shape of the page first, then the page', async () => {
  const world = await setup({ options: { slowAfterMs: 20 } });
  world.fake.receive(210, { externalId: 'worth the wait', at: NOW - HOUR });
  const read = world.phoenixd.donations.bind(world.phoenixd);
  world.phoenixd.donations = async () => {
    await new Promise((resolve) => setTimeout(resolve, 120));
    return read();
  };
  const page = await getSeen(world, 0, NOW - DAY);
  assert.equal(page.status, 200);
  const [shape, body] = page.text.split('<div id="page">');
  assert.match(textOf(shape), /Asking the node for the latest donations\./);
  assert.doesNotMatch(shape, /worth the wait|name="token"/);
  assert.match(textOf(body), /1 new donation, 210 sat since your last visit, 1 day ago/);
  assert.equal(page.text.match(/<html\b/g).length, 1);
  assert.equal(page.text.match(/<body\b/g).length, 1);
  assert.match(page.text, /<\/body><\/html>$/);
  assert.match(page.headers['content-security-policy'], /^default-src 'none'; style-src 'self'/);
  assert.match(page.headers['set-cookie'][0], new RegExp('=' + (NOW - DAY) + '\\.' + NOW + ';'));

  // Slow, then nothing: that visit is not one, and what came in is still new
  // at the next, however late.
  world.phoenixd.donations = async () => {
    await new Promise((resolve) => setTimeout(resolve, 60));
    throw new Error('no answer');
  };
  world.time.now = NOW + DAY;
  world.fake.receive(21, { externalId: 'came in between', at: NOW + HOUR });
  const lost = await getSeen(world, NOW - DAY, NOW);
  const cookie = lost.headers['set-cookie'][0].split(';')[0];
  assert.equal(cookie, 'lightning_address_seen=' + NOW + '.' + (NOW + DAY));
  world.phoenixd.donations = read;
  world.time.now = NOW + 2 * DAY;
  const found = await world.request('GET', '/', { headers: { cookie } });
  assert.match(textOf(found.text), /1 new donation, 21 sat since your last visit, 2 days ago/);
});

test('an answer that breaks half way is cut, never left open', async () => {
  const world = await setup({
    options: {
      slowAfterMs: 5,
      readFileText: async () => {
        await new Promise((resolve) => setTimeout(resolve, 60));
        throw new Error('the disk is gone');
      },
    },
  });
  const startedAt = Date.now();
  const text = await rawExchange(world.port, 'GET / HTTP/1.1\r\nHost: ' + HOST + '\r\n\r\n');
  assert.ok(Date.now() - startedAt < 1400, 'the connection was left open');
  assert.match(text, /Asking the node/);
  assert.doesNotMatch(text, /<\/html>|\r\n0\r\n\r\n$/);
  assert.equal(world.logs[0].error, 'the disk is gone');
});

// --- hostile text -----------------------------------------------------------

const HOSTILE = [
  '<script>alert(1)</script>',
  '"><img src=x onerror=alert(1)>',
  "'><svg/onload=alert(1)>",
  '</td></tr></table><form action="https://evil.example" method="post"><button>Claim</button></form>',
  '<a href="javascript:alert(1)">free sats</a>',
  '<style>body{display:none}</style><link rel=stylesheet href=//evil.example/x.css>',
  '<meta http-equiv="refresh" content="0;url=https://evil.example">',
  '<iframe src="https://evil.example"></iframe>',
  '&lt;b&gt;already escaped&lt;/b&gt; &#x3c;script&#x3e;',
  '<!-- <plaintext> ]]> <base href="https://evil.example/">',
  '<input name="thresholdSat" value="5000000" form="x"><button formaction="/threshold">',
];

test('a comment written to act in the page is shown as the text it is', async () => {
  const hostile = await setup();
  const plain = await setup();
  HOSTILE.forEach((comment, index) => {
    hostile.fake.receive(100 + index, { externalId: comment, at: NOW - index * MINUTE });
    plain.fake.receive(100 + index, { externalId: 'thank you ' + index, at: NOW - index * MINUTE });
  });
  // The note of a BOLT12 payer takes the same way.
  hostile.fake.receive(7, { payerNote: '<script src="https://evil.example/x.js"></script>', at: NOW - 30 * MINUTE });
  plain.fake.receive(7, { payerNote: 'thank you', at: NOW - 30 * MINUTE });

  const page = (await hostile.get('/')).text;
  // The page is built of the same tags, in the same order, as with kind donors.
  assert.deepEqual(tagsOf(page), tagsOf((await plain.get('/')).text));
  // And none of them is one a comment tried to add.
  const allowed = ['html', 'head', 'meta', 'title', 'link', 'body', 'header', 'nav', 'main', 'h1', 'h2', 'h3', 'section', 'p', 'span', 'b', 'i', 'q', 'a', 'svg', 'path', 'ol', 'li', 'dl', 'div', 'dt', 'dd', 'code', 'form', 'input', 'label', 'button', 'time', 'pre', 'details', 'summary'];
  assert.deepEqual([...new Set(tagNamesOf(page))].filter((name) => !allowed.includes(name)), []);
  assert.equal(page.match(/<form\b/g).length, 1);
  assert.equal(page.match(/<input\b/g).length, 2);
  // Every comment is there, to be read.
  for (const comment of HOSTILE) assert.ok(page.includes(escapeHtml(comment)), comment);
  assert.ok(page.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));
  assert.ok(page.includes('&amp;lt;b&amp;gt;already escaped'));
});

test('the page holds no script, no inline style and no handler', async () => {
  const world = await setup({ files: { status: sweepStatus(NOW) } });
  world.fake.receive(500, { externalId: 'hello' });
  const pages = [
    (await world.get('/')).text,
    (await world.get('/?saved=1')).text,
    (await world.get('/nothing-here')).text,
    (await world.post({ token: TOKEN, thresholdSat: 'x' })).text,
  ];
  for (const page of pages) {
    // The only drawings are the ones of the source, word for word.
    const drawn = [...Object.values(dashboard.ICONS), dashboard.SIGN].reduce((text, icon) => text.replaceAll(icon, ''), page);
    assert.doesNotMatch(drawn, /<script|javascript:|<iframe|<object|<embed|<img|<svg|<path/i);
    for (const tag of tagsOf(page)) {
      assert.doesNotMatch(tag, /\son[a-z]+\s*=|\sstyle\s*=|\ssrcdoc\s*=/i, tag);
      const link = /\s(?:href|src|action)="([^"]*)"/.exec(tag);
      if (link && link[1] !== FONT_PATH) assert.match(link[1], /^(\/[a-z.]*|#(donations|transfer|node))$/, tag);
    }
  }
  const style = await world.get('/style.css');
  assert.equal(style.headers['content-type'], 'text/css; charset=utf-8');
  assert.deepEqual(style.text.match(/url\([^)]*\)/g), ['url("' + FONT_PATH + '")']);
  assert.doesNotMatch(style.text, /@import|expression\(|javascript:|https?:/i);
  for (const icon of Object.values(dashboard.ICONS)) {
    assert.match(icon, /^<svg class="icon" viewBox="0 0 24 24" aria-hidden="true"><path d="[MmLlHhVvAaZz0-9 .-]+"\/><\/svg>$/);
  }
  assert.match(
    dashboard.SIGN,
    /^<svg class="sign" viewBox="40 28 176 200" aria-hidden="true">(<path (fill|stroke|stroke-width|stroke-linejoin|fill-rule|d)="[A-Za-z0-9 .-]+"( (fill|stroke|stroke-width|stroke-linejoin|fill-rule|d)="[A-Za-z0-9 .-]+")*\/>){2}<\/svg>$/,
  );
  const served = await world.get('/icon.svg');
  assert.equal(served.headers['content-type'], 'image/svg+xml');
  assert.doesNotMatch(served.text, /<script|href|on[a-z]+=/i);
  // The icon of the manifest, a full square that umbrelOS rounds itself, is
  // the same drawing, and so is the sign beside the address.
  assert.equal(served.text.replace(' rx="60"', ''), readFileSync(new URL('../pandul-lightning-address/icon.svg', import.meta.url), 'utf8'));
  const sign = /<h1 translate="no"><svg class="sign"[^>]* aria-hidden="true">(.*?)<\/svg><span>sats@pandul\.fr<\/span><\/h1>/.exec((await world.get('/')).text)[1];
  assert.ok(served.text.includes(sign.replaceAll('currentColor', '#1e1604')));
});

test('the font is the published one, from the page itself, and the one answer a browser keeps', async () => {
  const world = await setup();
  const response = await fetch('http://127.0.0.1:' + world.port + FONT_PATH);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('content-type'), 'font/woff2');
  assert.equal(response.headers.get('cache-control'), 'private, max-age=31536000, immutable');
  assert.match(response.headers.get('content-security-policy'), /^default-src 'none'/);
  const digest = createHash('sha256').update(Buffer.from(await response.arrayBuffer())).digest('hex');
  assert.equal(digest, '414d5dfe5f3d02a327f99ad9121bd77ae931b5b754565578fb0ce4fede2de268');
  // Its address changes with its bytes, and the source names its licence.
  assert.ok(FONT_PATH.includes(digest.slice(0, 8)));
  assert.match(source, new RegExp('SIL Open Font\\s+// License 1\\.1\\. Copyright 2021 The Familjen Grotesk Project Authors'));
  assert.ok(source.includes('SHA-256 ' + digest));
});

test('the opener policy goes where a browser applies it, and nowhere else', async () => {
  const world = await setup();
  const opener = async (headers) => (await world.request('GET', '/', { headers })).headers['cross-origin-opener-policy'];
  assert.equal(await opener({ 'sec-fetch-mode': 'navigate' }), 'same-origin');
  // On plain http it would only write an error in the console.
  assert.equal(await opener({}), undefined);
});

test('every answer forbids scripts, framing and outside content', async () => {
  const world = await setup();
  const answers = [
    await world.get('/'),
    await world.get('/style.css'),
    await world.get('/icon.svg'),
    await world.get('/nothing-here'),
    await world.post({ token: TOKEN, thresholdSat: '2000' }),
    await world.post({ token: 'wrong', thresholdSat: '2000' }),
    await world.request('PUT', '/'),
  ];
  for (const answer of answers) {
    assert.equal(
      answer.headers['content-security-policy'],
      "default-src 'none'; style-src 'self'; img-src 'self'; font-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
    );
    assert.equal(answer.headers['x-frame-options'], 'DENY');
    assert.equal(answer.headers['x-content-type-options'], 'nosniff');
    assert.equal(answer.headers['cache-control'], 'no-store');
    // With "no-referrer" a browser would post the form with "Origin: null".
    assert.equal(answer.headers['referrer-policy'], 'same-origin');
  }
});

test('text that cannot be seen or that reorders its line is taken out of a comment', () => {
  assert.equal(plainText('safe\u202etxt.exe'), 'safe txt.exe');
  assert.equal(plainText('a\u0000b\u0007c\u001b[31mred'), 'a b c [31mred');
  assert.equal(plainText('line one\r\nline two\u2028three\u2029four'), 'line one line two three four');
  assert.equal(plainText('zero\u200bwidth\ufeff'), 'zero width');
  assert.equal(plainText('   spaced \t out   '), 'spaced out');
  // The joiners that some scripts and emoji need are kept.
  assert.equal(plainText('\u0646\u0645\u06cc\u200c\u062e\u0648\u0627\u0647\u0645'), '\u0646\u0645\u06cc\u200c\u062e\u0648\u0627\u0647\u0645');
  assert.equal(plainText('\u{1f468}\u200d\u{1f469}\u200d\u{1f467}'), '\u{1f468}\u200d\u{1f469}\u200d\u{1f467}');
  // So are the flags of England, Scotland and Wales, spelled with characters
  // that cannot be seen; the same characters outside a flag are not kept.
  const england = '\u{1f3f4}\u{e0067}\u{e0062}\u{e0065}\u{e006e}\u{e0067}\u{e007f}';
  assert.equal(plainText('go ' + england + '!'), 'go ' + england + '!');
  assert.equal(plainText('hi\u{e0068}\u{e0069}\u{e007f}'), 'hi');
  assert.equal(plainText('\u{1f3f4}' + '\u{e0061}'.repeat(40) + '\u{e007f}'), '\u{1f3f4}');
  assert.equal(plainText('\u{1f3f4}\u{e0067}\u{e0062}'), '\u{1f3f4}');
  // Cut to 300 characters, never in the middle of one.
  const long = plainText('\u{1f600}'.repeat(5000));
  assert.equal([...long].length, 301);
  assert.ok(long.endsWith('\u2026'));
  assert.equal(plainText(undefined), '');
  assert.equal(plainText({ toString: () => '<b>' }), '');
  assert.equal(escapeHtml('<a href="x" title=\'y\'>&</a>'), '&lt;a href=&quot;x&quot; title=&#39;y&#39;&gt;&amp;&lt;/a&gt;');
});

test('a line of a comment never starts with a lone sign, and nothing else of it changes', async () => {
  const world = await setup();
  world.fake.receive(1, { externalId: 'Bravo ! Une question : « pourquoi ? » 1 : 2 a!b' });
  const comment = /<q>([^<]*)<\/q>/.exec((await world.get('/')).text)[1];
  assert.equal(comment, 'Bravo\u00a0! Une question\u00a0: «\u00a0pourquoi\u00a0?\u00a0» 1\u00a0: 2 a!b');
});

test('a very long comment is cut, and a page of them stays a page', async () => {
  const world = await setup();
  for (let index = 0; index < 20; index += 1) {
    world.fake.receive(1, { externalId: ('W'.repeat(80) + ' <u>') .repeat(200) });
  }
  const page = (await world.get('/')).text;
  assert.ok(page.length < 60_000, page.length + ' characters');
  assert.doesNotMatch(page, /<u>/);
});

test('nothing phoenixd or the transfer reports can act in the page either', async () => {
  const mark = '<i id=x>"\'&';
  const world = await setup({
    env: { LNURL_IDENTIFIER: mark },
    phoenixd: {
      chain: mark,
      channels: [{ state: mark, inboundLiquiditySat: 5 }],
    },
    files: {
      status: sweepStatus(NOW, {
        state: mark,
        detail: mark,
        offer: { present: true, valid: true, hint: mark },
        lastFailure: { at: NOW, reason: mark },
        lastTransfer: { at: NOW, amountSat: mark, feeSat: mark },
        thresholdSat: mark,
      }),
    },
  });
  world.fake.receive(1, { externalId: mark });
  const page = (await world.get('/')).text;
  assert.doesNotMatch(page, /<i id/);
  assert.ok(page.includes(escapeHtml(mark)));
  assert.match(page, /<title>Lightning Address<\/title>/);
});

test('the report of the transfer never brings the whole offer to the page', async () => {
  const hint = TEST_OFFER.slice(0, 10) + '...' + TEST_OFFER.slice(-6);
  assert.equal(readSweepStatus(sweepStatus(NOW)).offerHint, hint);
  for (const leaked of [TEST_OFFER, TEST_OFFER.slice(0, 40), 'lno1' + 'q'.repeat(12) + '...' + 'q'.repeat(13), hint + ' ' + TEST_OFFER]) {
    const status = readSweepStatus(sweepStatus(NOW, { offer: { present: true, valid: true, hint: leaked } }));
    assert.equal(status.offerHint, null, leaked.slice(0, 30));
  }
  const world = await setup({ files: { status: sweepStatus(NOW, { offer: { present: true, valid: true, hint: TEST_OFFER } }) } });
  assert.ok(!(await world.get('/')).text.includes(TEST_OFFER.slice(0, 30)));
  for (const text of ['', 'null', '[]', '{', '{"updatedAt":"now"}', '{"updatedAt":1}' + ' '.repeat(20_000)]) {
    assert.equal(readSweepStatus(text), null, text.slice(0, 20));
  }
});

// --- the page cannot spend --------------------------------------------------

test('the page only reads phoenixd, with the password that cannot pay', async () => {
  const world = await setup({ files: { status: sweepStatus(NOW) } });
  await world.get('/');
  await world.get('/?saved=1');
  await world.post({ token: TOKEN, thresholdSat: '2000' });
  await world.post({ token: TOKEN, thresholdSat: 'x' });

  const asked = world.fake.state.requests;
  assert.ok(asked.length >= 9);
  assert.deepEqual([...new Set(asked.map((request) => request.method))], ['GET']);
  assert.deepEqual(
    [...new Set(asked.map((request) => request.path))].sort(),
    ['/getbalance', '/getinfo', '/payments/incoming', '/payments/outgoing'],
  );
  assert.deepEqual([...new Set(asked.map((request) => request.access))], ['limited']);

  // The source has no other call: every request is a GET, and no route of
  // phoenixd that spends, or that tells where money goes, is named in it.
  assert.deepEqual([...new Set([...source.matchAll(/method: '([A-Z]+)'/g)].map((match) => match[1]))], ['GET']);
  assert.doesNotMatch(
    source,
    /payinvoice|payoffer|paylnaddress|lnurlpay|lnurlwithdraw|lnurlauth|sendtoaddress|closechannel|bumpfee|createinvoice|createoffer|getoffer|decodeoffer/,
  );
  assert.doesNotMatch(source, /seed\.dat'|phoenix\.conf|http-password/);

  // And phoenixd would refuse: that password opens no payment.
  const refused = await fetch(world.fake.url + '/payoffer', {
    method: 'POST',
    headers: { authorization: world.fake.basic(LIMITED_PASSWORD), 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ offer: TEST_OFFER, sendAll: 'true' }),
  });
  assert.equal(refused.status, 401);
  assert.equal(world.fake.state.balanceSat, 12_345);
});

test('no route of the page sends a payment or changes anything but the threshold', async () => {
  const world = await setup();
  const paths = ['/', '/pay', '/payoffer', '/payinvoice', '/send', '/sweep', '/offer', '/api/pay', '/threshold/../payoffer', '/seed', '/style.css'];
  const fields = { token: TOKEN, thresholdSat: '2000', offer: TEST_OFFER, amountSat: '5000', sendAll: 'true', invoice: 'lnbc1' };
  for (const path of paths) {
    for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
      const answer = await world.request(method, path, {
        headers: { 'content-type': 'application/x-www-form-urlencoded', origin: 'http://' + HOST, 'sec-fetch-site': 'same-origin' },
        body: new URLSearchParams(fields).toString(),
      });
      assert.equal(answer.status, 405, method + ' ' + path);
    }
  }
  for (const path of paths.slice(1, -1)) assert.equal((await world.get(path)).status, 404, path);
  assert.equal((await world.get('/threshold?thresholdSat=2000&token=' + TOKEN)).status, 405);

  assert.deepEqual(world.writes, []);
  assert.deepEqual(world.fake.state.requests.filter((request) => request.method !== 'GET'), []);
  assert.equal(world.fake.state.balanceSat, 12_345);
});

// --- the threshold ----------------------------------------------------------

test('a threshold saved on the page is the one the transfer uses', async () => {
  const world = await setup({ files: { status: sweepStatus(NOW) } });
  const saved = await world.post({ token: TOKEN, thresholdSat: '2500' });
  assert.equal(saved.status, 303);
  assert.equal(saved.headers.location, '/?saved=1#transfer');
  assert.deepEqual(world.writes, [{ path: 'settings', text: '{"thresholdSat":2500}\n' }]);

  const page = await world.get('/?saved=1');
  assert.match(page.text, /<p class="saved" role="status">Threshold saved\.<\/p>/);
  assert.match(textOf(page.text), /The threshold goes to 2,500 sat within a minute\./);
  assert.match(page.text, /<input id="threshold" name="thresholdSat"[^>]* value="2500"/);
  assert.match(page.text, /<title>Threshold saved - Lightning Address<\/title>/);
  assert.doesNotMatch((await world.get('/')).text, /Threshold saved/);

  // The transfer program reads the same file.
  const full = await startFakePhoenixd({ clock: () => world.time.now, balanceSat: 2000 });
  stops.push(() => full.stop());
  const files = { ...world.files, conf: 'http-password=' + FULL_PASSWORD + '\n', offer: TEST_OFFER };
  const sweeper = new sweep.Sweeper({
    config: {
      ...sweep.loadConfig({
        PHOENIXD_URL: full.url,
        PHOENIXD_CONF_FILE: 'conf',
        SWEEP_OFFER_FILE: 'offer',
        SWEEP_SETTINGS_FILE: 'settings',
        SWEEP_STATUS_FILE: 'status',
      }),
    },
    clock: () => world.time.now,
    readFileText: async (path) => files[path] ?? null,
    writeStatus: async (path, text) => {
      files[path] = text;
      world.files[path] = text;
    },
  });
  world.time.now += MINUTE;
  assert.equal(await sweeper.check(), 'below-threshold');
  assert.equal(full.paymentsAsked().length, 0);
  full.state.balanceSat = 2500;
  assert.equal(await sweeper.check(), 'sent');
  assert.equal(full.paymentsAsked().length, 1);

  // Once the transfer reports the new threshold, the page stops saying "within a minute".
  const later = await world.get('/?saved=1');
  assert.doesNotMatch(later.text, /within a minute/);
  assert.match(textOf(later.text), /The balance is sent once it reaches 2,500 sat\./);
});

test('the bounds of the page and of the transfer are the same', () => {
  for (const name of ['THRESHOLD_MIN_SAT', 'THRESHOLD_MAX_SAT', 'THRESHOLD_DEFAULT_SAT']) {
    assert.equal(dashboard[name], sweep[name], name);
  }
  assert.equal(dashboard.THRESHOLD_MIN_SAT, 500);
  assert.equal(dashboard.THRESHOLD_MAX_SAT, 5_000_000);
  // What one writes, the other reads.
  for (const value of [500, 1000, 5_000_000]) {
    assert.equal(sweep.readThreshold(JSON.stringify({ thresholdSat: parseThreshold(String(value)) }) + '\n'), value);
  }
});

const INVALID = [
  '',
  ' ',
  '0',
  '99',
  '499',
  '5000001',
  '9999999999',
  '-1000',
  '+1000',
  '1000.5',
  '1,000',
  '1 000',
  '1e3',
  '0x3e8',
  '١٠٠٠',
  '１０００',
  'abc',
  '1000sat',
  'NaN',
  'Infinity',
  '1000\n2000',
  '{"thresholdSat":1000}',
  '../../offer',
];

test('a threshold that is not a whole number within the bounds is refused', async () => {
  for (const value of INVALID) assert.equal(parseThreshold(value), null, JSON.stringify(value));
  for (const value of [undefined, null, 1000, ['1000'], {}]) assert.equal(parseThreshold(value), null);
  assert.equal(parseThreshold('500'), 500);
  assert.equal(parseThreshold('5000000'), 5_000_000);
  assert.equal(parseThreshold(' 1000 '), 1000);
  assert.equal(parseThreshold('0001000'), 1000);

  const world = await setup({ files: { settings: '{"thresholdSat":3000}\n' } });
  for (const value of INVALID) {
    const answer = await world.post({ token: TOKEN, thresholdSat: value });
    assert.equal(answer.status, 422, JSON.stringify(value));
    assert.match(answer.text, /<p id="threshold-error" class="error" role="alert">Enter a whole number of sats between 500 and 5,000,000\.<\/p>/);
    assert.match(answer.text, /aria-describedby="threshold-help threshold-error" aria-invalid="true" autofocus/);
    assert.match(answer.text, /<title>Threshold not saved - Lightning Address<\/title>/);
  }
  // Sent twice, or not at all.
  assert.equal((await world.post('token=' + TOKEN + '&thresholdSat=2000&thresholdSat=4000')).status, 422);
  assert.equal((await world.post({ token: TOKEN })).status, 422);
  assert.equal((await world.post({ token: TOKEN, threshold: '2000' })).status, 422);

  assert.deepEqual(world.writes, []);
  assert.equal(world.files.settings, '{"thresholdSat":3000}\n');
  // What was typed is shown again, as text.
  const typed = await world.post({ token: TOKEN, thresholdSat: '"><script>alert(1)</script>' });
  assert.match(typed.text, / value="&quot;&gt;&lt;script&gt;al\u2026"/);
  assert.doesNotMatch(typed.text, /<script/);
});

test('a request forged by another site or another app changes nothing', async () => {
  const world = await setup({ files: { settings: '{"thresholdSat":3000}\n' } });
  const good = { token: TOKEN, thresholdSat: '5000000' };
  const forged = [
    // Another site, in the browser of the owner: its origin is its own.
    ['another site', { headers: { origin: 'https://evil.example', 'sec-fetch-site': 'cross-site' } }, 403],
    ['another site, on an old browser', { headers: { origin: 'https://evil.example', 'sec-fetch-site': undefined } }, 403],
    // Another app of the device: same host name, another port.
    ['another app of the device', { headers: { origin: 'http://device.example:8080', 'sec-fetch-site': 'same-site' } }, 403],
    ['another app, on an old browser', { headers: { origin: 'http://device.example:8080', 'sec-fetch-site': undefined } }, 403],
    ['the device page itself', { headers: { origin: 'http://device.example', 'sec-fetch-site': 'same-site' } }, 403],
    ['a sandboxed frame', { headers: { origin: 'null', 'sec-fetch-site': undefined } }, 403],
    ['no origin at all', { headers: { origin: undefined, 'sec-fetch-site': undefined } }, 403],
    ['an origin that is not one', { headers: { origin: 'device.example:4753', 'sec-fetch-site': undefined } }, 403],
    ['a file opened on the laptop', { headers: { origin: 'file://', 'sec-fetch-site': undefined } }, 403],
    ['the right origin, said to be cross-site', { headers: { 'sec-fetch-site': 'cross-site' } }, 403],
    ['the right origin, said to be typed by hand', { headers: { 'sec-fetch-site': 'none' } }, 403],
    ['a host the gateway does not confirm', { headers: { 'x-forwarded-host': 'evil.example' } }, 403],
    ['a host header made to match', { headers: { origin: 'http://evil.example', host: 'evil.example', 'sec-fetch-site': undefined } }, 403],
    // The forms a page can post without asking first.
    ['a text form', { headers: { 'content-type': 'text/plain' } }, 415],
    ['a file form', { headers: { 'content-type': 'multipart/form-data; boundary=x' } }, 415],
    ['JSON', { headers: { 'content-type': 'application/json' } }, 415],
    ['no content type', { headers: { 'content-type': undefined } }, 415],
  ];
  for (const [what, options, status] of forged) {
    const answer = await world.post(good, options);
    assert.equal(answer.status, status, what);
    assert.match(answer.text, /Not saved/, what);
  }
  // The right origin, without the token of the page.
  for (const token of ['', 'c'.repeat(63), 'c'.repeat(65), 'd'.repeat(64), TOKEN.toUpperCase()]) {
    assert.equal((await world.post({ ...good, token })).status, 403, 'token ' + token.slice(0, 8));
  }
  assert.equal((await world.post({ thresholdSat: '5000000' })).status, 403);
  assert.equal((await world.post('token=' + TOKEN + '&token=x&thresholdSat=5000000')).status, 303);
  world.writes.length = 0;
  world.files.settings = '{"thresholdSat":3000}\n';
  // A link or an image cannot do it either.
  assert.equal((await world.get('/threshold?token=' + TOKEN + '&thresholdSat=5000000')).status, 405);
  // More than a form of this page can hold.
  assert.equal((await world.post({ ...good, padding: 'x'.repeat(2000) })).status, 413);

  assert.deepEqual(world.writes, []);
  assert.equal(world.files.settings, '{"thresholdSat":3000}\n');
  assert.deepEqual(
    [...new Set(world.logs.filter((entry) => entry.refused).map((entry) => entry.refused))].sort(),
    ['origin', 'token'],
  );
});

test('the page as its own browser posts it is accepted, behind the gateway or not', async () => {
  const world = await setup();
  for (const headers of [
    {},
    // Over plain HTTP a browser sends no Sec-Fetch-Site.
    { 'sec-fetch-site': undefined },
    // Reached without the gateway header.
    { 'x-forwarded-host': undefined },
    { origin: 'HTTP://DEVICE.EXAMPLE:4753' },
    { 'content-type': 'application/x-www-form-urlencoded; charset=UTF-8' },
    // By its address, or over HTTPS on a name of the owner.
    { host: '192.0.2.10:4753', origin: 'http://192.0.2.10:4753', 'x-forwarded-host': '192.0.2.10:4753' },
    { host: 'umbrel.example.org', origin: 'https://umbrel.example.org', 'x-forwarded-host': 'umbrel.example.org' },
  ]) {
    assert.equal((await world.post({ token: TOKEN, thresholdSat: '4000' }, { headers })).status, 303, JSON.stringify(headers));
  }
});

test('the page writes one file, with one number in it', async () => {
  const world = await setup();
  await world.post({
    token: TOKEN,
    thresholdSat: '4000',
    offer: TEST_OFFER,
    file: '../sweep/offer',
    SWEEP_SETTINGS_FILE: '/offer/offer',
    state: 'sent',
  });
  await world.post({ token: TOKEN, thresholdSat: '500' });
  await world.post({ token: TOKEN, thresholdSat: '5000000' });
  assert.deepEqual(world.writes, [
    { path: 'settings', text: '{"thresholdSat":4000}\n' },
    { path: 'settings', text: '{"thresholdSat":500}\n' },
    { path: 'settings', text: '{"thresholdSat":5000000}\n' },
  ]);
  // In the source, one place writes a file, and the form names no path.
  assert.equal(source.match(/writeSettings\(/g).length, 1);
  assert.equal(source.match(/\bwriteFile\(/g).length, 1);
  assert.match(source, /await writeSettings\(config\.settingsFile, JSON\.stringify\(\{ thresholdSat \}\) \+ '\\n'\)/);
});

test('the threshold reaches the disk whole, and a failure to write is said', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'dashboard-settings-'));
  const settingsFile = join(directory, 'settings', 'sweep.json');
  const world = await setup({ env: { SWEEP_SETTINGS_FILE: settingsFile }, options: { writeSettings: undefined } });
  assert.equal((await world.post({ token: TOKEN, thresholdSat: '4000' })).status, 303);
  assert.equal(readFileSync(settingsFile, 'utf8'), '{"thresholdSat":4000}\n');
  assert.equal(statSync(settingsFile).mode & 0o777, 0o644);
  assert.deepEqual(readdirSync(join(directory, 'settings')), ['sweep.json']);

  const broken = await setup({
    options: {
      writeSettings: async () => {
        throw new Error('read-only file system');
      },
    },
  });
  const answer = await broken.post({ token: TOKEN, thresholdSat: '4000' });
  assert.equal(answer.status, 500);
  assert.match(answer.text, /The threshold could not be written to the device\. Nothing changed\./);
});

// The page writes the directory the transfer reads its threshold from, and
// the transfer writes the one the page reads its report from: neither may be
// stopped by what the other could put there.
test('a link, a pipe, a directory or an oversized file in place of a file is never read', async () => {
  const folder = mkdtempSync(join(tmpdir(), 'app-files-'));
  const path = (name) => join(folder, name);
  writeFileSync(path('plain'), '{"thresholdSat":2000}\n');
  writeFileSync(path('empty'), '');
  writeFileSync(path('largest'), 'x'.repeat(16 * 1024));
  writeFileSync(path('too-large'), 'x'.repeat(16 * 1024 + 1));
  writeFileSync(path('huge'), Buffer.alloc(8 * 1024 * 1024));
  symlinkSync(path('plain'), path('link'));
  mkdirSync(path('directory'));
  assert.equal(spawnSync('mkfifo', [path('pipe')]).status, 0);

  for (const [name, program] of [['transfer', sweep], ['page', dashboard]]) {
    assert.equal(await program.readText(path('plain')), '{"thresholdSat":2000}\n', name);
    assert.equal(await program.readText(path('empty')), '', name);
    assert.equal((await program.readText(path('largest'))).length, 16 * 1024, name);
    assert.equal(await program.readText(path('too-large')), '', name);
    assert.equal(await program.readText(path('huge')), '', name);
    assert.equal(await program.readText(path('link')), null, name);
    assert.equal(await program.readText(path('directory')), null, name);
    assert.equal(await program.readText(path('missing')), null, name);
    // A pipe no one writes to: an ordinary read would wait for ever.
    const answer = await Promise.race([
      program.readText(path('pipe')),
      new Promise((resolve) => setTimeout(() => resolve('waited'), 2000)),
    ]);
    assert.equal(answer, null, name);
  }
});

test('each start of the page has its own token, which only the page shows', async () => {
  const first = await setup({ options: { token: undefined } });
  const second = await setup({ options: { token: undefined } });
  const tokenOf = async (world) => /name="token" value="([^"]*)"/.exec((await world.get('/')).text)[1];
  const [a, b] = [await tokenOf(first), await tokenOf(second)];
  assert.match(a, /^[0-9a-f]{64}$/);
  assert.notEqual(a, b);
  assert.equal((await first.post({ token: a, thresholdSat: '4000' })).status, 303);
  assert.equal((await first.post({ token: b, thresholdSat: '4000' })).status, 403);
  // Not in the stylesheet, the icon or a header.
  for (const path of ['/style.css', '/icon.svg', '/nothing-here']) {
    const answer = await first.get(path);
    assert.ok(!(answer.text + JSON.stringify(answer.headers)).includes(a), path);
  }
});

// --- who may ask ------------------------------------------------------------

function rawExchange(port, text) {
  return new Promise((resolve) => {
    const socket = connect(port, '127.0.0.1');
    let received = '';
    socket.on('connect', () => socket.write(text));
    socket.on('data', (chunk) => (received += chunk));
    socket.on('error', () => resolve(received));
    socket.on('close', () => resolve(received));
    setTimeout(() => socket.destroy(), 1500);
  });
}

test('the page answers the gateway of the device and no one else', async () => {
  // As on the device: the only peer allowed is the gateway address.
  const world = await setup({ env: { ALLOWED_PEER: '10.47.83.17' } });
  for (let round = 0; round < 3; round += 1) {
    assert.equal(await rawExchange(world.port, 'GET / HTTP/1.1\r\nHost: ' + HOST + '\r\n\r\n'), '');
  }
  assert.equal(
    await rawExchange(world.port, 'POST /threshold HTTP/1.1\r\nHost: ' + HOST + '\r\nContent-Length: 0\r\n\r\n'),
    '',
  );
  // Not one request reached the page or phoenixd.
  assert.deepEqual(world.logs, [{ event: 'peer-refused', peer: '127.0.0.1' }]);
  assert.deepEqual(world.fake.state.requests, []);

  const local = await setup({ env: { ALLOWED_PEER: '127.0.0.1' } });
  assert.equal((await local.get('/')).status, 200);
  assert.equal(dashboard.peerAddress('::ffff:10.47.83.17'), '10.47.83.17');
  assert.equal(dashboard.peerAddress(undefined), '');
});

test('the log keeps neither the address asked for, the token nor a comment', async () => {
  const world = await setup();
  world.fake.receive(500, { externalId: 'a private word' });
  await world.get('/?saved=1&note=in-the-url');
  await world.get('/in-the-path');
  await world.post({ token: TOKEN, thresholdSat: '4000' });
  await world.post({ token: 'typed', thresholdSat: 'typed-value' });
  const said = JSON.stringify(world.logs);
  for (const secret of ['in-the-url', 'in-the-path', TOKEN, 'typed', 'typed-value', 'a private word', HOST, LIMITED_PASSWORD]) {
    assert.ok(!said.includes(secret), secret);
  }
  assert.deepEqual(world.logs.map((entry) => [entry.route, entry.method, entry.status]), [
    ['page', 'GET', 200],
    ['other', 'GET', 404],
    ['threshold', 'POST', 303],
    ['threshold', 'POST', 403],
  ]);
  assert.equal(world.logs[2].thresholdSat, 4000);
});

test('a HEAD request gets the headers of the page and no body', async () => {
  const world = await setup();
  const head = await world.request('HEAD', '/');
  assert.equal(head.status, 200);
  assert.equal(head.text, '');
  assert.ok(Number(head.headers['content-length']) > 1000);
});

test('the configuration is checked at the start', () => {
  const env = {
    PHOENIXD_URL: 'http://10.47.83.2:9740',
    PHOENIXD_PASSWORD: LIMITED_PASSWORD,
    SWEEP_SETTINGS_FILE: '/settings/sweep.json',
    SWEEP_STATUS_FILE: '/status/sweep.json',
  };
  const config = loadConfig(env);
  assert.equal(config.defaultThresholdSat, 1000);
  assert.equal(config.allowedPeer, '');
  for (const name of Object.keys(env)) {
    assert.throws(() => loadConfig({ ...env, [name]: '' }), dashboard.ConfigError, name);
  }
  for (const [name, value] of [
    ['PHOENIXD_URL', 'http://user:secret@10.47.83.2:9740'],
    ['PHOENIXD_CHAIN', 'regtest'],
    ['BIND_ADDRESS', 'dashboard'],
    ['ALLOWED_PEER', 'app_proxy'],
    ['PORT', '0'],
    ['SWEEP_THRESHOLD_SAT', '50'],
    ['LNURL_IDENTIFIER', 'x'.repeat(101)],
  ]) {
    assert.throws(() => loadConfig({ ...env, [name]: value }), dashboard.ConfigError, name + '=' + value);
  }
});
