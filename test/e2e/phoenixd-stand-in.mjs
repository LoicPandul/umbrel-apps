// Takes the place of phoenixd where a run needs an invoice to be paid, which
// no test can do on a real network without funds. It speaks the three routes
// the LNURL server uses, with the same password check, and marks an invoice
// as paid a few seconds after it was created when its amount is the one
// named on the command line. Its invoices are signed with zeroes: nothing
// here can be paid, or pays.
//
// Usage: node phoenixd-stand-in.mjs <amount-in-sat-that-gets-paid>
// Environment: PASSWORD, the limited-access password.

import { createHash, randomBytes } from 'node:crypto';
import { createServer } from 'node:http';

import { fakeInvoice } from '../helpers/fake-invoice.mjs';

const PAID_AMOUNT_SAT = process.argv[2];
const PAID_AFTER_MS = 3000;
const authorization = 'Basic ' + Buffer.from('lnurl:' + process.env.PASSWORD).toString('base64');
const payments = new Map();
const say = (entry) => console.log(JSON.stringify(entry));

createServer((request, response) => {
  let body = '';
  request.on('data', (chunk) => (body += chunk));
  request.on('end', () => {
    if (request.headers.authorization !== authorization) {
      response.writeHead(401).end('Invalid authentication');
      return;
    }
    const json = (value) => {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify(value));
    };
    if (request.method === 'GET' && request.url === '/getinfo') {
      return json({ nodeId: '02'.repeat(33), chain: 'testnet3', channels: [] });
    }
    if (request.method === 'POST' && request.url === '/createinvoice') {
      const form = Object.fromEntries(new URLSearchParams(body));
      const preimage = randomBytes(32);
      const paymentHash = createHash('sha256').update(preimage).digest('hex');
      const invoice = fakeInvoice({
        network: 'tb',
        amountSat: form.amountSat,
        descriptionHash: form.descriptionHash,
        expirySeconds: Number(form.expirySeconds),
        paymentHash,
      });
      const payment = {
        subType: 'lightning',
        paymentHash,
        // phoenixd gives the preimage away, paid or not.
        preimage: preimage.toString('hex'),
        externalId: form.externalId ?? null,
        invoice,
        isPaid: false,
        isExpired: false,
        completedAt: null,
        createdAt: Date.now(),
      };
      payments.set(paymentHash, payment);
      say({ created: paymentHash, amountSat: form.amountSat, preimage: payment.preimage });
      if (form.amountSat === PAID_AMOUNT_SAT) {
        setTimeout(() => {
          payment.isPaid = true;
          payment.completedAt = Date.now();
          say({ paid: paymentHash, completedAt: payment.completedAt });
        }, PAID_AFTER_MS);
      }
      return json({ amountSat: Number(form.amountSat), paymentHash, serialized: invoice });
    }
    const match = /^\/payments\/incoming\/([0-9a-f]{64})$/.exec(request.url);
    if (request.method === 'GET' && match) {
      say({ asked: match[1] });
      const payment = payments.get(match[1]);
      // 404 for a payment hash it does not know, as phoenixd 0.9.3 answers.
      return payment ? json(payment) : response.writeHead(404).end();
    }
    response.writeHead(404).end('Not found');
  });
}).listen(9740, '0.0.0.0', () => say({ listening: 9740 }));
