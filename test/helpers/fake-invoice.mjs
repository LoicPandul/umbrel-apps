// Builds syntactically valid BOLT11 invoices for tests. The signature is made
// of zeroes: nothing here can be paid.

import { createHash } from 'node:crypto';

const CHARSET = 'qpzry9x8gf2tvdw0s3jn54khce6mua7l';
const GENERATORS = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3];

function polymod(values) {
  let chk = 1;
  for (const value of values) {
    const top = chk >>> 25;
    chk = ((chk & 0x1ffffff) << 5) ^ value;
    for (let i = 0; i < 5; i++) {
      if ((top >>> i) & 1) chk ^= GENERATORS[i];
    }
  }
  return chk >>> 0;
}

function expandHrp(hrp) {
  return [...[...hrp].map((c) => c.charCodeAt(0) >>> 5), 0, ...[...hrp].map((c) => c.charCodeAt(0) & 31)];
}

function bytesToWords(bytes) {
  const words = [];
  let acc = 0;
  let bits = 0;
  for (const byte of bytes) {
    acc = (acc << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      words.push((acc >>> bits) & 31);
    }
    acc &= (1 << bits) - 1;
  }
  if (bits > 0) words.push((acc << (5 - bits)) & 31);
  return words;
}

function intToWords(value, length) {
  const words = [];
  for (let i = length - 1; i >= 0; i--) words.push(Math.floor(value / 32 ** i) % 32);
  return words;
}

function tagged(tag, words) {
  return [tag, words.length >>> 5, words.length & 31, ...words];
}

// `amountSat` in whole satoshis, encoded with the "n" multiplier (0.1 sat).
// Stamped with the current time unless told otherwise, as phoenixd does.
export function fakeInvoice({
  network = 'bc',
  amountSat,
  descriptionHash,
  description,
  expirySeconds,
  timestamp = Math.floor(Date.now() / 1000),
  paymentHash = true,
}) {
  const hrp = 'ln' + network + (amountSat === undefined ? '' : String(BigInt(amountSat) * 10n) + 'n');
  const data = [...intToWords(timestamp, 7)];
  // `true` gives every invoice the same payment hash; 64 hex digits give that one.
  const hash =
    typeof paymentHash === 'string'
      ? Buffer.from(paymentHash, 'hex')
      : createHash('sha256').update('payment').digest();
  if (paymentHash) data.push(...tagged(1, bytesToWords(hash)));
  if (descriptionHash) data.push(...tagged(23, bytesToWords(Buffer.from(descriptionHash, 'hex'))));
  if (description !== undefined) data.push(...tagged(13, bytesToWords(Buffer.from(description, 'utf8'))));
  if (expirySeconds !== undefined) data.push(...tagged(6, intToWords(expirySeconds, 4)));
  data.push(...new Array(104).fill(0));

  const checksum = polymod([...expandHrp(hrp), ...data, 0, 0, 0, 0, 0, 0]) ^ 1;
  for (let i = 0; i < 6; i++) data.push((checksum >>> (5 * (5 - i))) & 31);
  return hrp + '1' + data.map((word) => CHARSET[word]).join('');
}
