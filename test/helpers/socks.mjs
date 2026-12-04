// A SOCKS5 proxy (RFC 1928) reduced to what the LNURL server asks of Tor: the
// CONNECT command, with or without a name and a password (RFC 1929), which
// like Tor it takes whatever they are, and a record of every request, to
// tell a name the proxy was asked to resolve from an address resolved
// somewhere else. No dependency, so that it also runs alone in a container.

import { connect, createServer } from 'node:net';
import { pathToFileURL } from 'node:url';

const TYPES = { 1: 'ipv4', 3: 'name', 4: 'ipv6' };
const REPLY_GRANTED = 0;
const REPLY_NOT_ALLOWED = 2;
const REPLY_HOST_UNREACHABLE = 4;

// Reads one request out of what a client has sent so far. Null when more
// bytes are needed, false when it is not SOCKS5.
function readRequest(buffer) {
  if (buffer.length < 4) return null;
  if (buffer[0] !== 5 || buffer[1] !== 1) return false;
  const type = TYPES[buffer[3]];
  if (type === undefined) return false;
  let host;
  let offset;
  if (type === 'ipv4') {
    if (buffer.length < 10) return null;
    host = [...buffer.subarray(4, 8)].join('.');
    offset = 8;
  } else if (type === 'ipv6') {
    if (buffer.length < 22) return null;
    host = buffer.subarray(4, 20).toString('hex').replace(/(.{4})(?=.)/g, '$1:');
    offset = 20;
  } else {
    if (buffer.length < 5 || buffer.length < 7 + buffer[4]) return null;
    host = buffer.subarray(5, 5 + buffer[4]).toString('latin1');
    offset = 5 + buffer[4];
  }
  return { type, host, port: buffer.readUInt16BE(offset) };
}

const reply = (code) => Buffer.from([5, code, 0, 1, 0, 0, 0, 0, 0, 0]);

// `route(request)` says where a request really goes ({ host, port }), or
// null to refuse it. `greet` replaces the answer to the first message of a
// client; `password` set to false makes the proxy one that never asks for
// a name and a password; `silent` takes connections and never answers. The
// server returned keeps the requests in `requests`, each with the name the
// client gave if any, and counts its clients in `clients`.
export function createSocksProxy({
  route = ({ host, port }) => ({ host, port }),
  greet = null,
  password = true,
  silent = false,
  log = () => {},
} = {}) {
  const server = createServer((client) => {
    server.clients += 1;
    client.on('error', () => {});
    if (silent) return;
    let buffer = Buffer.alloc(0);
    let greeted = false;
    let named = false;
    let user = null;
    const onData = (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      if (!greeted) {
        if (buffer.length < 2 || buffer.length < 2 + buffer[1]) return;
        const methods = buffer.subarray(2, 2 + buffer[1]);
        buffer = buffer.subarray(2 + buffer[1]);
        greeted = true;
        // Like Tor: a name and a password whenever the client offers them.
        named = greet === null && password && methods.includes(2);
        client.write(greet ?? Buffer.from([5, named ? 2 : 0]));
      }
      if (named && user === null) {
        if (buffer.length < 2 || buffer.length < 3 + buffer[1] || buffer.length < 3 + buffer[1] + buffer[2 + buffer[1]]) return;
        user = buffer.subarray(2, 2 + buffer[1]).toString('latin1');
        buffer = buffer.subarray(3 + buffer[1] + buffer[2 + buffer[1]]);
        client.write(Buffer.from([1, 0]));
      }
      const request = readRequest(buffer);
      if (request === null) return;
      client.off('data', onData);
      if (request === false) {
        client.destroy();
        return;
      }
      if (user !== null) request.user = user;
      request.from = client.remoteAddress;
      server.requests.push(request);
      log({ socks: request });
      const target = route(request);
      if (target === null) {
        client.end(reply(REPLY_NOT_ALLOWED));
        return;
      }
      const upstream = connect(target);
      let connected = false;
      upstream.on('error', () => {
        if (connected) client.destroy();
        else client.end(reply(REPLY_HOST_UNREACHABLE));
      });
      upstream.once('connect', () => {
        connected = true;
        client.write(reply(REPLY_GRANTED));
        client.pipe(upstream);
        upstream.pipe(client);
      });
      client.on('close', () => upstream.destroy());
      upstream.on('close', () => client.destroy());
    };
    client.on('data', onData);
  });
  server.requests = [];
  server.clients = 0;
  return server;
}

// Alone in a container: listens on every interface, resolves the names it is
// given with the resolver of its own container, and prints each request.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const port = Number(process.env.PORT ?? 9050);
  const server = createSocksProxy({ log: (entry) => console.log(JSON.stringify(entry)) });
  server.listen(port, '0.0.0.0', () => console.log(JSON.stringify({ listening: port })));
  for (const signal of ['SIGTERM', 'SIGINT']) process.on(signal, () => process.exit(0));
}
