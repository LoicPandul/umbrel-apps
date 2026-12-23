// The automatic transfer: when it sends, when it does not, and what it does
// after a failure or a restart. It runs against a phoenixd made for the
// tests, over HTTP, with a clock the tests move.

import assert from 'node:assert/strict';
import { after, test } from 'node:test';

import {
  FULL_PASSWORD,
  LIMITED_PASSWORD,
  NODE_OFFER,
  NODE_SECOND_OFFER,
  OTHER_OFFER,
  TEST_OFFER,
  sendAllAmountMsat,
  startFakePhoenixd,
} from './helpers/fake-phoenixd.mjs';
import { loadTemplate } from './helpers/load-template.mjs';

const { module: sweep, source } = await loadTemplate('sweep.mjs');
const { Sweeper, loadConfig, listenForPayments, readOffer, readPassword, readThreshold } = sweep;

const SECOND = 1000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;
const CONF = 'http-password=' + FULL_PASSWORD + '\nwebhook-secret=' + 'w'.repeat(64) + '\n';

const stops = [];
after(async () => {
  for (const stop of stops) await stop();
});

// A phoenixd, the files of the transfer held in memory, and a clock.
async function setup({ files = {}, phoenixd = {}, config = {} } = {}) {
  const time = { now: Date.UTC(2026, 10, 30, 12) };
  const fake = await startFakePhoenixd({ clock: () => time.now, ...phoenixd });
  stops.push(() => fake.stop());
  const world = {
    time,
    fake,
    logs: [],
    files: { conf: CONF, offer: TEST_OFFER + '\n', ...files },
    config: {
      ...loadConfig({
        PHOENIXD_URL: fake.url,
        PHOENIXD_CONF_FILE: 'conf',
        SWEEP_OFFER_FILE: 'offer',
        SWEEP_SETTINGS_FILE: 'settings',
        SWEEP_STATUS_FILE: 'status',
      }),
      ...config,
    },
    // The program as it is just after a start.
    start() {
      return new Sweeper({
        config: world.config,
        log: (entry) => world.logs.push(entry),
        clock: () => time.now,
        readFileText: async (path) => world.files[path] ?? null,
        writeStatus: async (path, text) => {
          world.files[path] = text;
        },
      });
    },
    // The program once its start-up wait is over.
    started() {
      const sweeper = world.start();
      time.now += 46 * SECOND;
      return sweeper;
    },
    status: () => JSON.parse(world.files.status),
    payments: () => fake.paymentsAsked(),
  };
  return world;
}

// --- when it sends ----------------------------------------------------------

test('the threshold is 1,000 sats until one is chosen', () => {
  assert.equal(sweep.THRESHOLD_DEFAULT_SAT, 1000);
  assert.equal(loadConfig({ PHOENIXD_URL: 'http://192.0.2.1:9740', PHOENIXD_CONF_FILE: 'a', SWEEP_OFFER_FILE: 'b', SWEEP_SETTINGS_FILE: 'c', SWEEP_STATUS_FILE: 'd' }).defaultThresholdSat, 1000);
});

test('a balance under the threshold stays, a balance that reaches it leaves in full', async () => {
  const world = await setup();
  const sweeper = world.started();

  world.fake.state.balanceSat = 999;
  assert.equal(await sweeper.check(), 'below-threshold');
  assert.equal(world.payments().length, 0);

  world.fake.state.balanceSat = 1000;
  assert.equal(await sweeper.check(), 'sent');
  assert.equal(world.payments().length, 1);
  // The whole balance, to the offer of the file, and nothing else is asked.
  assert.deepEqual(world.payments()[0].form, { offer: TEST_OFFER, sendAll: 'true' });
  assert.equal(world.fake.state.balanceSat, 0);
  const { lastTransfer, thresholdSat } = world.status();
  assert.equal(thresholdSat, 1000);
  assert.ok(lastTransfer.amountSat > 0);
  assert.ok(lastTransfer.amountSat + lastTransfer.feeSat <= 1000);

  // Nothing is left to send.
  assert.equal(await sweeper.check(), 'below-threshold');
  assert.equal(world.payments().length, 1);
});

test('the threshold chosen on the page is used at the next check', async () => {
  const world = await setup({ files: { settings: '{"thresholdSat":5000}\n' } });
  const sweeper = world.started();
  world.fake.state.balanceSat = 3000;
  assert.equal(await sweeper.check(), 'below-threshold');
  assert.equal(world.status().thresholdSat, 5000);
  assert.equal(world.payments().length, 0);

  world.files.settings = '{"thresholdSat":2000}\n';
  assert.equal(await sweeper.check(), 'sent');
  assert.equal(world.status().thresholdSat, 2000);
  assert.equal(world.payments().length, 1);
});

test('a threshold outside the bounds is ignored, whatever wrote it', async () => {
  for (const settings of [
    '{"thresholdSat":0}',
    '{"thresholdSat":1}',
    '{"thresholdSat":499}',
    '{"thresholdSat":-1000}',
    '{"thresholdSat":5000001}',
    '{"thresholdSat":"2000"}',
    '{"thresholdSat":2000.5}',
    '{"thresholdSat":1e30}',
    '{"thresholdSat":null}',
    '[2000]',
    'null',
    'not json',
    '',
    '{"thresholdSat":2000,' + ' '.repeat(20_000) + '"x":1}',
  ]) {
    assert.equal(readThreshold(settings), null, settings.slice(0, 40));
  }
  assert.equal(readThreshold('{"thresholdSat":500}'), 500);
  assert.equal(readThreshold('{"thresholdSat":5000000}'), 5_000_000);

  // With such a file, 500 sats stay: the threshold is the default one.
  const world = await setup({ files: { settings: '{"thresholdSat":1}' } });
  const sweeper = world.started();
  world.fake.state.balanceSat = 500;
  assert.equal(await sweeper.check(), 'below-threshold');
  assert.equal(world.status().thresholdSat, 1000);
  assert.equal(world.payments().length, 0);
});

test('the amount and its fee never exceed the balance', async () => {
  const world = await setup({ files: { settings: '{"thresholdSat":500}' } });
  const sweeper = world.started();
  for (const balanceSat of [500, 501, 750, 999, 1000, 4321, 100_000, 2_000_000, 4_999_999]) {
    world.fake.state.balanceSat = balanceSat;
    assert.equal(await sweeper.check(), 'sent', balanceSat + ' sat');
    const { lastTransfer } = world.status();
    assert.ok(lastTransfer.amountSat > 0, balanceSat + ' sat');
    assert.ok(lastTransfer.amountSat + lastTransfer.feeSat <= balanceSat, balanceSat + ' sat');
    // phoenixd leaves less than a sat behind.
    assert.ok(balanceSat - lastTransfer.amountSat - lastTransfer.feeSat <= 2, balanceSat + ' sat');
  }
  // The amount is always left to phoenixd, which takes its fee out of it.
  for (const payment of world.payments()) {
    assert.deepEqual(Object.keys(payment.form).sort(), ['offer', 'sendAll']);
  }
  // At the lowest threshold that can be set, the fee still leaves something.
  assert.ok(sendAllAmountMsat(sweep.THRESHOLD_MIN_SAT * 1000).amountMsat > 490_000);
});

// --- when it does not -------------------------------------------------------

test('without an offer file nothing is sent and nothing is asked of phoenixd', async () => {
  const world = await setup({ files: { offer: undefined } });
  const sweeper = world.started();
  world.fake.state.balanceSat = 50_000;
  for (let round = 0; round < 3; round += 1) {
    assert.equal(await sweeper.check(), 'no-offer');
  }
  assert.deepEqual(world.fake.state.requests, []);
  assert.deepEqual(world.status().offer, { present: false, valid: false, hint: null });
  // Said once in the log, not at every check.
  assert.equal(world.logs.filter((entry) => entry.event === 'state').length, 1);

  world.files.offer = '   \n';
  assert.equal(await sweeper.check(), 'no-offer');

  // The owner puts the offer in place: the balance leaves at the next check.
  world.files.offer = TEST_OFFER + '\n';
  assert.equal(await sweeper.check(), 'sent');
  assert.deepEqual(world.payments().map((payment) => payment.form.offer), [TEST_OFFER]);
});

test('a file that does not hold an offer sends nothing', async () => {
  const notOffers = [
    'lnbc10n1pj' + 'q'.repeat(200),
    'sats@pandul.fr',
    'lnurl1dp68gurn8ghj7' + 'q'.repeat(60),
    'bc1q' + 'q'.repeat(38),
    'lno1short',
    'lno1' + 'b'.repeat(60),
    TEST_OFFER + ' ' + OTHER_OFFER,
    TEST_OFFER + '\n' + OTHER_OFFER,
    TEST_OFFER.slice(0, 40) + TEST_OFFER.slice(40).toUpperCase(),
    'lightning:' + TEST_OFFER,
    TEST_OFFER + '?amount=1',
    'lno1' + 'q'.repeat(5000),
  ];
  for (const text of notOffers) assert.equal(readOffer(text), null, text.slice(0, 30));

  const world = await setup({ files: { offer: notOffers[0] } });
  const sweeper = world.started();
  world.fake.state.balanceSat = 50_000;
  assert.equal(await sweeper.check(), 'invalid-offer');
  assert.deepEqual(world.status().offer, { present: true, valid: false, hint: null });
  assert.deepEqual(world.fake.state.requests, []);
});

test('an offer is read as a wallet shows it', () => {
  assert.equal(readOffer(TEST_OFFER).offer, TEST_OFFER);
  assert.equal(readOffer('  ' + TEST_OFFER + '\n\n').offer, TEST_OFFER);
  assert.equal(readOffer(TEST_OFFER.toUpperCase()).offer, TEST_OFFER);
  assert.equal(readOffer(TEST_OFFER.slice(0, 50) + '+\n  ' + TEST_OFFER.slice(50)).offer, TEST_OFFER);
  // What a log may carry of it: its two ends.
  const { hint } = readOffer(TEST_OFFER);
  assert.equal(hint, TEST_OFFER.slice(0, 10) + '...' + TEST_OFFER.slice(-6));
  assert.ok(hint.length < 20);
});

test('an offer that phoenixd does not read as one sends nothing', async () => {
  const world = await setup({ phoenixd: { validOffers: new Set([OTHER_OFFER]) } });
  const sweeper = world.started();
  world.fake.state.balanceSat = 50_000;
  assert.equal(await sweeper.check(), 'invalid-offer');
  assert.equal(await sweeper.check(), 'invalid-offer');
  assert.equal(world.payments().length, 0);
  // phoenixd is asked once per offer, not at every check.
  assert.equal(world.fake.state.requests.filter((request) => request.path === '/decodeoffer').length, 1);
  assert.deepEqual(world.status().offer.valid, false);
});

test('nothing is sent on another chain, without a channel or without the password', async () => {
  const testnet = await setup({ phoenixd: { chain: 'testnet3', balanceSat: 50_000 } });
  assert.equal(await testnet.started().check(), 'wrong-chain');
  assert.equal(testnet.payments().length, 0);

  const closed = await setup({
    phoenixd: { balanceSat: 50_000, channels: [{ state: 'Offline', balanceSat: 50_000 }] },
  });
  assert.equal(await closed.started().check(), 'no-channel');
  assert.equal(closed.payments().length, 0);

  // phoenixd has not written its password yet: the file is there, empty.
  const fresh = await setup({ files: { conf: '' }, phoenixd: { balanceSat: 50_000 } });
  assert.equal(await fresh.started().check(), 'no-password');
  assert.deepEqual(fresh.fake.state.requests, []);
  const missing = await setup({ files: { conf: undefined }, phoenixd: { balanceSat: 50_000 } });
  assert.equal(await missing.started().check(), 'no-password');
});

test('the password is the last one phoenixd wrote in its file', () => {
  assert.equal(readPassword(CONF), FULL_PASSWORD);
  assert.equal(readPassword('http-password=' + 'a'.repeat(64) + '\nhttp-password=' + FULL_PASSWORD + '\n'), FULL_PASSWORD);
  assert.equal(readPassword('http-password-limited-access=' + LIMITED_PASSWORD + '\n'), null);
  assert.equal(readPassword('#http-password=' + FULL_PASSWORD), null);
  assert.equal(readPassword('http-password=short'), null);
  assert.equal(readPassword(''), null);
  assert.equal(readPassword(null), null);
});

// --- an offer of the node itself --------------------------------------------

// A payment to an offer of the node comes back to the node, less the fee:
// over the threshold again, it would leave again, until the fees have eaten
// the balance down to the threshold.

const lookups = (world) =>
  world.fake.state.requests.filter((request) => request.path.startsWith('/payments/incoming/'));

test('the offer phoenixd gives out for the node itself is never paid', async () => {
  const world = await setup({ files: { offer: NODE_OFFER + '\n' }, phoenixd: { balanceSat: 5000 } });
  const sweeper = world.started();
  for (let minute = 0; minute < 30; minute += 1) {
    assert.equal(await sweeper.check(), 'own-offer', 'minute ' + minute);
    world.time.now += MINUTE;
    if (minute % 10 === 0) world.fake.receive(700);
  }
  assert.equal(world.payments().length, 0);
  assert.equal(world.fake.state.balanceSat, 5000 + 3 * 700);
  const { hint } = readOffer(NODE_OFFER);
  assert.deepEqual(world.status().offer, { present: true, valid: true, hint });
  // Said once, with the two ends of the offer and no more.
  assert.deepEqual(
    world.logs.filter((entry) => entry.event === 'offer'),
    [{ event: 'offer', hint, valid: true, own: true }],
  );
  assert.ok(!(JSON.stringify(world.logs) + world.files.status).includes(NODE_OFFER.slice(10, 40)));
  // phoenixd is asked once per offer which one is its own, not at every check.
  assert.equal(world.fake.state.requests.filter((request) => request.path === '/getoffer').length, 1);

  // As a wallet shows it, in capitals: the same offer.
  const capitals = await setup({ files: { offer: NODE_OFFER.toUpperCase() }, phoenixd: { balanceSat: 5000 } });
  assert.equal(await capitals.started().check(), 'own-offer');
  assert.equal(capitals.payments().length, 0);

  // With the offer of the wallet in the file, the balance leaves.
  world.files.offer = TEST_OFFER + '\n';
  assert.equal(await sweeper.check(), 'sent');
  assert.deepEqual(world.payments().map((payment) => payment.form.offer), [TEST_OFFER]);
  assert.equal(world.fake.state.balanceSat, 0);
});

test('another offer of the node costs one fee, then nothing more is sent to it', async () => {
  const world = await setup({ files: { offer: NODE_SECOND_OFFER + '\n' }, phoenixd: { balanceSat: 5000 } });
  const sweeper = world.started();
  // Nothing tells this offer from the one of a wallet before it is paid: the
  // transfer leaves, and comes back less its fee.
  assert.equal(await sweeper.check(), 'sent');
  assert.equal(world.payments().length, 1);
  const { amountSat, feeSat } = world.status().lastTransfer;
  assert.equal(world.fake.state.balanceSat, amountSat);
  assert.ok(amountSat > 4900 && feeSat > 0);

  // The balance is over the threshold again. A day of checks, and of
  // donations, sends nothing more.
  for (let minute = 1; minute <= 24 * 60; minute += 1) {
    world.time.now += MINUTE;
    if (minute % 240 === 0) world.fake.receive(2000);
    assert.equal(await sweeper.check(), 'own-offer', 'minute ' + minute);
  }
  assert.equal(world.payments().length, 1);
  assert.equal(world.fake.state.balanceSat, amountSat + 6 * 2000);
  assert.equal(world.logs.filter((entry) => entry.event === 'transfer-came-back').length, 1);
  // phoenixd was asked once what became of that transfer.
  assert.equal(lookups(world).length, 1);

  // Nor after a restart: the status file names the transfer to ask about.
  const successor = world.started();
  assert.equal(await successor.check(), 'own-offer');
  world.time.now += 7 * HOUR;
  assert.equal(await successor.check(), 'own-offer');
  assert.equal(world.payments().length, 1);
  assert.equal(lookups(world).length, 2);

  // Of the offer, the log and the status file hold the two ends and no more.
  const said = JSON.stringify(world.logs) + world.files.status;
  for (let start = 4; start + 16 <= NODE_SECOND_OFFER.length - 4; start += 8) {
    assert.ok(!said.includes(NODE_SECOND_OFFER.slice(start, start + 16)), 'offer from ' + start);
  }

  // With the offer of the wallet in the file, the balance leaves, and the
  // donations that follow as well.
  world.files.offer = TEST_OFFER + '\n';
  assert.equal(await successor.check(), 'sent');
  assert.equal(world.fake.state.balanceSat, 0);
  world.fake.receive(2000);
  assert.equal(await successor.check(), 'sent');
  assert.deepEqual(
    world.payments().map((payment) => payment.form.offer),
    [NODE_SECOND_OFFER, TEST_OFFER, TEST_OFFER],
  );
});

test('a transfer to the node itself that is found late is not sent again either', async () => {
  const hanging = () =>
    setup({
      files: { offer: NODE_SECOND_OFFER + '\n' },
      phoenixd: { payOutcome: 'hang', balanceSat: 5000 },
      config: { payTimeoutMs: 100 },
    });

  const world = await hanging();
  const sweeper = world.started();
  assert.equal(await sweeper.check(), 'sending');
  // It goes through after the answer was given up, and comes back.
  world.fake.settleHanging(true);
  world.fake.state.payOutcome = 'sent';
  assert.ok(world.fake.state.balanceSat > 4900);
  world.time.now += MINUTE;
  for (let round = 0; round < 10; round += 1) {
    assert.equal(await sweeper.check(), 'own-offer');
    world.time.now += MINUTE;
  }
  assert.equal(world.payments().length, 1);
  assert.ok(world.logs.some((entry) => entry.event === 'transfer-sent' && entry.late === true));

  // The same, with a restart and the offer of the wallet put in the file in
  // between: what came back was sent to the former offer, and holds nothing
  // against the new one.
  const corrected = await hanging();
  assert.equal(await corrected.started().check(), 'sending');
  corrected.fake.settleHanging(true);
  corrected.fake.state.payOutcome = 'sent';
  corrected.files.offer = TEST_OFFER + '\n';
  const successor = corrected.started();
  corrected.time.now += MINUTE;
  assert.equal(await successor.check(), 'sent');
  assert.deepEqual(corrected.payments().map((payment) => payment.form.offer), [NODE_SECOND_OFFER, TEST_OFFER]);
  assert.equal(corrected.fake.state.balanceSat, 0);
});

test('nothing is sent while phoenixd does not say whose offer it is', async () => {
  const world = await setup({ phoenixd: { balanceSat: 5000, offerOutcome: 'refuse' } });
  const sweeper = world.started();
  for (let round = 0; round < 3; round += 1) {
    assert.equal(await sweeper.check(), 'phoenixd-unreachable');
    world.time.now += MINUTE;
  }
  assert.equal(world.status().detail, 'phoenixd answered HTTP 500');
  assert.equal(world.payments().length, 0);
  world.fake.state.offerOutcome = 'answer';
  assert.equal(await sweeper.check(), 'sent');
  assert.equal(world.payments().length, 1);

  // Nor while it does not say what became of the last transfer.
  const second = await setup({ files: { offer: NODE_SECOND_OFFER + '\n' }, phoenixd: { balanceSat: 5000 } });
  const other = second.started();
  assert.equal(await other.check(), 'sent');
  second.fake.state.lookupOutcome = 'refuse';
  for (let round = 0; round < 5; round += 1) {
    second.time.now += MINUTE;
    assert.equal(await other.check(), 'phoenixd-unreachable');
  }
  assert.equal(second.payments().length, 1);
  second.fake.state.lookupOutcome = 'answer';
  assert.equal(await other.check(), 'own-offer');
  assert.equal(second.payments().length, 1);
});

test('a transfer that reached the wallet stops nothing, whichever way phoenixd says so', async () => {
  // For a payment it never received phoenixd 0.9.3 answers 404; its source
  // reads as if it answered 204, without a body.
  for (const lookupOutcome of ['answer', 'no-content']) {
    const world = await setup({ phoenixd: { balanceSat: 5000, lookupOutcome } });
    const sweeper = world.started();
    for (let round = 1; round <= 4; round += 1) {
      assert.equal(await sweeper.check(), 'sent', lookupOutcome + ', transfer ' + round);
      assert.equal(await sweeper.check(), 'below-threshold', lookupOutcome);
      world.fake.receive(1500);
    }
    assert.equal(world.payments().length, 4);
    // One question per transfer, not one per check.
    assert.equal(lookups(world).length, 4);
    assert.ok(!world.logs.some((entry) => entry.event === 'transfer-came-back'));
  }
});

test('a transfer made up in the status file holds nothing against the offer', async () => {
  const { mark } = readOffer(TEST_OFFER);
  assert.ok(mark.length < 30 && !mark.includes(TEST_OFFER.slice(10, 26)));
  for (const lastTransfer of [
    { at: 1, amountSat: 1, feeSat: 1, paymentHash: 'zz', offer: mark },
    { at: 1, amountSat: 1, feeSat: 1, paymentHash: ['a'.repeat(64)], offer: { mark } },
    { at: 1, amountSat: 1, feeSat: 1, paymentHash: 'a'.repeat(64), offer: 'x'.repeat(5000) },
    // Well formed, and unknown to phoenixd.
    { at: 1, amountSat: 1, feeSat: 1, paymentHash: 'a'.repeat(64), offer: mark },
  ]) {
    const world = await setup({ phoenixd: { balanceSat: 5000 } });
    world.files.status = JSON.stringify({ lastTransfer, unansweredOffer: { mark } });
    assert.equal(await world.started().check(), 'sent', JSON.stringify(lastTransfer).slice(0, 80));
  }
});

test('with phoenixd down the transfer waits and says so, then goes on', async () => {
  const world = await setup();
  const sweeper = world.started();
  world.fake.state.balanceSat = 5000;
  const { phoenixdUrl } = world.config;
  world.config.phoenixdUrl = 'http://127.0.0.1:9';
  assert.equal(await sweeper.check(), 'phoenixd-unreachable');
  assert.equal(world.status().detail, 'phoenixd is unreachable');
  world.config.phoenixdUrl = phoenixdUrl;
  assert.equal(await sweeper.check(), 'sent');
  assert.equal(world.payments().length, 1);
});

// --- failures ---------------------------------------------------------------

test('after a failure the next attempts are spaced out, never a loop', async () => {
  const world = await setup({ phoenixd: { payOutcome: 'failed', balanceSat: 5000 } });
  const sweeper = world.started();
  assert.equal(await sweeper.check(), 'failed');
  assert.equal(world.payments().length, 1);
  assert.equal(world.status().lastFailure.reason, world.fake.state.failureReason);
  assert.equal(world.status().failures, 1);

  // Checks and payment events keep coming: nothing more is sent.
  for (let round = 0; round < 20; round += 1) assert.equal(await sweeper.check(), 'retry-later');
  assert.equal(world.payments().length, 1);

  world.time.now += 59 * SECOND;
  assert.equal(await sweeper.check(), 'retry-later');
  world.time.now += 2 * SECOND;
  assert.equal(await sweeper.check(), 'failed');
  assert.equal(world.payments().length, 2);

  // A check a minute for a day: 1 min, 5 min, 30 min, 2 h, then every 6 h.
  const attemptsAt = [];
  const origin = world.time.now;
  for (let minute = 1; minute <= 24 * 60; minute += 1) {
    world.time.now = origin + minute * MINUTE;
    const before = world.payments().length;
    await sweeper.check();
    if (world.payments().length > before) attemptsAt.push(minute);
  }
  assert.deepEqual(attemptsAt, [5, 35, 155, 515, 875, 1235]);

  // And for the day after: four attempts, one every six hours.
  const before = world.payments().length;
  for (let minute = 1; minute <= 24 * 60; minute += 1) {
    world.time.now += MINUTE;
    await sweeper.check();
  }
  assert.equal(world.payments().length - before, 4);
});

test('once the wallet can receive again, the balance leaves and the count starts afresh', async () => {
  const world = await setup({ phoenixd: { payOutcome: 'failed', balanceSat: 5000 } });
  const sweeper = world.started();
  assert.equal(await sweeper.check(), 'failed');
  world.time.now += 61 * SECOND;
  assert.equal(await sweeper.check(), 'failed');
  assert.equal(world.status().failures, 2);

  world.fake.state.payOutcome = 'sent';
  assert.equal(await sweeper.check(), 'retry-later');
  world.time.now += 5 * MINUTE + SECOND;
  assert.equal(await sweeper.check(), 'sent');
  assert.equal(world.payments().length, 3);
  const status = world.status();
  assert.equal(status.failures, 0);
  assert.equal(status.nextAttemptAt, 0);
  assert.ok(status.lastTransfer.amountSat > 4900);
  // The failure stays on record, for the page.
  assert.equal(status.lastFailure.reason, world.fake.state.failureReason);

  // The next donation leaves at once.
  world.fake.receive(2000);
  assert.equal(await sweeper.check(), 'sent');
  assert.equal(world.payments().length, 4);
});

test('a threshold that moves does not bring the next attempt forward', async () => {
  const world = await setup({ phoenixd: { payOutcome: 'failed', balanceSat: 5000 } });
  const sweeper = world.started();
  assert.equal(await sweeper.check(), 'failed');
  const { nextAttemptAt } = world.status();
  // Whoever can write the threshold raises it over the balance, then lowers
  // it again, as often as there are checks.
  for (let round = 0; round < 5; round += 1) {
    world.files.settings = '{"thresholdSat":5000000}\n';
    assert.equal(await sweeper.check(), 'below-threshold');
    world.files.settings = '{"thresholdSat":500}\n';
    assert.equal(await sweeper.check(), 'retry-later');
    world.time.now += 5 * SECOND;
  }
  assert.equal(world.payments().length, 1);
  assert.equal(world.status().failures, 1);
  assert.equal(world.status().nextAttemptAt, nextAttemptAt);
  // Once the wait is over the attempt takes place, and the next wait is the longer one.
  world.time.now = nextAttemptAt + SECOND;
  assert.equal(await sweeper.check(), 'failed');
  assert.equal(world.payments().length, 2);
  assert.equal(world.status().nextAttemptAt - world.time.now, 5 * MINUTE);
});

test('a failure that quotes the offer does not bring it into the log or the status file', async () => {
  const world = await setup({
    phoenixd: { payOutcome: 'failed', balanceSat: 5000, failureReason: 'could not pay ' + TEST_OFFER + ' in time' },
  });
  assert.equal(await world.started().check(), 'failed');
  assert.equal(world.status().lastFailure.reason, 'could not pay lno1... in time');
  const said = JSON.stringify(world.logs) + world.files.status;
  assert.ok(!said.includes(TEST_OFFER.slice(10, 40)));
  assert.equal(sweep.plainText('LNO1' + 'Q'.repeat(60)), 'lno1...');
});

test('a refusal of phoenixd counts as a failure, with the same waits', async () => {
  for (const [payOutcome, reason] of [
    ['refuse', 'phoenixd answered HTTP 500'],
    ['offer-failed', 'recipient is offline or does not have enough inbound liquidity'],
  ]) {
    const world = await setup({ phoenixd: { payOutcome, balanceSat: 5000 } });
    const sweeper = world.started();
    assert.equal(await sweeper.check(), 'failed', payOutcome);
    assert.equal(world.status().lastFailure.reason, reason);
    assert.equal(await sweeper.check(), 'retry-later', payOutcome);
    assert.equal(world.payments().length, 1, payOutcome);
  }

  // The limited-access password cannot pay: phoenixd refuses, nothing loops.
  const limited = await setup({
    files: { conf: 'http-password=' + LIMITED_PASSWORD + '\n' },
    phoenixd: { balanceSat: 5000 },
  });
  const sweeper = limited.started();
  assert.equal(await sweeper.check(), 'failed');
  assert.equal(limited.status().lastFailure.reason, 'phoenixd refused the password');
  assert.equal(await sweeper.check(), 'retry-later');
  assert.equal(limited.fake.state.balanceSat, 5000);
});

test('what phoenixd says of a failure is cut down before it is kept', async () => {
  const world = await setup({
    phoenixd: { payOutcome: 'failed', balanceSat: 5000, failureReason: 'no\u0000 route\n\u202e<b>' + 'x'.repeat(900) },
  });
  assert.equal(await world.started().check(), 'failed');
  const { reason } = world.status().lastFailure;
  assert.equal(reason.length, 200);
  assert.match(reason, /^no route <b>x+$/);
});

// --- one at a time, and never twice -----------------------------------------

test('checks that overlap send once', async () => {
  const world = await setup({ phoenixd: { balanceSat: 5000, payDelayMs: 150 } });
  const sweeper = world.started();
  const outcomes = await Promise.all(Array.from({ length: 12 }, () => sweeper.check()));
  // The calls made during the payment were folded into one check after it.
  assert.deepEqual(new Set(outcomes), new Set(['below-threshold']));
  assert.equal(world.payments().length, 1);
});

test('a transfer that got no answer is not sent again while it is on its way', async () => {
  const world = await setup({ phoenixd: { payOutcome: 'hang', balanceSat: 5000 }, config: { payTimeoutMs: 100 } });
  const sweeper = world.started();
  assert.equal(await sweeper.check(), 'sending');
  assert.equal(world.payments().length, 1);
  assert.ok(world.status().unansweredSince > 0);

  // New donations arrive meanwhile: enough to pass the threshold again.
  world.fake.receive(3000);
  assert.equal(await sweeper.check(), 'sending');
  world.time.now += 46 * SECOND;
  for (let round = 0; round < 5; round += 1) {
    world.time.now += MINUTE;
    assert.equal(await sweeper.check(), 'payment-pending');
  }
  assert.equal(world.payments().length, 1);

  // It goes through at last: it is recorded, and the new donations leave.
  world.fake.settleHanging(true);
  world.fake.state.payOutcome = 'sent';
  assert.equal(await sweeper.check(), 'sent');
  assert.equal(world.payments().length, 2);
  const late = world.logs.find((entry) => entry.event === 'transfer-sent' && entry.late === true);
  // Counted as phoenixd does when it answers: 4,976.096 sat got through out of
  // 5,000, for a fee of 23.904.
  assert.deepEqual([late.amountSat, late.feeSat], [4976, 23]);
  assert.equal(world.status().unansweredSince, null);
});

test('after a restart in the middle of a transfer, nothing is sent twice', async () => {
  const world = await setup({ phoenixd: { payOutcome: 'hang', balanceSat: 5000 }, config: { payTimeoutMs: 100 } });
  const first = world.started();
  // The first program asks for the transfer, and is stopped before the answer.
  const asked = first.check();
  while (world.payments().length === 0) await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(world.status().state, 'sending');
  await asked;

  // Its successor reads what was left in the status file.
  world.fake.receive(3000);
  const second = world.start();
  assert.equal(await second.check(), 'sending');
  world.time.now += 5 * MINUTE;
  assert.equal(await second.check(), 'payment-pending');
  assert.equal(world.payments().length, 1);

  // And a third one, later on, while the payment is still on its way.
  const third = world.start();
  world.time.now += 5 * MINUTE;
  assert.equal(await third.check(), 'payment-pending');
  assert.equal(world.payments().length, 1);

  // The payment fails in the end: the balance is back, the wait goes on from
  // where it was, and one transfer leaves, not two.
  world.fake.settleHanging(false);
  world.fake.state.payOutcome = 'sent';
  assert.equal(await third.check(), 'sent');
  assert.equal(await third.check(), 'below-threshold');
  assert.equal(world.payments().length, 2);
  assert.equal(world.fake.state.balanceSat, 0);
  assert.equal(world.status().lastFailure.reason, 'phoenixd gave no answer');
});

test('a transfer asked for just before a restart is waited for, even if nothing shows it yet', async () => {
  // The status file says a transfer was asked for; phoenixd lists none, as
  // while it still looks for the invoice of the offer.
  const world = await setup({ phoenixd: { balanceSat: 5000 } });
  world.files.status = JSON.stringify({ failures: 1, nextAttemptAt: world.time.now + MINUTE, unansweredSince: world.time.now });
  const sweeper = world.start();
  for (const seconds of [0, 10, 30, 44]) {
    world.time.now += seconds === 0 ? 0 : SECOND * (seconds - (world.elapsed ?? 0));
    world.elapsed = seconds;
    assert.equal(await sweeper.check(), 'sending', seconds + ' s');
  }
  assert.equal(world.payments().length, 0);

  // Nothing came of it: it counts as a failure, and the wait of a failure applies.
  world.time.now += 2 * SECOND;
  assert.equal(await sweeper.check(), 'retry-later');
  assert.equal(world.status().lastFailure.reason, 'phoenixd gave no answer');
  assert.equal(world.payments().length, 0);
  world.time.now += 15 * SECOND;
  assert.equal(await sweeper.check(), 'sent');
  assert.equal(world.payments().length, 1);
});

test('a start without its status file waits out a transfer that may be under way', async () => {
  const world = await setup({ phoenixd: { balanceSat: 5000 } });
  const sweeper = world.start();
  assert.equal(await sweeper.check(), 'starting');
  world.time.now += 44 * SECOND;
  assert.equal(await sweeper.check(), 'starting');
  assert.equal(world.payments().length, 0);
  world.time.now += 2 * SECOND;
  assert.equal(await sweeper.check(), 'sent');
  assert.equal(world.payments().length, 1);
});

test('a status file that cannot be trusted stops nothing', async () => {
  for (const status of [
    '{{{',
    '[]',
    'null',
    '{"failures":-3,"nextAttemptAt":"soon","unansweredSince":{},"lastTransfer":7,"lastFailure":[]}',
    '{"failures":1e30,"nextAttemptAt":1e30,"unansweredSince":1e30}',
  ]) {
    const world = await setup({ files: { status }, phoenixd: { balanceSat: 5000 } });
    assert.equal(await world.started().check(), 'sent', status);
  }
});

test('a clock that jumped leaves no wait longer than the longest delay', async () => {
  // Written while the clock of the device was a year ahead.
  const world = await setup({ phoenixd: { balanceSat: 5000 } });
  const ahead = world.time.now + 365 * 24 * HOUR;
  world.files.status = JSON.stringify({ failures: 2, nextAttemptAt: ahead, unansweredSince: ahead });
  const sweeper = world.started();
  assert.equal(await sweeper.check(), 'sending');
  world.time.now += 46 * SECOND;
  assert.equal(await sweeper.check(), 'retry-later');
  assert.ok(world.status().nextAttemptAt <= world.time.now + 6 * HOUR);
  world.time.now += 6 * HOUR;
  assert.equal(await sweeper.check(), 'sent');
  assert.equal(world.payments().length, 1);
});

test('a status file that cannot be written stops nothing either', async () => {
  const world = await setup({ phoenixd: { balanceSat: 5000 } });
  const sweeper = new Sweeper({
    config: world.config,
    log: (entry) => world.logs.push(entry),
    clock: () => world.time.now,
    readFileText: async (path) => world.files[path] ?? null,
    writeStatus: async () => {
      throw new Error('read-only file system');
    },
  });
  world.time.now += 46 * SECOND;
  assert.equal(await sweeper.check(), 'sent');
  assert.equal(await sweeper.check(), 'below-threshold');
  assert.deepEqual(world.logs.filter((entry) => entry.event === 'status-file'), [{ event: 'status-file', written: false }]);
});

// --- what it says, and what it can do ---------------------------------------

test('neither the log nor the status file holds the password or the offer', async () => {
  const world = await setup({ phoenixd: { payOutcome: 'failed', balanceSat: 5000 }, config: { payTimeoutMs: 100 } });
  const sweeper = world.started();
  await sweeper.check();
  world.time.now += 2 * MINUTE;
  world.fake.state.payOutcome = 'hang';
  await sweeper.check();
  world.time.now += 2 * MINUTE;
  await sweeper.check();
  world.fake.settleHanging(true);
  world.fake.state.payOutcome = 'sent';
  world.fake.receive(4000, { payerNote: 'a note from the payer' });
  await sweeper.check();
  world.files.offer = 'garbage';
  await sweeper.check();

  const said = JSON.stringify(world.logs) + world.files.status;
  assert.ok(said.includes(readOffer(TEST_OFFER).hint));
  assert.ok(!said.includes(FULL_PASSWORD));
  assert.ok(!said.includes(TEST_OFFER));
  // Not even a part of the offer longer than its two ends.
  for (let start = 4; start + 16 <= TEST_OFFER.length - 4; start += 8) {
    assert.ok(!said.includes(TEST_OFFER.slice(start, start + 16)), 'offer from ' + start);
  }
  assert.ok(!said.includes('a note from the payer'));
  assert.deepEqual(
    [...new Set(world.logs.map((entry) => entry.event))].sort(),
    ['offer', 'state', 'status-file', 'threshold', 'transfer-failed', 'transfer-sent', 'transfer-unanswered'],
  );
});

test('of all the ways phoenixd has to spend, the transfer uses one', async () => {
  const world = await setup({ phoenixd: { balanceSat: 5000 }, config: { payTimeoutMs: 100 } });
  const sweeper = world.started();
  await sweeper.check();
  world.fake.state.payOutcome = 'hang';
  world.fake.receive(4000);
  await sweeper.check();
  world.time.now += 2 * MINUTE;
  await sweeper.check();

  const routes = new Set(
    world.fake.state.requests.map(
      (request) => request.method + ' ' + request.path.replace(/^(\/payments\/incoming\/)[0-9a-f]{64}$/, '$1<hash>'),
    ),
  );
  assert.deepEqual(
    [...routes].sort(),
    [
      'GET /getbalance',
      'GET /getinfo',
      'GET /getoffer',
      'GET /payments/incoming/<hash>',
      'GET /payments/outgoing',
      'POST /decodeoffer',
      'POST /payoffer',
    ],
  );
  // The two reads added to tell an offer of the node itself change nothing.
  for (const request of world.fake.state.requests) {
    if (request.method === 'GET') assert.deepEqual(request.form, {}, request.path);
  }
  // In the source as well: one route that spends, written once.
  const spending = source.match(
    /\/(payinvoice|payoffer|paylnaddress|lnurlpay|lnurlwithdraw|lnurlauth|sendtoaddress|closechannel|bumpfee)\b/g,
  );
  assert.deepEqual(spending, ['/payoffer']);
  // Every payment went to the offer of the file.
  assert.deepEqual([...new Set(world.payments().map((payment) => payment.form.offer))], [TEST_OFFER]);
});

test('the transfer listens on no port', () => {
  const imports = [...source.matchAll(/^import .* from '([^']+)';$/gm)].map((match) => match[1]);
  assert.deepEqual(imports, ['node:fs', 'node:fs/promises', 'node:path', 'node:url']);
  assert.doesNotMatch(source, /createServer|\.listen\(/);
});

test('the configuration is checked at the start', () => {
  const env = {
    PHOENIXD_URL: 'http://10.47.83.2:9740',
    PHOENIXD_CONF_FILE: '/phoenixd/phoenix.conf',
    SWEEP_OFFER_FILE: '/offer/offer',
    SWEEP_SETTINGS_FILE: '/settings/sweep.json',
    SWEEP_STATUS_FILE: '/status/sweep.json',
  };
  const config = loadConfig(env);
  assert.equal(config.phoenixdUrl, 'http://10.47.83.2:9740');
  assert.equal(config.reportedChain, 'mainnet');
  assert.equal(config.checkIntervalMs, 60_000);
  assert.ok(config.startupGraceMs > 30_000, 'longer than the 30 s phoenixd looks for an invoice');
  for (const name of Object.keys(env)) {
    assert.throws(() => loadConfig({ ...env, [name]: '' }), sweep.ConfigError, name);
  }
  for (const [name, value] of [
    ['PHOENIXD_URL', 'https://10.47.83.2:9740'],
    ['PHOENIXD_URL', 'http://user:secret@10.47.83.2:9740'],
    ['PHOENIXD_URL', 'not a url'],
    ['PHOENIXD_CHAIN', 'regtest'],
    ['SWEEP_THRESHOLD_SAT', '99'],
    ['SWEEP_THRESHOLD_SAT', '5000001'],
    ['SWEEP_THRESHOLD_SAT', '1e3'],
    ['SWEEP_CHECK_INTERVAL_SECONDS', '1'],
  ]) {
    assert.throws(() => loadConfig({ ...env, [name]: value }), sweep.ConfigError, name + '=' + value);
  }
});

// --- payment events ---------------------------------------------------------

async function until(condition, what) {
  const deadline = Date.now() + 5000;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error('timed out waiting for ' + what);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

test('a payment received starts a check at once', async () => {
  const world = await setup();
  const sweeper = world.started();
  const stopping = new AbortController();
  const listening = listenForPayments({
    url: world.fake.url.replace(/^http/, 'ws') + '/websocket',
    getPassword: async () => readPassword(world.files.conf),
    onPayment: () => sweeper.check(),
    signal: stopping.signal,
    log: (entry) => world.logs.push(entry),
    reconnectMinMs: 20,
  });
  await until(() => world.logs.some((entry) => entry.event === 'listening'), 'the listener');

  world.fake.receive(600, { payerNote: 'first' });
  await until(() => world.fake.state.requests.some((request) => request.path === '/getbalance'), 'a check');
  await sweeper.check();
  assert.equal(world.payments().length, 0);

  // The second donation takes the balance over the threshold.
  world.fake.receive(600, { payerNote: 'second' });
  await until(() => world.payments().length === 1, 'the transfer');
  await until(() => world.fake.state.balanceSat === 0, 'the balance to leave');

  // phoenixd closes the connection: the listener comes back by itself.
  for (const socket of world.fake.state.sockets) socket.destroy();
  await until(() => world.logs.filter((entry) => entry.event === 'listening').length === 2, 'the listener again');
  world.fake.receive(1500);
  await until(() => world.payments().length === 2, 'the second transfer');

  stopping.abort();
  await listening;
  assert.ok(!JSON.stringify(world.logs).includes('second'));
});

test('the listener does not connect without the password, nor with a wrong one', async () => {
  const world = await setup();
  let calls = 0;
  const stopping = new AbortController();
  const withoutPassword = listenForPayments({
    url: world.fake.url.replace(/^http/, 'ws') + '/websocket',
    getPassword: async () => null,
    onPayment: () => (calls += 1),
    signal: stopping.signal,
    reconnectMinMs: 10,
    reconnectMaxMs: 20,
  });
  const wrongPassword = listenForPayments({
    url: world.fake.url.replace(/^http/, 'ws') + '/websocket',
    getPassword: async () => 'x'.repeat(64),
    onPayment: () => (calls += 1),
    signal: stopping.signal,
    reconnectMinMs: 10,
    reconnectMaxMs: 20,
  });
  await until(() => world.fake.state.requests.filter((request) => request.method === 'UPGRADE').length >= 2, 'two tries');
  stopping.abort();
  await Promise.all([withoutPassword, wrongPassword]);
  assert.equal(calls, 0);
  assert.equal(world.fake.state.sockets.size, 0);
});
