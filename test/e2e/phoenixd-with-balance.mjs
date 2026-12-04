// Takes the place of phoenixd where a run needs a balance to transfer, which
// no test can have on a real network without funds. It is the phoenixd of
// the unit tests (test/helpers/fake-phoenixd.mjs), started the way phoenixd
// starts: it writes a full-access password of its own in phoenix.conf, where
// the transfer reads it. Its balance is a number in memory: nothing here can
// be paid, or pays.
//
// The run drives it from inside its container, on a port of the loopback:
//   node phoenixd-with-balance.mjs ask '{"action":"receive","amountSat":600}'
//
// Usage: node phoenixd-with-balance.mjs
// Environment: PASSWORD, the limited-access password; CONF_FILE.

import { randomBytes } from 'node:crypto';
import { appendFileSync } from 'node:fs';
import { createServer } from 'node:http';

import { startFakePhoenixd } from '../helpers/fake-phoenixd.mjs';

const CONTROL_PORT = 9741;

if (process.argv[2] === 'ask') {
  const answer = await fetch('http://127.0.0.1:' + CONTROL_PORT, { method: 'POST', body: process.argv[3] });
  console.log(await answer.text());
  process.exit(answer.ok ? 0 : 1);
}

// As phoenixd does at its first start: the password is appended to the file.
const fullPassword = randomBytes(32).toString('hex');
appendFileSync(process.env.CONF_FILE, '\nhttp-password=' + fullPassword + '\n');

const fake = await startFakePhoenixd({
  host: '0.0.0.0',
  port: 9740,
  chain: 'testnet3',
  fullPassword,
  limitedPassword: process.env.PASSWORD,
});
const { state } = fake;

// What the run may know: counts and outcomes, never a password.
const summary = () => ({
  balanceSat: state.balanceSat,
  payOutcome: state.payOutcome,
  listeners: state.sockets.size,
  payments: fake.paymentsAsked().map((request) => ({ access: request.access, form: request.form })),
  // Every request, by the password it came with.
  asked: state.requests.map((request) => request.access + ' ' + request.method + ' ' + request.path),
});

createServer((request, response) => {
  let body = '';
  request.on('data', (chunk) => (body += chunk));
  request.on('end', () => {
    const command = JSON.parse(body || '{}');
    if (command.action === 'receive') {
      fake.receive(command.amountSat, { externalId: command.externalId ?? null, payerNote: command.payerNote ?? null });
    } else if (command.action === 'outcome') {
      state.payOutcome = command.payOutcome;
    } else if (command.action === 'settle') {
      fake.settleHanging(command.paid);
    }
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify(summary()));
  });
}).listen(CONTROL_PORT, '127.0.0.1', () => console.log(JSON.stringify({ listening: 9740 })));
