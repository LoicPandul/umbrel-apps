// Takes the place of the tunnel connector in the end-to-end run, at the same
// address on the same network: carries each request to the LNURL server over
// kept-alive connections and names the client in a header, the way the
// connector does. Nothing leaves the machine.
//
// Usage: node tunnel-stand-in.mjs <lnurl-server-url>

import { Agent, createServer, request } from 'node:http';

const [target] = process.argv.slice(2);
const agent = new Agent({ keepAlive: true });

createServer((incoming, outgoing) => {
  const headers = {
    ...incoming.headers,
    // Overwritten, never passed on: the client does not choose its address.
    'cf-connecting-ip': incoming.socket.remoteAddress.replace(/^::ffff:/, ''),
  };
  const upstream = request(target + incoming.url, { method: incoming.method, headers, agent }, (answer) => {
    outgoing.writeHead(answer.statusCode, answer.headers);
    answer.pipe(outgoing);
  });
  upstream.on('error', () => {
    if (!outgoing.headersSent) outgoing.writeHead(502);
    outgoing.end();
  });
  incoming.pipe(upstream);
}).listen(8080, '0.0.0.0');
