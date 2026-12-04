// Zap receipts leave through a SOCKS proxy (Tor on the device) and through
// nothing else: what the proxy is asked, what happens without it, and that
// no relay is ever connected to or resolved from here.

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import dns from 'node:dns';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:https';
import net from 'node:net';
import { after, beforeEach, mock, test } from 'node:test';
import tls from 'node:tls';

import {
  TEMPLATE_PATH,
  ZapTracker,
  buildZapReceipt,
  parseProxy,
  parseZapRequest,
  publishToRelay,
  reachRelay,
} from './helpers/load-server.mjs';
import { attachRelay } from './helpers/relay.mjs';
import { createSocksProxy } from './helpers/socks.mjs';
import { throwawayCertificate, trustInThisProcess } from './helpers/tls.mjs';
import { RECEIPT_KEY, publicKeyOf, zapRequest } from './helpers/zap-request.mjs';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const RECEIPT_PUBKEY = publicKeyOf(RECEIPT_KEY);
const zap = (event = zapRequest()) =>
  parseZapRequest(JSON.stringify(event), { amountMsat: 21_000n, nostrPubkey: RECEIPT_PUBKEY });
const sampleReceipt = () =>
  buildZapReceipt({ zap: zap(), invoice: 'lnbc210n1example', paidAtSeconds: 1_780_000_123, secretKey: RECEIPT_KEY });

// "localhost" is a name this machine resolves by itself: a relay under that
// name can be reached without the proxy, which is what must never happen.
const certificate = throwawayCertificate(['relay.test', 'localhost']);
const stranger = throwawayCertificate(['elsewhere.test']);
const untrusted = throwawayCertificate(['relay.test']);
trustInThisProcess(certificate.cert);
trustInThisProcess(stranger.cert);

// --- what this process resolves and connects to --------------------------------

const lookups = [];
const connections = [];
const realLookup = dns.lookup;
const realConnect = net.Socket.prototype.connect;
mock.method(dns, 'lookup', function lookup(hostname, ...rest) {
  // Listening on an address goes through here too: only names count.
  if (net.isIP(hostname) === 0) lookups.push(hostname);
  return realLookup.call(this, hostname, ...rest);
});
mock.method(net.Socket.prototype, 'connect', function connect(...args) {
  let first = args[0];
  if (Array.isArray(first)) first = first[0];
  connections.push(
    typeof first === 'object' ? { host: first.host ?? 'localhost', port: first.port } : { host: args[1] ?? 'localhost', port: first },
  );
  return realConnect.apply(this, args);
});

beforeEach(() => {
  lookups.length = 0;
  connections.length = 0;
});

// --- relays and proxies of the tests --------------------------------------------

const closing = [];
after(() => {
  for (const server of closing) {
    server.closeAllConnections?.();
    server.close();
  }
});

async function startRelay(options, { key, cert } = certificate) {
  const server = createServer({ key, cert }, (request, response) => response.writeHead(404).end());
  closing.push(server);
  const relay = { events: attachRelay(server, options), server, connections: 0 };
  server.on('connection', () => (relay.connections += 1));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  relay.port = server.address().port;
  return relay;
}

// Every name leads to this machine: the proxy stands for Tor and its exit.
const toThisMachine = ({ port }) => ({ host: '127.0.0.1', port });

async function startProxy(options = {}, port = 0) {
  const server = createSocksProxy({ route: toThisMachine, ...options });
  closing.push(server);
  await new Promise((resolve) => server.listen(port, '127.0.0.1', resolve));
  return { server, proxy: { host: '127.0.0.1', port: server.address().port } };
}

const stop = (server) =>
  new Promise((resolve) => {
    server.closeAllConnections?.();
    server.close(resolve);
  });

async function publish(url, proxy, options = {}) {
  const reasons = [];
  const accepted = await publishToRelay(url, options.event ?? sampleReceipt(), {
    proxy,
    timeoutMs: options.timeoutMs ?? 3000,
    onFailure: (reason) => reasons.push(reason),
  });
  return { accepted, reasons };
}

// --- the proxy address ------------------------------------------------------------

test('the proxy is an address with a port, and resolves the names itself', () => {
  assert.deepEqual(parseProxy('socks5h://10.47.83.26:9050'), { host: '10.47.83.26', port: 9050 });
  assert.deepEqual(parseProxy('socks5h://127.0.0.1:1'), { host: '127.0.0.1', port: 1 });
  for (const text of [
    '',
    // Without the "h" a client may resolve the names before it asks.
    'socks5://10.47.83.26:9050',
    'socks4://10.47.83.26:9050',
    'http://10.47.83.26:9050',
    // A name would have to be resolved to find the proxy.
    'socks5h://tor:9050',
    'socks5h://localhost:9050',
    'socks5h://[::1]:9050',
    'socks5h://10.47.83.26',
    'socks5h://10.47.83.26:0',
    'socks5h://10.47.83.26:65536',
    'socks5h://10.47.83.256:9050',
    'socks5h://user:pw@10.47.83.26:9050',
    'socks5h://10.47.83.26:9050/',
    ' socks5h://10.47.83.26:9050',
    'socks5h://10.47.83.26:9050 ',
  ]) {
    assert.equal(parseProxy(text), null, JSON.stringify(text));
  }
});

// --- through the proxy ------------------------------------------------------------

test('a receipt reaches its relay through the proxy, which is given the name to resolve', async () => {
  const relay = await startRelay();
  const { server, proxy } = await startProxy();
  const event = sampleReceipt();
  assert.deepEqual(await publish('wss://relay.test:' + relay.port, proxy, { event }), { accepted: true, reasons: [] });
  assert.deepEqual(relay.events, [event]);

  // One request: the name itself, never an address worked out here.
  assert.deepEqual(
    server.requests.map(({ type, host, port }) => ({ type, host, port })),
    [{ type: 'name', host: 'relay.test', port: relay.port }],
  );
  assert.deepEqual(lookups, [], 'a name was resolved by this process');
  // The server connected to the proxy; the second connection is the one the
  // proxy made, to the relay.
  assert.deepEqual(connections, [proxy, { host: '127.0.0.1', port: relay.port }]);
});

test('every try names itself anew to the proxy, so that Tor gives it another circuit', async () => {
  const relay = await startRelay();
  const { server, proxy } = await startProxy();
  const url = 'wss://relay.test:' + relay.port;
  for (let round = 0; round < 4; round++) assert.equal((await publish(url, proxy)).accepted, true);
  const users = server.requests.map(({ user }) => user);
  for (const user of users) assert.match(user, /^[0-9a-f]{16}$/);
  assert.equal(new Set(users).size, 4);

  // A proxy that asks for no name gets none, and serves all the same.
  const plain = await startProxy({ password: false });
  assert.equal((await publish(url, plain.proxy)).accepted, true);
  assert.deepEqual(plain.server.requests.map(({ user }) => user), [undefined]);
  // One that refuses the name is not spoken to any further.
  const picky = await startProxy();
  picky.server.on('connection', (client) => {
    const write = client.write.bind(client);
    client.write = (bytes) => write(bytes.length === 2 && bytes[0] === 1 ? Buffer.from([1, 1]) : bytes);
  });
  assert.deepEqual(await publish(url, picky.proxy), { accepted: false, reasons: ['proxy failed'] });
  assert.equal(relay.events.length, 5);
});

test('the default port of a relay is 443, and its path and query are kept', async () => {
  const seen = [];
  const relay = await startRelay();
  relay.server.prependListener('upgrade', (request) => seen.push([request.url, request.headers.host]));
  const { server, proxy } = await startProxy({ route: () => ({ host: '127.0.0.1', port: relay.port }) });
  assert.equal((await publish('wss://relay.test/inbox?kind=9735', proxy)).accepted, true);
  assert.deepEqual(server.requests.map(({ type, host, port }) => [type, host, port]), [['name', 'relay.test', 443]]);
  assert.deepEqual(seen, [['/inbox?kind=9735', 'relay.test']]);
});

test('a relay can be reached without being sent anything, the same way and no other', async () => {
  const relay = await startRelay();
  const { server, proxy } = await startProxy();
  const url = 'wss://relay.test:' + relay.port;
  assert.deepEqual(await reachRelay(url, { proxy, timeoutMs: 3000 }), { reached: true });
  assert.deepEqual(server.requests.map(({ type, host }) => [type, host]), [['name', 'relay.test']]);
  assert.deepEqual(relay.events, []);
  assert.deepEqual(lookups, []);

  await stop(server);
  connections.length = 0;
  const local = 'wss://localhost:' + relay.port;
  assert.deepEqual(await reachRelay(local, { proxy, timeoutMs: 3000 }), { reached: false, reason: 'proxy unreachable' });
  assert.deepEqual(await reachRelay(local), { reached: false, reason: 'no proxy' });
  assert.deepEqual(await reachRelay('wss://127.0.0.1:' + relay.port, { proxy }), { reached: false, reason: 'bad relay address' });
  await sleep(100);
  assert.deepEqual(connections, [proxy]);
  assert.deepEqual(lookups, []);
  assert.equal(relay.connections, 1);
});

// --- without the proxy --------------------------------------------------------------

test('with the proxy down the receipt is not sent, and nothing else is tried', async () => {
  const relay = await startRelay();
  const url = 'wss://localhost:' + relay.port;
  const { server, proxy } = await startProxy();
  await stop(server);

  // The control: this relay can be reached without the proxy, and a direct
  // connection shows in what this test watches.
  await new Promise((resolve, reject) => {
    const direct = tls.connect({ host: 'localhost', port: relay.port }, () => {
      direct.destroy();
      resolve();
    });
    direct.on('error', reject);
  });
  assert.deepEqual(lookups, ['localhost']);
  assert.deepEqual(connections, [{ host: 'localhost', port: relay.port }]);
  await sleep(50);
  assert.equal(relay.connections, 1);
  lookups.length = 0;
  connections.length = 0;

  assert.deepEqual(await publish(url, proxy), { accepted: false, reasons: ['proxy unreachable'] });
  await sleep(100);
  assert.deepEqual(connections, [proxy], 'something else than the proxy was connected to');
  assert.deepEqual(lookups, [], 'a name was resolved by this process');
  assert.equal(relay.connections, 1, 'the relay was connected to');
  assert.deepEqual(relay.events, []);
});

test('without a proxy nothing leaves at all', async () => {
  const relay = await startRelay();
  const url = 'wss://localhost:' + relay.port;
  for (const proxy of [null, undefined]) {
    assert.deepEqual(await publish(url, proxy), { accepted: false, reasons: ['no proxy'] });
  }
  assert.equal(await publishToRelay(url, sampleReceipt()), false);
  await sleep(100);
  assert.deepEqual(connections, []);
  assert.deepEqual(lookups, []);
  assert.equal(relay.connections, 0);

  // The tracker cannot even be built without one.
  const parts = { phoenixd: {}, secretKey: RECEIPT_KEY, relays: [url] };
  assert.throws(() => new ZapTracker(parts), /through a proxy/);
  assert.throws(() => new ZapTracker({ ...parts, proxy: null }), /through a proxy/);
});

test('a proxy that refuses, speaks another protocol or says nothing sends nothing', async () => {
  const relay = await startRelay();
  const url = 'wss://localhost:' + relay.port;
  const refusing = await startProxy({ route: () => null });
  assert.deepEqual(await publish(url, refusing.proxy), { accepted: false, reasons: ['proxy failed'] });

  // Tor answers this when it cannot reach the relay.
  const lost = await startProxy({ route: () => ({ host: '127.0.0.1', port: 1 }) });
  assert.deepEqual(await publish(url, lost.proxy), { accepted: false, reasons: ['proxy failed'] });

  // SOCKS4, or a proxy that wants what the server does not have.
  for (const greet of [Buffer.from([4, 0]), Buffer.from([5, 1]), Buffer.from([5, 0xff]), Buffer.from('HTTP/1.1 400 Bad Request\r\n\r\n')]) {
    const other = await startProxy({ greet });
    assert.deepEqual(await publish(url, other.proxy), { accepted: false, reasons: ['proxy failed'] }, greet.toString('hex'));
  }

  const silent = await startProxy({ silent: true });
  const startedAt = Date.now();
  assert.deepEqual(await publish(url, silent.proxy, { timeoutMs: 300 }), {
    accepted: false,
    reasons: ['timeout, waiting for the proxy to reach the relay'],
  });
  assert.ok(Date.now() - startedAt < 2000, 'waited past the time limit');

  await sleep(100);
  assert.equal(relay.connections, 0, 'the relay was connected to');
  assert.deepEqual(lookups, []);
  assert.deepEqual(relay.events, []);
});

test('an address in place of a name is refused before the proxy is asked anything', async () => {
  const relay = await startRelay();
  const { server, proxy } = await startProxy();
  for (const url of [
    'wss://127.0.0.1:' + relay.port,
    'wss://[::1]:' + relay.port,
    // Read as 127.0.0.1 by a URL parser.
    'wss://2130706433:' + relay.port,
    'wss://0x7f.1:' + relay.port,
    'ws://localhost:' + relay.port,
    'https://localhost:' + relay.port,
    'wss://user:pw@localhost:' + relay.port,
    'wss://under_score.test:' + relay.port,
    'not a url',
  ]) {
    assert.deepEqual(await publish(url, proxy), { accepted: false, reasons: ['bad relay address'] }, url);
  }
  await sleep(50);
  assert.equal(server.clients, 0);
  assert.deepEqual(connections, []);
  assert.deepEqual(lookups, []);
});

// --- who answers at the far end -------------------------------------------------------

test('what answers must hold a valid certificate for the name of the relay', async () => {
  const { proxy } = await startProxy();
  // Trusted, but for another name: another site at the exit of the proxy.
  const elsewhere = await startRelay(undefined, stranger);
  assert.deepEqual(await publish('wss://relay.test:' + elsewhere.port, proxy), { accepted: false, reasons: ['tls failed'] });
  // The right name, signed by nobody this process trusts.
  const forged = await startRelay(undefined, untrusted);
  assert.deepEqual(await publish('wss://relay.test:' + forged.port, proxy), { accepted: false, reasons: ['tls failed'] });
  // No TLS at all.
  const plain = net.createServer((socket) => socket.on('error', () => {}).end('HTTP/1.1 101 Switching Protocols\r\n\r\n'));
  closing.push(plain);
  await new Promise((resolve) => plain.listen(0, '127.0.0.1', resolve));
  assert.deepEqual(await publish('wss://relay.test:' + plain.address().port, proxy), { accepted: false, reasons: ['tls failed'] });
  assert.deepEqual([...elsewhere.events, ...forged.events], []);
});

// A relay written by hand, to answer what a real one never should.
async function startRawRelay(respond) {
  const server = tls.createServer({ key: certificate.key, cert: certificate.cert }, (socket) => {
    socket.on('error', () => {});
    let head = '';
    const onData = (chunk) => {
      head += chunk.toString('latin1');
      if (!head.includes('\r\n\r\n')) return;
      socket.off('data', onData);
      const key = /sec-websocket-key: (\S+)/i.exec(head)[1];
      const accept = createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
      respond(socket, accept, head);
    };
    socket.on('data', onData);
  });
  closing.push(server);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return 'wss://relay.test:' + server.address().port;
}

const switching = (accept, extra = '') =>
  'HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n' +
  'Sec-WebSocket-Accept: ' + accept + '\r\n' + extra + '\r\n';
const textFrame = (text, first = 0x81) => {
  const payload = Buffer.from(text, 'utf8');
  assert.ok(payload.length < 126);
  return Buffer.concat([Buffer.from([first, payload.length]), payload]);
};
// The id is in the event the server sent: these relays answer about it
// without reading it, with the id the test built the event with.
const okFor = (event, accepted = true) => JSON.stringify(['OK', event.id, accepted, '']);

test('a handshake that is not the one of WebSocket is refused', async () => {
  const { proxy } = await startProxy();
  const answers = [
    () => 'HTTP/1.1 200 OK\r\nContent-Length: 0\r\n\r\n',
    () => 'HTTP/1.1 403 Forbidden\r\n\r\n',
    (accept) => switching(accept.replace(/^./, (letter) => (letter === 'A' ? 'B' : 'A'))),
    (accept) => switching(accept).replace('Upgrade: websocket\r\n', ''),
    () => 'HTTP/1.1 101 Switching Protocols\r\n' + 'X-Filler: ' + 'x'.repeat(5000) + '\r\n\r\n',
  ];
  for (const [index, answer] of answers.entries()) {
    const url = await startRawRelay((socket, accept) => socket.write(answer(accept)));
    assert.deepEqual(await publish(url, proxy, { timeoutMs: 1000 }), { accepted: false, reasons: ['handshake failed'] }, 'answer ' + index);
  }
});

test('an answer is read whatever the size of the pieces it comes in', async () => {
  const { proxy } = await startProxy();
  const event = sampleReceipt();
  // Everything in one write: the frames come with the end of the handshake.
  const atOnce = await startRawRelay((socket, accept) => {
    socket.write(Buffer.concat([Buffer.from(switching(accept)), textFrame('["NOTICE","hello"]'), textFrame(okFor(event))]));
  });
  assert.deepEqual(await publish(atOnce, proxy, { event }), { accepted: true, reasons: [] });

  // One byte at a time.
  const dripping = await startRawRelay(async (socket, accept) => {
    const bytes = Buffer.concat([Buffer.from(switching(accept, 'X-Relay: slow\r\n')), textFrame(okFor(event))]);
    for (const byte of bytes) {
      socket.write(Buffer.from([byte]));
      await sleep(1);
    }
  });
  assert.deepEqual(await publish(dripping, proxy, { event }), { accepted: true, reasons: [] });
});

test('a ping is answered, and the frames a relay has no reason to send end the conversation', async () => {
  const { proxy } = await startProxy();
  const event = sampleReceipt();
  const pongs = [];
  const pinging = await startRawRelay((socket, accept) => {
    socket.write(switching(accept));
    socket.write(Buffer.from([0x89, 2, 0x68, 0x69]));
    let buffer = Buffer.alloc(0);
    socket.on('data', (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      // The event is some hundreds of bytes: its frame has a two-byte length.
      if (buffer.length < 4) return;
      const eventFrame = 4 + 4 + buffer.readUInt16BE(2);
      if (buffer.length < eventFrame + 8) return;
      const pong = buffer.subarray(eventFrame, eventFrame + 8);
      const mask = pong.subarray(2, 6);
      pongs.push([pong[0], pong[1], Buffer.from([pong[6] ^ mask[0], pong[7] ^ mask[1]]).toString()]);
      socket.write(textFrame(okFor(event)));
    });
  });
  assert.deepEqual(await publish(pinging, proxy, { event }), { accepted: true, reasons: [] });
  // A pong, masked as a client must, with the two bytes of the ping.
  assert.deepEqual(pongs, [[0x8a, 0x82, 'hi']]);

  const frames = {
    'a frame longer than an answer can be': Buffer.from([0x81, 126, 0x10, 0x01]),
    'a length on eight bytes': Buffer.from([0x81, 127, 0, 0, 0, 0, 0, 0, 0, 5]),
    'a masked frame': Buffer.concat([Buffer.from([0x81, 0x80 | 2, 1, 2, 3, 4]), Buffer.from('ab')]),
    'a compressed frame': textFrame(okFor(event), 0xc1),
    'a message in several frames': textFrame(okFor(event), 0x01),
    'a binary frame': textFrame(okFor(event), 0x82),
    'a closing frame': Buffer.from([0x88, 0]),
    'half a frame, then the end': Buffer.from([0x81, 20, 0x5b]),
    'pings without end': Buffer.concat(Array.from({ length: 40 }, () => Buffer.from([0x89, 0]))),
  };
  for (const [name, frame] of Object.entries(frames)) {
    const url = await startRawRelay((socket, accept) => {
      const bytes = Buffer.concat([Buffer.from(switching(accept)), frame]);
      if (name.endsWith('then the end')) socket.end(bytes);
      else socket.write(bytes);
    });
    const startedAt = Date.now();
    assert.deepEqual(await publish(url, proxy, { event, timeoutMs: 2000 }), { accepted: false, reasons: ['no answer'] }, name);
    assert.ok(Date.now() - startedAt < 1500, name + ': waited for the time limit');
  }
  const refusing = await startRawRelay((socket, accept) => socket.write(Buffer.concat([Buffer.from(switching(accept)), textFrame(okFor(event, false))])));
  assert.deepEqual(await publish(refusing, proxy, { event }), { accepted: false, reasons: ['relay refused'] });
});

test('a relay that turns the receipt down because it holds it already counts as having taken it', async () => {
  const { proxy } = await startProxy();
  const event = sampleReceipt();
  const answering = (answer) =>
    startRawRelay((socket, accept) => socket.write(Buffer.concat([Buffer.from(switching(accept)), textFrame(JSON.stringify(answer))])));
  const holding = await answering(['OK', event.id, false, 'duplicate: already have this event']);
  assert.deepEqual(await publish(holding, proxy, { event }), { accepted: true, reasons: [] });
  // Any other refusal stays one, with or without a reason.
  for (const answer of [
    ['OK', event.id, false, 'blocked: duplicate: no'],
    ['OK', event.id, false, 'rate-limited: slow down'],
    ['OK', event.id, false],
    ['OK', event.id, false, ['duplicate:']],
    ['OK', event.id, 'true', ''],
  ]) {
    assert.deepEqual(await publish(await answering(answer), proxy, { event }), { accepted: false, reasons: ['relay refused'] }, JSON.stringify(answer.slice(2)));
  }
});

test('a time limit says what was being waited for', async () => {
  const { proxy } = await startProxy();
  const quiet = (reason) => ({ accepted: false, reasons: ['timeout, waiting for ' + reason] });
  // Takes the connection and says nothing: no TLS.
  const mute = net.createServer((socket) => socket.on('error', () => {}));
  closing.push(mute);
  await new Promise((resolve) => mute.listen(0, '127.0.0.1', resolve));
  assert.deepEqual(await publish('wss://relay.test:' + mute.address().port, proxy, { timeoutMs: 300 }), quiet('TLS'));
  // TLS, then nothing.
  const noHandshake = await startRawRelay(() => {});
  assert.deepEqual(await publish(noHandshake, proxy, { timeoutMs: 300 }), quiet('the handshake'));
  // A relay that takes the event and never says so.
  const noAnswer = await startRawRelay((socket, accept) => socket.write(switching(accept)));
  assert.deepEqual(await publish(noAnswer, proxy, { timeoutMs: 300 }), quiet('the answer'));
});

test('a relay that hangs up late stops nothing', async () => {
  const { proxy } = await startProxy();
  const event = sampleReceipt();
  const sockets = [];
  const url = await startRawRelay((socket, accept) => {
    sockets.push(socket);
    socket.write(Buffer.concat([Buffer.from(switching(accept)), textFrame(okFor(event))]));
  });
  assert.equal((await publish(url, proxy, { event })).accepted, true);
  // An error after the conversation is over must find a listener.
  for (const socket of sockets) socket.destroy(new Error('late'));
  await sleep(100);
});

// --- the tracker ----------------------------------------------------------------------

function trackerOn(url, proxy, options = {}) {
  const state = { now: 1_780_000_000_000, logs: [], paid: false };
  const tracker = new ZapTracker({
    phoenixd: {
      async getIncomingPayment() {
        return { known: true, paid: state.paid, paidAtSeconds: 1_780_000_001 };
      },
    },
    secretKey: RECEIPT_KEY,
    relays: [url],
    proxy,
    log: (entry) => state.logs.push(entry),
    clock: () => state.now,
    ...options,
  });
  const register = (byte = 'aa') =>
    tracker.register({ paymentHash: byte.repeat(32), invoice: 'lnbc-' + byte, zap: zap(), expiresAtMs: state.now + 3_600_000 });
  const advance = async (seconds) => {
    state.now += seconds * 1000;
    await tracker.tick();
  };
  return { tracker, state, register, advance };
}

test('a receipt paid while the proxy is down waits, then leaves through the proxy once it is back', async () => {
  const relay = await startRelay();
  const url = 'wss://localhost:' + relay.port;
  const first = await startProxy();
  await stop(first.server);
  const { tracker, state, register, advance } = trackerOn(url, first.proxy);
  register();
  state.paid = true;
  await advance(2);
  await sleep(100);
  assert.deepEqual(state.logs, [
    { event: 'zap-relay-failed', relay: 'localhost:' + relay.port, reason: 'proxy unreachable' },
    { event: 'zap-receipt', relays: 1, accepted: 0 },
  ]);
  assert.equal(relay.connections, 0, 'the relay was connected to');
  assert.deepEqual(connections, [first.proxy]);
  assert.deepEqual(lookups, []);
  assert.equal(tracker.waiting.length, 1);

  // Not before its time, ten seconds after the first try.
  await advance(9);
  assert.equal(state.logs.length, 2);

  // The proxy is back, at the same address.
  const second = await startProxy({}, first.proxy.port);
  await advance(1);
  assert.deepEqual(state.logs.slice(2), [{ event: 'zap-receipt', relays: 1, accepted: 1, attempt: 2 }]);
  assert.equal(relay.events.length, 1);
  assert.equal(relay.events[0].kind, 9735);
  assert.deepEqual(second.server.requests.map(({ type, host }) => [type, host]), [['name', 'localhost']]);
  assert.deepEqual(lookups, []);
  assert.equal(tracker.waiting.length, 0);
  for (let minute = 0; minute < 30; minute++) await advance(60);
  assert.equal(relay.events.length, 1, 'the receipt was sent again');
});

test('a receipt that never leaves is given up after four tries, and said so', async () => {
  const relay = await startRelay();
  const down = await startProxy();
  await stop(down.server);
  const { tracker, state, register, advance } = trackerOn('wss://localhost:' + relay.port, down.proxy);
  register();
  state.paid = true;
  await advance(2);
  for (let second = 0; second < 1000; second += 5) await advance(5);
  assert.deepEqual(
    state.logs.filter(({ event }) => event !== 'zap-relay-failed'),
    [
      { event: 'zap-receipt', relays: 1, accepted: 0 },
      { event: 'zap-receipt', relays: 1, accepted: 0, attempt: 2 },
      { event: 'zap-receipt', relays: 1, accepted: 0, attempt: 3 },
      { event: 'zap-receipt', relays: 1, accepted: 0, attempt: 4 },
      { event: 'zap-receipt-abandoned', relays: 1, reason: 'no relay took it' },
    ],
  );
  assert.equal(state.logs.filter(({ event }) => event === 'zap-relay-failed').length, 4);
  assert.equal(tracker.waiting.length, 0);
  await sleep(100);
  assert.equal(relay.connections, 0, 'the relay was connected to');
  assert.equal(connections.length, 4);
  for (const connection of connections) assert.deepEqual(connection, down.proxy);
  assert.deepEqual(lookups, []);
  // The logs name the relay and why, and nothing of the zap.
  const said = JSON.stringify(state.logs);
  for (const value of [zap().pubkey, zap().id, 'lnbc-aa']) assert.ok(!said.includes(value));
});

test('the receipts that wait for another try are bounded, the most tried given up first', async () => {
  const published = [];
  const { tracker, state, register, advance } = trackerOn('wss://one.example', null, {
    maxWaiting: 3,
    publish: async (url, event) => {
      published.push(event.id);
      return false;
    },
  });
  state.paid = true;
  for (const byte of ['01', '02', '03']) register(byte);
  await advance(2);
  assert.equal(published.length, 3);
  assert.deepEqual(tracker.waiting.map(({ attempt }) => attempt), [1, 1, 1]);
  const [oldest] = published;

  // A fourth is paid: it is sent, and the oldest of the others is given up.
  register('04');
  await advance(2);
  assert.equal(new Set(published).size, 4);
  assert.equal(tracker.waiting.length, 3);
  assert.ok(!tracker.waiting.some(({ event }) => event.id === oldest), 'the oldest receipt still waits');
  assert.deepEqual(state.logs.filter(({ event }) => event === 'zap-receipt-abandoned'), [
    { event: 'zap-receipt-abandoned', relays: 1, reason: 'too many receipts waiting' },
  ]);
});

test('a relay that takes its time holds back neither the looks at the invoices nor the other receipts', async () => {
  let release;
  const held = new Promise((resolve) => (release = resolve));
  const asked = [];
  const sent = [];
  const state = { now: 0, paid: new Set(['01']) };
  const tracker = new ZapTracker({
    phoenixd: {
      async getIncomingPayment(paymentHash) {
        asked.push(paymentHash.slice(0, 2));
        return { known: true, paid: state.paid.has(paymentHash.slice(0, 2)), paidAtSeconds: 1 };
      },
    },
    secretKey: RECEIPT_KEY,
    relays: ['wss://slow.example', 'wss://fast.example'],
    clock: () => state.now,
    // The slow relay answers nobody until it is released.
    publish: (url, event) => {
      sent.push(url.slice(6, 10) + ' ' + event.tags.find(([name]) => name === 'bolt11')[1]);
      return url.includes('slow') ? held : Promise.resolve(true);
    },
  });
  for (const byte of ['01', '02']) {
    tracker.register({ paymentHash: byte.repeat(32), invoice: 'lnbc-' + byte, zap: zap(), expiresAtMs: 1e9 });
  }
  state.now = 2000;
  const slow = tracker.tick();
  await sleep(20);
  assert.deepEqual(asked, ['01', '02']);
  assert.deepEqual(sent, ['slow lnbc-01', 'fast lnbc-01']);

  // The second invoice is paid while the first receipt still waits.
  state.paid.add('02');
  state.now = 4000;
  const next = tracker.tick();
  await sleep(20);
  assert.deepEqual(asked, ['01', '02', '02']);
  assert.deepEqual(sent.slice(2), ['slow lnbc-02', 'fast lnbc-02']);
  assert.equal(tracker.inFlight, 2);
  release(true);
  await Promise.all([slow, next]);
  assert.equal(tracker.inFlight, 0);
});

test('the receipts in flight are bounded: the ones over the limit wait for a place', async () => {
  let release;
  const held = new Promise((resolve) => (release = resolve));
  const started = new Set();
  const { tracker, state, register } = trackerOn('wss://one.example', null, {
    publish: (url, event) => {
      started.add(event.id);
      return held;
    },
  });
  state.paid = true;
  const bytes = Array.from({ length: 24 }, (unused, index) => (index + 16).toString(16));
  for (const byte of bytes) register(byte);
  const ticks = [];
  // Eight invoices are looked at in a tick.
  for (let second = 0; second < 4; second++) {
    state.now += 2000;
    ticks.push(tracker.tick());
    await sleep(20);
  }
  assert.equal(started.size, 16);
  assert.equal(tracker.inFlight, 16);
  assert.equal(tracker.waiting.length, 8);
  release(true);
  await Promise.all(ticks);
  state.now += 1000;
  await tracker.tick();
  assert.equal(started.size, 24);
  assert.equal(tracker.inFlight, 0);
  assert.equal(tracker.waiting.length, 0);
  assert.deepEqual(state.logs.filter(({ event }) => event !== 'zap-receipt'), []);
});

test('a tracker that stops says how many receipts it leaves unsent, and nothing when it leaves none', async () => {
  let release;
  const held = new Promise((resolve) => (release = resolve));
  const { tracker, state, register, advance } = trackerOn('wss://one.example', null, {
    publish: (url, event) => (event.tags.find(([name]) => name === 'bolt11')[1] === 'lnbc-02' ? held : Promise.resolve(false)),
  });
  tracker.stop();
  assert.deepEqual(state.logs, []);

  // One receipt is turned down and waits for its next try, another is on its way.
  state.paid = true;
  register('01');
  await advance(2);
  register('02');
  state.now += 2000;
  const tick = tracker.tick();
  await sleep(20);
  tracker.stop();
  assert.deepEqual(state.logs, [
    { event: 'zap-receipt', relays: 1, accepted: 0 },
    { event: 'zap-receipts-unsent', waiting: 1, sending: 1 },
  ]);
  release(true);
  await tick;
  // Counts, and nothing of the zaps.
  const said = JSON.stringify(state.logs);
  for (const value of [zap().pubkey, zap().id, 'lnbc-01', 'lnbc-02']) assert.ok(!said.includes(value));
});

// --- the source ------------------------------------------------------------------------

test('the server has one way to a relay, and no means to resolve a name', () => {
  const source = readFileSync(TEMPLATE_PATH, 'utf8');
  const count = (pattern) => (source.match(pattern) ?? []).length;
  // One TCP connection is opened in the whole file, to the proxy, and TLS
  // runs inside a socket that already exists.
  assert.equal(count(/\btcpConnect\(/g), 1);
  assert.match(source, /tcpConnect\(\{ host: proxy\.host, port: proxy\.port, lookup: refuseLookup \}\)/);
  assert.equal(count(/\btlsConnect\(/g), 1);
  assert.match(source, /tlsConnect\(\{\s+socket,\s+servername: host,\s+rejectUnauthorized: true,/);
  // The only other client of the file speaks to phoenixd.
  assert.equal(count(/\bfetch\(/g), 1);
  assert.match(source, /fetch\(this\.baseUrl \+ path,/);
  for (const absent of [/\bWebSocket\(/, /node:dns/, /node:dgram/, /node:https/, /node:http2/, /\brequest\(\{/, /rejectUnauthorized: false/]) {
    assert.doesNotMatch(source, absent);
  }
  assert.deepEqual(
    [...source.matchAll(/^import .* from '(node:[a-z]+)';$/gm)].map((match) => match[1]),
    ['node:crypto', 'node:fs', 'node:http', 'node:net', 'node:tls', 'node:url'],
  );
});
