import assert from 'node:assert/strict';
import { test } from 'node:test';

import { assertInvoiceMatches, decodeInvoice, sha256Hex } from './helpers/load-server.mjs';

// Examples from BOLT 11 ("Payment Encoding"), section "Examples".
const PAYMENT_HASH = '0001020304050607080900010203040506070809000102030405060708090102';
const LIST_OF_THINGS =
  'One piece of chocolate cake, one icecream cone, one pickle, one slice of swiss cheese, ' +
  'one slice of salami, one lollypop, one piece of cherry pie, one sausage, one cupcake, ' +
  'and one slice of watermelon';

const DONATION =
  'lnbc1pvjluezsp5zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zygspp5qqqsyqcyq5rqwzqfqqqsyqcyq5rqwzqfqqqsyqcyq5rqwzqfqypqdpl2pkx2ctnv5sxxmmwwd5kgetjypeh2ursdae8g6twvus8g6rfwvs8qun0dfjkxaq9qrsgq357wnc5r2ueh7ck6q93dj32dlqnls087fxdwk8qakdyafkq3yap9us6v52vjjsrvywa6rt52cm9r9zqt8r2t7mlcwspyetp5h2tztugp9lfyql';
const COFFEE =
  'lnbc2500u1pvjluezsp5zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zygspp5qqqsyqcyq5rqwzqfqqqsyqcyq5rqwzqfqqqsyqcyq5rqwzqfqypqdq5xysxxatsyp3k7enxv4jsxqzpu9qrsgquk0rl77nj30yxdy8j9vdx85fkpmdla2087ne0xh8nhedh8w27kyke0lp53ut353s06fv3qfegext0eh0ymjpf39tuven09sam30g4vgpfna3rh';
const HASHED =
  'lnbc20m1pvjluezsp5zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zygspp5qqqsyqcyq5rqwzqfqqqsyqcyq5rqwzqfqqqsyqcyq5rqwzqfqypqhp58yjmdan79s6qqdhdzgynm4zwqd5d7xmw5fk98klysy043l2ahrqs9qrsgq7ea976txfraylvgzuxs8kgcw23ezlrszfnh8r6qtfpr6cxga50aj6txm9rxrydzd06dfeawfk6swupvz4erwnyutnjq7x39ymw6j38gp7ynn44';
const HASHED_TESTNET =
  'lntb20m1pvjluezsp5zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zygshp58yjmdan79s6qqdhdzgynm4zwqd5d7xmw5fk98klysy043l2ahrqspp5qqqsyqcyq5rqwzqfqqqsyqcyq5rqwzqfqqqsyqcyq5rqwzqfqypqfpp3x9et2e20v6pu37c5d9vax37wxq72un989qrsgqdj545axuxtnfemtpwkc45hx9d2ft7x04mt8q7y6t0k2dge9e7h8kpy9p34ytyslj3yu569aalz2xdk8xkd7ltxqld94u8h2esmsmacgpghe9k8';
const PICO =
  'lnbc9678785340p1pwmna7lpp5gc3xfm08u9qy06djf8dfflhugl6p7lgza6dsjxq454gxhj9t7a0sd8dgfkx7cmtwd68yetpd5s9xar0wfjn5gpc8qhrsdfq24f5ggrxdaezqsnvda3kkum5wfjkzmfqf3jkgem9wgsyuctwdus9xgrcyqcjcgpzgfskx6eqf9hzqnteypzxz7fzypfhg6trddjhygrcyqezcgpzfysywmm5ypxxjemgw3hxjmn8yptk7untd9hxwg3q2d6xjcmtv4ezq7pqxgsxzmnyyqcjqmt0wfjjq6t5v4khxsp5zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zygsxqyjw5qcqp2rzjq0gxwkzc8w6323m55m4jyxcjwmy7stt9hwkwe2qxmy8zpsgg7jcuwz87fcqqeuqqqyqqqqlgqqqqn3qq9q9qrsgqrvgkpnmps664wgkp43l22qsgdw4ve24aca4nymnxddlnp8vh9v2sdxlu5ywdxefsfvm0fq3sesf08uf6q9a2ke0hc9j6z6wlxg5z5kqpu2v9wz';
const UPPERCASE =
  'LNBC25M1PVJLUEZPP5QQQSYQCYQ5RQWZQFQQQSYQCYQ5RQWZQFQQQSYQCYQ5RQWZQFQYPQDQ5VDHKVEN9V5SXYETPDEESSP5ZYG3ZYG3ZYG3ZYG3ZYG3ZYG3ZYG3ZYG3ZYG3ZYG3ZYG3ZYG3ZYGS9Q5SQQQQQQQQQQQQQQQQSGQ2A25DXL5HRNTDTN6ZVYDT7D66HYZSYHQS4WDYNAVYS42XGL6SGX9C4G7ME86A27T07MDTFRY458RTJR0V92CNMSWPSJSCGT2VCSE3SGPZ3UAPA';

const BAD_CHECKSUM =
  'lnbc2500u1pvjluezpp5qqqsyqcyq5rqwzqfqqqsyqcyq5rqwzqfqqqsyqcyq5rqwzqfqypqdpquwpc4curk03c9wlrswe78q4eyqc7d8d0xqzpuyk0sg5g70me25alkluzd2x62aysf2pyy8edtjeevuv4p2d5p76r4zkmneet7uvyakky2zr4cusd45tftc9c5fh0nnqpnl2jfll544esqchsrnt';
const NO_SEPARATOR =
  'pvjluezpp5qqqsyqcyq5rqwzqfqqqsyqcyq5rqwzqfqqqsyqcyq5rqwzqfqypqdpquwpc4curk03c9wlrswe78q4eyqc7d8d0xqzpuyk0sg5g70me25alkluzd2x62aysf2pyy8edtjeevuv4p2d5p76r4zkmneet7uvyakky2zr4cusd45tftc9c5fh0nnqpnl2jfll544esqchsrny';
const MIXED_CASE =
  'LNBC2500u1pvjluezpp5qqqsyqcyq5rqwzqfqqqsyqcyq5rqwzqfqqqsyqcyq5rqwzqfqypqdpquwpc4curk03c9wlrswe78q4eyqc7d8d0xqzpuyk0sg5g70me25alkluzd2x62aysf2pyy8edtjeevuv4p2d5p76r4zkmneet7uvyakky2zr4cusd45tftc9c5fh0nnqpnl2jfll544esqchsrny';
const TOO_SHORT =
  'lnbc1pvjluezpp5qqqsyqcyq5rqwzqfqqqsyqcyq5rqwzqfqqqsyqcyq5rqwzqfqypqdpl2pkx2ctnv5sxxmmwwd5kgetjypeh2ursdae8g6na6hlh';
const BAD_MULTIPLIER =
  'lnbc2500x1pvjluezpp5qqqsyqcyq5rqwzqfqqqsyqcyq5rqwzqfqqqsyqcyq5rqwzqfqypqdq5xysxxatsyp3k7enxv4jsxqzpusp5zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zygs9qrsgqrrzc4cvfue4zp3hggxp47ag7xnrlr8vgcmkjxk3j5jqethnumgkpqp23z9jclu3v0a7e0aruz366e9wqdykw6dxhdzcjjhldxq0w6wgqcnu43j';
const SUB_MILLISATOSHI =
  'lnbc2500000001p1pvjluezpp5qqqsyqcyq5rqwzqfqqqsyqcyq5rqwzqfqqqsyqcyq5rqwzqfqypqdq5xysxxatsyp3k7enxv4jsxqzpusp5zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zygs9qrsgq0lzc236j96a95uv0m3umg28gclm5lqxtqqwk32uuk4k6673k6n5kfvx3d2h8s295fad45fdhmusm8sjudfhlf6dcsxmfvkeywmjdkxcp99202x';

test('decodes an amountless invoice with a description', () => {
  const invoice = decodeInvoice(DONATION);
  assert.equal(invoice.network, 'bc');
  assert.equal(invoice.amountMsat, null);
  assert.equal(invoice.timestamp, 1496314658);
  assert.equal(invoice.paymentHash, PAYMENT_HASH);
  assert.equal(invoice.description, 'Please consider supporting this project');
  assert.equal(invoice.descriptionHash, null);
  assert.equal(invoice.expirySeconds, 3600);
});

test('decodes the amount and the expiry', () => {
  const invoice = decodeInvoice(COFFEE);
  assert.equal(invoice.amountMsat, 250_000_000n);
  assert.equal(invoice.description, '1 cup coffee');
  assert.equal(invoice.expirySeconds, 60);
});

test('decodes a description hash', () => {
  const invoice = decodeInvoice(HASHED);
  assert.equal(invoice.amountMsat, 2_000_000_000n);
  assert.equal(invoice.description, null);
  assert.equal(
    invoice.descriptionHash,
    '3925b6f67e2c340036ed12093dd44e0368df1b6ea26c53dbe4811f58fd5db8c1',
  );
  assert.equal(invoice.descriptionHash, sha256Hex(LIST_OF_THINGS));
  assert.equal(invoice.paymentHash, PAYMENT_HASH);
});

test('decodes a testnet invoice whatever the order of its fields', () => {
  const invoice = decodeInvoice(HASHED_TESTNET);
  assert.equal(invoice.network, 'tb');
  assert.equal(invoice.amountMsat, 2_000_000_000n);
  assert.equal(invoice.descriptionHash, sha256Hex(LIST_OF_THINGS));
  assert.equal(invoice.paymentHash, PAYMENT_HASH);
});

test('decodes an amount expressed in pico-bitcoin', () => {
  const invoice = decodeInvoice(PICO);
  assert.equal(invoice.amountMsat, 967_878_534n);
  assert.equal(invoice.expirySeconds, 604_800);
});

test('accepts an all-uppercase invoice', () => {
  assert.equal(decodeInvoice(UPPERCASE).amountMsat, 2_500_000_000n);
});

test('rejects malformed invoices', () => {
  assert.throws(() => decodeInvoice(BAD_CHECKSUM), /checksum/);
  assert.throws(() => decodeInvoice(NO_SEPARATOR));
  assert.throws(() => decodeInvoice(MIXED_CASE), /mixed-case/);
  assert.throws(() => decodeInvoice(TOO_SHORT), /too short/);
  assert.throws(() => decodeInvoice(BAD_MULTIPLIER), /not a lightning invoice/);
  assert.throws(() => decodeInvoice(SUB_MILLISATOSHI), /amount/);
  assert.throws(() => decodeInvoice(''), /separator/);
  assert.throws(() => decodeInvoice(undefined), /string/);
});

test('assertInvoiceMatches accepts the invoice that was asked for', () => {
  const decoded = assertInvoiceMatches(HASHED, {
    networks: ['bc'],
    amountMsat: 2_000_000_000n,
    metadata: LIST_OF_THINGS,
  });
  assert.equal(decoded.paymentHash, PAYMENT_HASH);
});

test('assertInvoiceMatches refuses another network, amount or description', () => {
  const expected = { networks: ['bc'], amountMsat: 2_000_000_000n, metadata: LIST_OF_THINGS };
  assert.throws(() => assertInvoiceMatches(HASHED_TESTNET, expected), /network/);
  assert.throws(
    () => assertInvoiceMatches(HASHED, { ...expected, amountMsat: 2_000_000_001n }),
    /amount/,
  );
  assert.throws(
    () => assertInvoiceMatches(HASHED, { ...expected, metadata: `${LIST_OF_THINGS}.` }),
    /description hash/,
  );
  // An invoice that carries a plain description instead of a hash is refused.
  assert.throws(
    () => assertInvoiceMatches(COFFEE, { ...expected, amountMsat: 250_000_000n }),
    /description hash/,
  );
  // An amountless invoice is refused too.
  assert.throws(() => assertInvoiceMatches(DONATION, expected), /amount/);
});
