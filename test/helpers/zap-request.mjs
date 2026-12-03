// Builds signed zap requests (NIP-57 appendix A) with throwaway keys.

import { nostrEventId, schnorrPublicKey, schnorrSign } from './load-server.mjs';

// Keys used by the tests only: they hold nothing.
export const PAYER_KEY = Buffer.alloc(32, 0x11);
export const RECEIPT_KEY = Buffer.alloc(32, 0x22);
export const RECIPIENT = 'ab'.repeat(32);
export const ZAPPED_EVENT = 'cd'.repeat(32);

export function publicKeyOf(secretKey) {
  return schnorrPublicKey(secretKey).toString('hex');
}

export function signEvent(secretKey, { kind, tags, content = '', createdAt = 1_780_000_000 }) {
  const event = { pubkey: publicKeyOf(secretKey), created_at: createdAt, kind, tags, content };
  event.id = nostrEventId(event);
  event.sig = schnorrSign(secretKey, Buffer.from(event.id, 'hex')).toString('hex');
  return event;
}

// A valid zap request; `tags` replaces the default ones, `extraTags` adds to
// them, and `change` edits the event after it was signed.
export function zapRequest({
  amountMsat = 21_000,
  relays = ['wss://relay.example'],
  tags,
  extraTags = [],
  content = '',
  secretKey = PAYER_KEY,
  kind = 9734,
  change = null,
} = {}) {
  const event = signEvent(secretKey, {
    kind,
    content,
    tags: tags ?? [
      ['relays', ...relays],
      ['amount', String(amountMsat)],
      ['p', RECIPIENT],
      ['e', ZAPPED_EVENT],
      ...extraTags,
    ],
  });
  if (change) change(event);
  return event;
}
