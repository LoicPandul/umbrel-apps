// Runs inside a container of test/e2e/tor.sh, next to the Tor of the app.
//
//   node tor-probe.mjs reach <proxy> <relay>...   each relay is reached through
//       the proxy with the code of the LNURL server, and sent nothing
//   node tor-probe.mjs socks <address> <port>     what the SOCKS port answers
//       to a greeting, then to a request that carries an address
//   node tor-probe.mjs port <address> <port>      whether a port is open
//
// Prints one line of JSON.

import { connect } from 'node:net';

const [mode, ...rest] = process.argv.slice(2);
const say = (value) => console.log(JSON.stringify(value));

// Sends bytes and resolves to what comes back within the time limit: a
// buffer, possibly empty when the other side hangs up or stays silent.
function exchange(socket, bytes, timeoutMs = 4000) {
  return new Promise((resolve) => {
    let received = Buffer.alloc(0);
    const done = () => resolve(received);
    const timer = setTimeout(done, timeoutMs);
    socket.on('data', (chunk) => {
      received = Buffer.concat([received, chunk]);
      clearTimeout(timer);
      setTimeout(done, 300);
    });
    socket.on('close', done);
    socket.on('error', done);
    socket.write(bytes);
  });
}

function open(host, port) {
  return new Promise((resolve) => {
    const socket = connect({ host, port: Number(port), timeout: 4000 });
    socket.on('connect', () => resolve({ socket }));
    socket.on('timeout', () => resolve({ error: 'timeout' }));
    socket.on('error', (error) => resolve({ error: error.code }));
  });
}

if (mode === 'reach') {
  const { parseProxy, reachRelay } = await import('/app/lnurl-server.mjs');
  const [proxyText, ...relays] = rest;
  const proxy = parseProxy(proxyText);
  const results = [];
  for (const relay of relays) {
    // A relay may turn an exit away: three tries, each on a new circuit.
    let result;
    for (let attempt = 1; attempt <= 3; attempt++) {
      const startedAt = Date.now();
      result = { relay, attempt, ...(await reachRelay(relay, { proxy, timeoutMs: 30_000 })), ms: Date.now() - startedAt };
      if (result.reached) break;
    }
    results.push(result);
  }
  say(results);
} else if (mode === 'socks') {
  const [host, port] = rest;
  const { socket, error } = await open(host, port);
  if (error) {
    say({ open: false, error });
  } else {
    const greeting = await exchange(socket, Buffer.from([5, 1, 0]));
    let address = null;
    if (greeting.length === 2 && greeting[1] === 0) {
      // CONNECT to 192.0.2.1:443 (RFC 5737, reserved for documentation), as
      // an address: what a client that resolved a name by itself would send.
      address = (await exchange(socket, Buffer.from([5, 1, 0, 1, 192, 0, 2, 1, 1, 187]))).toString('hex');
    }
    socket.destroy();
    say({ open: true, greeting: greeting.toString('hex'), address });
  }
} else if (mode === 'port') {
  const [host, port] = rest;
  const { socket, error } = await open(host, port);
  socket?.destroy();
  say(error ? { open: false, error } : { open: true });
} else {
  console.error('unknown mode');
  process.exit(2);
}
