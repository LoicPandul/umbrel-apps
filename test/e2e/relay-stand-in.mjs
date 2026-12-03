// A local Nostr relay for the end-to-end runs, over TLS with a certificate
// made for the run. It prints one line for each connection and each event it
// is sent, and accepts every event. Nothing leaves the machine.
//
// Usage: node relay-stand-in.mjs <key.pem> <cert.pem>

import { readFileSync } from 'node:fs';
import { createServer } from 'node:https';

import { attachRelay } from '../helpers/relay.mjs';

const [keyPath, certPath] = process.argv.slice(2);
const say = (entry) => console.log(JSON.stringify(entry));

const server = createServer({ key: readFileSync(keyPath), cert: readFileSync(certPath) }, (request, response) => {
  response.writeHead(404).end();
});
server.on('upgrade', () => say({ connection: true }));
attachRelay(server, {
  answer: (event) => {
    say({ event });
    return [['OK', event.id, true, '']];
  },
});
server.listen(8443, '0.0.0.0', () => say({ listening: 8443 }));
