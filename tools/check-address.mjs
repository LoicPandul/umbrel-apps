#!/usr/bin/env node
// Checks a live Lightning address from the outside, the way a wallet uses it:
// LUD-16 lookup, LUD-06 callback, then the invoice against what was asked.
// It requests an invoice for the minimum amount and never pays it.
//
// Usage: node tools/check-address.mjs name@domain.tld [amount-in-sat]

import { pathToFileURL } from 'node:url';

import { decodeInvoice, sha256Hex } from '../test/helpers/load-server.mjs';

const TIMEOUT_MS = 15_000;

async function getJson(url, fetchImpl) {
  const response = await fetchImpl(url, { signal: AbortSignal.timeout(TIMEOUT_MS) });
  let body;
  try {
    body = await response.json();
  } catch {
    throw new Error(url + ' did not answer JSON (HTTP ' + response.status + ')');
  }
  if (body?.status === 'ERROR') throw new Error(url + ' answered an error: ' + body.reason);
  return body;
}

// Returns the list of facts checked; throws on the first one that fails.
export async function checkAddress(address, { amountSat, network = 'bc', fetchImpl = fetch } = {}) {
  const match = /^([a-z0-9._-]+)@([a-z0-9.-]+)$/.exec(address);
  if (!match) throw new Error('"' + address + '" is not a Lightning address');
  const [, username, domain] = match;
  const facts = [];

  const lookupUrl = 'https://' + domain + '/.well-known/lnurlp/' + username;
  const lookup = await getJson(lookupUrl, fetchImpl);
  if (lookup.tag !== 'payRequest') throw new Error('lookup: tag is not "payRequest"');
  if (typeof lookup.metadata !== 'string') throw new Error('lookup: metadata is not a string');
  const metadata = JSON.parse(lookup.metadata);
  if (!metadata.some(([type]) => type === 'text/plain')) {
    throw new Error('lookup: metadata has no text/plain entry');
  }
  const identifier = metadata.find(([type]) => type === 'text/identifier' || type === 'text/email');
  if (identifier?.[1] !== address) throw new Error('lookup: metadata does not name ' + address);
  const { minSendable, maxSendable } = lookup;
  if (!(Number.isInteger(minSendable) && minSendable >= 1 && minSendable <= maxSendable)) {
    throw new Error('lookup: minSendable and maxSendable are not coherent');
  }
  const callback = new URL(lookup.callback);
  if (callback.protocol !== 'https:') throw new Error('lookup: callback is not https');
  facts.push('lookup ' + lookupUrl + ' is a valid pay request');
  facts.push('amounts from ' + minSendable / 1000 + ' to ' + maxSendable / 1000 + ' sat');
  facts.push('callback ' + callback.origin + callback.pathname);

  const amountMsat = amountSat === undefined ? Math.ceil(minSendable / 1000) * 1000 : amountSat * 1000;
  if (amountMsat < minSendable || amountMsat > maxSendable) {
    throw new Error('the amount is outside the range the address accepts');
  }
  callback.searchParams.set('amount', String(amountMsat));
  const answer = await getJson(callback.href, fetchImpl);
  if (typeof answer.pr !== 'string') throw new Error('callback: no invoice in the answer');

  const invoice = decodeInvoice(answer.pr);
  if (invoice.network !== network) {
    throw new Error('invoice: network is "' + invoice.network + '", expected "' + network + '"');
  }
  if (invoice.amountMsat !== BigInt(amountMsat)) throw new Error('invoice: wrong amount');
  if (invoice.descriptionHash !== sha256Hex(lookup.metadata)) {
    throw new Error('invoice: description hash is not the hash of the metadata');
  }
  if (invoice.timestamp + invoice.expirySeconds <= Date.now() / 1000) {
    throw new Error('invoice: already expired');
  }
  facts.push('invoice for ' + amountMsat / 1000 + ' sat on "' + invoice.network + '", valid ' + invoice.expirySeconds + ' s');
  facts.push('invoice commits to the metadata of the lookup');
  return facts;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [address, amount] = process.argv.slice(2);
  if (!address) {
    console.error('Usage: node tools/check-address.mjs name@domain.tld [amount-in-sat]');
    process.exit(2);
  }
  try {
    const facts = await checkAddress(address, { amountSat: amount === undefined ? undefined : Number(amount) });
    for (const fact of facts) console.log('ok - ' + fact);
    console.log(address + ' works.');
  } catch (error) {
    console.error('FAILED - ' + error.message);
    process.exit(1);
  }
}
