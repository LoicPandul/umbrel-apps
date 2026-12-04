// A phoenixd made for the tests of the transfer and of the page: the routes
// they use, the two passwords with the rights phoenixd 0.9.3 gives each, the
// fee of a Lightning payment, and the WebSocket that announces payments. It
// holds a balance in memory and nothing else: nothing here can be paid.

import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';

export const FULL_PASSWORD = 'f'.repeat(64);
export const LIMITED_PASSWORD = 'l'.repeat(64);

// An offer shaped like a real one, made of this alphabet alone: no wallet
// stands behind it.
export const TEST_OFFER = 'lno1' + 'qgsqvgnwgcg35z6ee2h3yczraddm72xrfua9uve2rlrm9deu7xyfzr'.repeat(4);
export const OTHER_OFFER = 'lno1' + 'pg257enxv4ezqcneype82um50ynhxgrwdajx283qfwdpl28qqmc78y'.repeat(4);
// The offers of the node itself: the one phoenixd prints at each start and
// gives on /getoffer, and another one, as /createoffer makes them. A payment
// to either comes back to the node, less the fee.
export const NODE_OFFER = 'lno1' + 'zrxq8pjw7qjlm68mtp7e3yvxee4y5xrgjhhyf2fxhlphpckrvevh50u0q'.repeat(4);
export const NODE_SECOND_OFFER = 'lno1' + 'qsqqgqqyqzqqqcqqz5v0w3xk9a8f2tdjn7le6mu4hcqsyqcyq5rqwzqf'.repeat(4);

// What phoenixd takes for a Lightning payment: 4 sat plus 0.4 %
// (conf/Lsp.kt). Mirrors TrampolineFees.calculateReverseAmount of
// lightning-kmp 1.13.2: the amount that leaves the balance at zero.
export function sendAllAmountMsat(balanceMsat) {
  const amountBeforeFee = Math.trunc((balanceMsat - 4000) / 1.004);
  const fee = 4000 + Math.trunc((amountBeforeFee * 4000) / 1_000_000);
  const amount = balanceMsat - fee;
  return amount < 0 ? null : { amountMsat: amount, feeMsat: fee };
}

const basic = (password) => 'Basic ' + Buffer.from('user:' + password).toString('base64');
const passwordOf = (header) => {
  if (typeof header !== 'string' || !header.startsWith('Basic ')) return null;
  const decoded = Buffer.from(header.slice(6), 'base64').toString('utf8');
  return decoded.slice(decoded.indexOf(':') + 1);
};

export async function startFakePhoenixd(options = {}) {
  const state = {
    clock: Date.now,
    host: '127.0.0.1',
    port: 0,
    fullPassword: FULL_PASSWORD,
    limitedPassword: LIMITED_PASSWORD,
    chain: 'mainnet',
    version: '0.9.3-test',
    balanceSat: 0,
    feeCreditSat: 0,
    channels: [{ state: 'Normal', balanceSat: 0, inboundLiquiditySat: 1_950_000, capacitySat: 2_000_000 }],
    incoming: [],
    outgoing: [],
    // What a payment does: 'sent', 'failed', 'hang' (accepted, never answered,
    // left pending), 'refuse' (HTTP 500) or 'offer-failed'.
    payOutcome: 'sent',
    failureReason: 'recipient is offline or does not have enough inbound liquidity',
    payDelayMs: 0,
    validOffers: new Set([TEST_OFFER, OTHER_OFFER, NODE_OFFER, NODE_SECOND_OFFER]),
    ownOffer: NODE_OFFER,
    ownOffers: new Set([NODE_OFFER, NODE_SECOND_OFFER]),
    // 'refuse' makes /getoffer, or the lookup of one incoming payment, answer
    // HTTP 500; 'no-content' makes the lookup answer 204 for an unknown hash.
    offerOutcome: 'answer',
    lookupOutcome: 'answer',
    requests: [],
    sockets: new Set(),
    ...options,
  };

  // A payment received: it adds to the balance and is announced on the
  // WebSocket.
  const receive = (amountSat, { externalId = null, payerNote = null, at = state.clock(), paymentHash = null } = {}) => {
    state.balanceSat += amountSat;
    const payment = {
      type: 'incoming_payment',
      subType: 'lightning',
      paymentHash: paymentHash ?? createHash('sha256').update(randomBytes(32)).digest('hex'),
      externalId,
      payerNote,
      isPaid: true,
      receivedSat: amountSat,
      fees: 0,
      completedAt: at,
      createdAt: at - 2000,
    };
    state.incoming.unshift(payment);
    const frame = Buffer.from(
      JSON.stringify({ type: 'payment_received', amountSat, paymentHash: payment.paymentHash, externalId, payerNote }),
    );
    const header = frame.length < 126 ? Buffer.from([0x81, frame.length]) : Buffer.from([0x81, 126, frame.length >> 8, frame.length & 255]);
    for (const socket of state.sockets) socket.write(Buffer.concat([header, frame]));
  };
  // A payment to an offer of the node itself: what was sent is received by
  // the same node, under the same payment hash. The fee alone is gone.
  const comeBack = (payment, amounts) =>
    receive(Math.trunc(amounts.amountMsat / 1000), { paymentHash: payment.paymentHash });

  const server = createServer((request, response) => {
    const chunks = [];
    request.on('data', (chunk) => chunks.push(chunk));
    request.on('end', () => {
      const [path, query = ''] = request.url.split('?');
      const form = Object.fromEntries(new URLSearchParams(Buffer.concat(chunks).toString('utf8')));
      const password = passwordOf(request.headers.authorization);
      const access = password === state.fullPassword ? 'full' : password === state.limitedPassword ? 'limited' : null;
      state.requests.push({ method: request.method, path, query, form, access });

      const text = (status, body) => response.writeHead(status).end(body);
      const json = (value) => {
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(JSON.stringify(value));
      };
      if (access === null) return text(401, 'Invalid authentication');

      if (request.method === 'GET' && path === '/getinfo') {
        return json({
          nodeId: '02'.repeat(33),
          channels: state.channels,
          chain: state.chain,
          blockHeight: 930_112,
          version: state.version,
        });
      }
      if (request.method === 'GET' && path === '/getbalance') {
        return json({ balanceSat: state.balanceSat, feeCreditSat: state.feeCreditSat });
      }
      if (request.method === 'GET' && path === '/payments/incoming') {
        const limit = Number(new URLSearchParams(query).get('limit') ?? 20);
        return json(state.incoming.slice(0, limit));
      }
      // One incoming payment by its hash: phoenixd 0.9.3 answers 404 for a
      // hash it never received ('no-content': 204, as its source reads).
      if (request.method === 'GET' && path.startsWith('/payments/incoming/')) {
        if (state.lookupOutcome === 'refuse') return text(500, 'internal error');
        const hash = path.slice('/payments/incoming/'.length);
        if (!/^[0-9a-f]{64}$/.test(hash)) return text(400, 'Invalid paymentHash');
        const payment = state.incoming.find((entry) => entry.paymentHash === hash);
        if (payment) return json(payment);
        return state.lookupOutcome === 'no-content' ? response.writeHead(204).end() : text(404, 'Not found');
      }
      // The offer of the node itself, alone and as text.
      if (request.method === 'GET' && path === '/getoffer') {
        return state.offerOutcome === 'refuse' ? text(500, 'internal error') : text(200, state.ownOffer);
      }
      if (request.method === 'GET' && path === '/payments/outgoing') {
        const params = new URLSearchParams(query);
        const from = Number(params.get('from') ?? 0);
        // phoenixd lists the payments that succeeded unless asked for all.
        const all = params.get('all') === 'true';
        return json(state.outgoing.filter((payment) => payment.createdAt >= from && (all || payment.isPaid)));
      }
      if (request.method === 'POST' && path === '/decodeoffer') {
        return state.validOffers.has(form.offer) ? json({ chain: state.chain }) : text(400, 'invalid offer');
      }
      if (request.method === 'POST' && path === '/payoffer') {
        // Sending is for the full-access password alone.
        if (access !== 'full') return text(401, 'Invalid authentication');
        if (!state.validOffers.has(form.offer)) return text(400, 'invalid offer');
        if ('sendAll' in form && 'amountSat' in form) return text(400, 'Cannot use both');
        const balanceMsat = state.balanceSat * 1000;
        let amounts;
        if ('sendAll' in form) {
          amounts = sendAllAmountMsat(balanceMsat);
          if (amounts === null) return text(400, 'Missing amountSat');
        } else {
          const amountMsat = Number(form.amountSat) * 1000;
          amounts = { amountMsat, feeMsat: 4000 + Math.trunc((amountMsat * 4000) / 1_000_000) };
        }
        const payment = {
          subType: 'lightning',
          paymentId: randomUUID(),
          paymentHash: createHash('sha256').update(randomBytes(32)).digest('hex'),
          isPaid: false,
          sent: Math.trunc((amounts.amountMsat + amounts.feeMsat) / 1000),
          fees: amounts.feeMsat,
          completedAt: null,
          createdAt: state.clock(),
        };
        const outcome = state.payOutcome;
        if (outcome === 'refuse') return text(500, 'internal error');
        if (outcome === 'offer-failed') {
          return json({ type: 'payment_failed', offerId: '00'.repeat(32), reason: state.failureReason });
        }
        if (amounts.amountMsat + amounts.feeMsat > balanceMsat) {
          return json({ type: 'payment_failed', paymentHash: payment.paymentHash, reason: 'insufficient balance' });
        }
        state.outgoing.push(payment);
        const toItself = state.ownOffers.has(form.offer);
        if (outcome === 'hang') {
          // The money is on its way and no longer in the balance.
          state.balanceSat = 0;
          state.hanging = { payment, response, amounts, toItself };
          return;
        }
        const settle = () => {
          payment.completedAt = state.clock();
          if (outcome === 'failed') {
            return json({ type: 'payment_failed', paymentHash: payment.paymentHash, reason: state.failureReason });
          }
          payment.isPaid = true;
          state.balanceSat = 0;
          if (toItself) comeBack(payment, amounts);
          return json({
            recipientAmountSat: Math.trunc(amounts.amountMsat / 1000),
            routingFeeSat: Math.trunc(amounts.feeMsat / 1000),
            paymentId: payment.paymentId,
            paymentHash: payment.paymentHash,
            paymentPreimage: '11'.repeat(32),
          });
        };
        return state.payDelayMs ? setTimeout(settle, state.payDelayMs) : settle();
      }
      // Every other way of spending, as phoenixd guards them.
      if (['/payinvoice', '/paylnaddress', '/lnurlpay', '/sendtoaddress', '/closechannel', '/bumpfee'].includes(path)) {
        return access === 'full' ? text(400, 'not used by the tests') : text(401, 'Invalid authentication');
      }
      return text(404, 'Unknown endpoint');
    });
  });

  // The WebSocket of the payment events: handshake by hand, text frames out.
  server.on('upgrade', (request, socket) => {
    const password = passwordOf(request.headers.authorization);
    state.requests.push({ method: 'UPGRADE', path: request.url, access: password === state.fullPassword ? 'full' : null });
    if (request.url !== '/websocket' || (password !== state.fullPassword && password !== state.limitedPassword)) {
      socket.end('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
      return;
    }
    const accept = createHash('sha1')
      .update(request.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11')
      .digest('base64');
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n' +
        'Sec-WebSocket-Accept: ' + accept + '\r\n\r\n',
    );
    state.sockets.add(socket);
    socket.on('close', () => state.sockets.delete(socket));
    socket.on('error', () => {});
    // A close frame is answered by one, as phoenixd does.
    socket.on('data', (data) => {
      if ((data[0] & 0x0f) === 8) socket.end(Buffer.from([0x88, 0x00]));
    });
  });

  await new Promise((resolve) => server.listen(state.port, state.host, resolve));
  const url = 'http://127.0.0.1:' + server.address().port;

  return {
    state,
    url,
    basic,
    paymentsAsked: () => state.requests.filter((request) => request.path === '/payoffer'),
    // A donation.
    receive: (amountSat, { externalId = null, payerNote = null, at = state.clock() } = {}) =>
      receive(amountSat, { externalId, payerNote, at }),
    // Ends a payment left pending by the 'hang' outcome.
    settleHanging(paid) {
      const { payment, amounts, toItself } = state.hanging;
      payment.completedAt = state.clock();
      payment.isPaid = paid;
      if (!paid) state.balanceSat = payment.sent;
      else if (toItself) comeBack(payment, amounts);
      state.hanging = null;
    },
    async stop() {
      for (const socket of state.sockets) socket.destroy();
      state.hanging?.response.destroy();
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}
