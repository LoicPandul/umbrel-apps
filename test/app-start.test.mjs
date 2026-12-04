// The transfer and the page as processes, the way their containers run them:
// what they do at the start, with what is missing, and when they are stopped.

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';

import { FULL_PASSWORD, LIMITED_PASSWORD, TEST_OFFER, startFakePhoenixd } from './helpers/fake-phoenixd.mjs';
import { loadTemplate } from './helpers/load-template.mjs';

const sweepPath = (await loadTemplate('sweep.mjs')).renderedPath;
const dashboardPath = (await loadTemplate('dashboard.mjs')).renderedPath;

const stops = [];
after(async () => {
  for (const stop of stops) await stop();
});

function freePort() {
  return new Promise((resolve) => {
    const server = createServer();
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

async function until(condition, what, output) {
  const deadline = Date.now() + 10_000;
  while (!(await condition())) {
    if (Date.now() > deadline) throw new Error('timed out waiting for ' + what + ': ' + (output?.text ?? ''));
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

function start(path, env) {
  const child = spawn(process.execPath, [path], { env: { PATH: process.env.PATH, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
  const output = { text: '' };
  child.stdout.on('data', (chunk) => (output.text += chunk));
  child.stderr.on('data', (chunk) => (output.text += chunk));
  const exited = new Promise((resolve) => child.on('exit', (code, signal) => resolve(code ?? signal)));
  stops.push(async () => child.kill('SIGKILL'));
  return {
    child,
    output,
    exited,
    lines: () =>
      output.text
        .split('\n')
        .filter((line) => line.startsWith('{'))
        .map((line) => JSON.parse(line)),
    stop: () => {
      child.kill('SIGTERM');
      return exited;
    },
  };
}

// The files of the app data, as the hook and phoenixd leave them.
async function device({ phoenixd = {}, offer = TEST_OFFER + '\n', status } = {}) {
  const fake = await startFakePhoenixd(phoenixd);
  stops.push(() => fake.stop());
  const root = mkdtempSync(join(tmpdir(), 'app-start-'));
  for (const name of ['phoenixd', 'sweep', 'settings', 'status']) mkdirSync(join(root, name));
  writeFileSync(join(root, 'phoenixd', 'phoenix.conf'), 'http-password=' + FULL_PASSWORD + '\n');
  if (offer !== null) writeFileSync(join(root, 'sweep', 'offer'), offer);
  if (status) writeFileSync(join(root, 'status', 'sweep.json'), JSON.stringify(status));
  const env = {
    PHOENIXD_URL: fake.url,
    PHOENIXD_CONF_FILE: join(root, 'phoenixd', 'phoenix.conf'),
    SWEEP_OFFER_FILE: join(root, 'sweep', 'offer'),
    SWEEP_SETTINGS_FILE: join(root, 'settings', 'sweep.json'),
    SWEEP_STATUS_FILE: join(root, 'status', 'sweep.json'),
    SWEEP_CHECK_INTERVAL_SECONDS: '5',
  };
  const readStatus = () => {
    try {
      return JSON.parse(readFileSync(env.SWEEP_STATUS_FILE, 'utf8'));
    } catch {
      return null;
    }
  };
  return { fake, root, env, readStatus };
}

// --- the transfer -----------------------------------------------------------

test('without an offer the transfer stays up, says so once and sends nothing', async () => {
  const { fake, env, readStatus } = await device({ offer: null, phoenixd: { balanceSat: 50_000 } });
  const sweep = start(sweepPath, env);
  await until(() => readStatus()?.state === 'no-offer', 'the report', sweep.output);
  await until(() => sweep.lines().some((line) => line.event === 'listening'), 'the listener', sweep.output);
  // Payments keep arriving: each one starts a check, none starts a transfer.
  for (let round = 0; round < 5; round += 1) fake.receive(1000);
  await new Promise((resolve) => setTimeout(resolve, 400));
  assert.equal(sweep.child.exitCode, null);
  assert.equal(fake.paymentsAsked().length, 0);
  assert.equal(sweep.lines().filter((line) => line.event === 'state').length, 1);
  assert.deepEqual(readStatus().offer, { present: false, valid: false, hint: null });
  assert.equal(readStatus().thresholdSat, 1000);
  assert.equal(await sweep.stop(), 0);
  assert.ok(!sweep.output.text.includes(FULL_PASSWORD));
});

test('a transfer does not leave in the first seconds after a start', async () => {
  // The balance is over the threshold and the offer is there: the program
  // still waits out a transfer its predecessor may have asked for.
  const { fake, env, readStatus } = await device({ phoenixd: { balanceSat: 50_000 } });
  const sweep = start(sweepPath, env);
  await until(() => readStatus()?.state === 'starting', 'the report', sweep.output);
  for (let round = 0; round < 5; round += 1) fake.receive(1000);
  await new Promise((resolve) => setTimeout(resolve, 600));
  assert.equal(fake.paymentsAsked().length, 0);
  assert.equal(readStatus().state, 'starting');
  assert.equal(readStatus().offer.hint, TEST_OFFER.slice(0, 10) + '...' + TEST_OFFER.slice(-6));
  assert.equal(await sweep.stop(), 0);
  const said = sweep.output.text + readFileSync(env.SWEEP_STATUS_FILE, 'utf8');
  assert.ok(!said.includes(TEST_OFFER));
  assert.ok(!said.includes(FULL_PASSWORD));
});

test('killed in the middle of a transfer and started again, the transfer sends nothing more', async () => {
  // What a killed program leaves behind: a transfer asked for a moment ago,
  // with no answer read. phoenixd lists it as still on its way.
  const { fake, env, readStatus } = await device({
    phoenixd: { balanceSat: 50_000 },
    status: { failures: 1, nextAttemptAt: Date.now() + 60_000, unansweredSince: Date.now() - 1000 },
  });
  fake.state.outgoing.push({ subType: 'lightning', paymentId: 'left-pending', isPaid: false, sent: 30_000, fees: 124_000, completedAt: null, createdAt: Date.now() - 900 });
  for (let restart = 0; restart < 2; restart += 1) {
    const sweep = start(sweepPath, env);
    await until(() => sweep.lines().some((line) => line.event === 'state'), 'the first check', sweep.output);
    for (let round = 0; round < 5; round += 1) fake.receive(1000);
    await new Promise((resolve) => setTimeout(resolve, 500));
    assert.equal(readStatus().state, 'sending');
    assert.ok(readStatus().unansweredSince > 0);
    sweep.child.kill('SIGKILL');
    await sweep.exited;
  }
  assert.equal(fake.paymentsAsked().length, 0);
});

test('the transfer refuses to start on a configuration it cannot use', async () => {
  const { env } = await device();
  for (const [name, value] of [
    ['SWEEP_OFFER_FILE', ''],
    ['PHOENIXD_URL', 'http://user:secret@127.0.0.1:9740'],
    ['SWEEP_THRESHOLD_SAT', '5'],
  ]) {
    const sweep = start(sweepPath, { ...env, [name]: value });
    assert.equal(await sweep.exited, 1, name);
    assert.match(sweep.output.text, new RegExp('^Configuration error: ' + name), name);
    assert.ok(!sweep.output.text.includes('secret'), name);
  }
});

// --- the page ---------------------------------------------------------------

test('the page starts, answers its one peer and stops cleanly', async () => {
  const { fake, root, env } = await device({ phoenixd: { balanceSat: 4321, feeCreditSat: 600 } });
  const port = await freePort();
  const page = start(dashboardPath, {
    LNURL_IDENTIFIER: 'sats@pandul.fr',
    PHOENIXD_URL: fake.url,
    PHOENIXD_PASSWORD: LIMITED_PASSWORD,
    BIND_ADDRESS: '127.0.0.1',
    ALLOWED_PEER: '127.0.0.1',
    PORT: String(port),
    SWEEP_SETTINGS_FILE: env.SWEEP_SETTINGS_FILE,
    SWEEP_STATUS_FILE: env.SWEEP_STATUS_FILE,
  });
  await until(() => page.lines().some((line) => line.event === 'listening'), 'the page', page.output);
  const answer = await fetch('http://127.0.0.1:' + port + '/');
  assert.equal(answer.status, 200);
  const html = await answer.text();
  assert.match(html, /4,321 sat/);

  // The threshold saved through the form lands in the file the transfer reads.
  const token = /name="token" value="([0-9a-f]{64})"/.exec(html)[1];
  const saved = await fetch('http://127.0.0.1:' + port + '/threshold', {
    method: 'POST',
    redirect: 'manual',
    headers: { 'content-type': 'application/x-www-form-urlencoded', origin: 'http://127.0.0.1:' + port },
    body: new URLSearchParams({ token, thresholdSat: '2500' }),
  });
  assert.equal(saved.status, 303);
  assert.equal(readFileSync(env.SWEEP_SETTINGS_FILE, 'utf8'), '{"thresholdSat":2500}\n');
  // Nothing else of the app data was written or created.
  assert.equal(existsSync(join(root, 'sweep', 'offer')), true);
  assert.equal(readFileSync(join(root, 'sweep', 'offer'), 'utf8'), TEST_OFFER + '\n');
  assert.equal(readFileSync(join(root, 'phoenixd', 'phoenix.conf'), 'utf8'), 'http-password=' + FULL_PASSWORD + '\n');

  assert.equal(await page.stop(), 0);
  assert.ok(!page.output.text.includes(LIMITED_PASSWORD));
  assert.ok(!page.output.text.includes(token));
});

test('the page leaves, to be started again, when its address is not there or its configuration is wrong', async () => {
  const { fake, env } = await device();
  const base = {
    PHOENIXD_URL: fake.url,
    PHOENIXD_PASSWORD: LIMITED_PASSWORD,
    SWEEP_SETTINGS_FILE: env.SWEEP_SETTINGS_FILE,
    SWEEP_STATUS_FILE: env.SWEEP_STATUS_FILE,
  };
  // An address this machine does not have, as before the network is up.
  const absent = start(dashboardPath, { ...base, BIND_ADDRESS: '192.0.2.77', PORT: String(await freePort()) });
  assert.equal(await absent.exited, 1);
  assert.match(absent.output.text, /^Cannot listen on 192\.0\.2\.77:\d+ \(EADDRNOTAVAIL\)/);

  const unset = start(dashboardPath, { ...base, PHOENIXD_PASSWORD: '' });
  assert.equal(await unset.exited, 1);
  assert.match(unset.output.text, /^Configuration error: PHOENIXD_PASSWORD is required/);
});
