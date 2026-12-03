// A Nostr relay reduced to what a zap receipt needs: it takes WebSocket
// connections on an HTTP or HTTPS server, keeps every event it is sent and
// answers each one. No dependency, so that it also runs alone in a container.

import { createHash } from 'node:crypto';

const WEBSOCKET_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const OPCODE_TEXT = 1;
const OPCODE_CLOSE = 8;

function encodeFrame(opcode, payload) {
  let header;
  if (payload.length < 126) {
    header = Buffer.from([0x80 | opcode, payload.length]);
  } else if (payload.length < 65_536) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | opcode;
    header[1] = 126;
    header.writeUInt16BE(payload.length, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | opcode;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(payload.length), 2);
  }
  return Buffer.concat([header, payload]);
}

// Reads one frame sent by a client (always masked), or null if `buffer` does
// not hold a whole one yet.
function decodeFrame(buffer) {
  if (buffer.length < 2) return null;
  let length = buffer[1] & 0x7f;
  let offset = 2;
  if (length === 126) {
    if (buffer.length < 4) return null;
    length = buffer.readUInt16BE(2);
    offset = 4;
  } else if (length === 127) {
    if (buffer.length < 10) return null;
    length = Number(buffer.readBigUInt64BE(2));
    offset = 10;
  }
  const masked = (buffer[1] & 0x80) !== 0;
  const end = offset + (masked ? 4 : 0) + length;
  if (buffer.length < end) return null;
  const payload = Buffer.from(buffer.subarray(end - length, end));
  if (masked) {
    const mask = buffer.subarray(offset, offset + 4);
    for (let index = 0; index < payload.length; index++) payload[index] ^= mask[index % 4];
  }
  return { opcode: buffer[0] & 0x0f, payload, size: end };
}

// `answer(event)` returns the messages to send back for an event, as an
// array of JSON values; `greeting` is sent as soon as a client connects.
// Returns the list the received events are pushed to.
export function attachRelay(
  server,
  { answer = (event) => [['OK', event.id, true, '']], greeting = [] } = {},
) {
  const events = [];
  server.on('upgrade', (request, socket) => {
    const accept = createHash('sha1')
      .update(request.headers['sec-websocket-key'] + WEBSOCKET_GUID)
      .digest('base64');
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\n' +
        'Upgrade: websocket\r\n' +
        'Connection: Upgrade\r\n' +
        'Sec-WebSocket-Accept: ' + accept + '\r\n\r\n',
    );
    const say = (message) => {
      const text = typeof message === 'string' ? message : JSON.stringify(message);
      socket.write(encodeFrame(OPCODE_TEXT, Buffer.from(text, 'utf8')));
    };
    for (const message of greeting) say(message);

    let buffer = Buffer.alloc(0);
    socket.on('error', () => {});
    socket.on('data', (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      for (let frame = decodeFrame(buffer); frame !== null; frame = decodeFrame(buffer)) {
        buffer = buffer.subarray(frame.size);
        if (frame.opcode === OPCODE_CLOSE) {
          socket.end(encodeFrame(OPCODE_CLOSE, Buffer.alloc(0)));
          return;
        }
        if (frame.opcode !== OPCODE_TEXT) continue;
        const message = JSON.parse(frame.payload.toString('utf8'));
        if (!Array.isArray(message) || message[0] !== 'EVENT') continue;
        events.push(message[1]);
        for (const reply of answer(message[1])) say(reply);
      }
    });
  });
  return events;
}
