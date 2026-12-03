import assert from 'node:assert/strict';
import { test } from 'node:test';

import { RateLimiter, TokenBucket, clientKey } from './helpers/load-server.mjs';

function fakeClock(start = 1_000_000) {
  let now = start;
  const clock = () => now;
  clock.advance = (ms) => {
    now += ms;
  };
  return clock;
}

test('a bucket empties, then refills at its rate', () => {
  const bucket = new TokenBucket({ capacity: 2, refillPerSecond: 1, now: 0 });
  assert.equal(bucket.take(0), true);
  assert.equal(bucket.take(0), true);
  assert.equal(bucket.take(0), false);
  assert.equal(bucket.retryAfter(), 1);
  assert.equal(bucket.take(500), false);
  assert.equal(bucket.take(1000), true);
  assert.equal(bucket.take(1000), false);
});

test('a bucket never holds more than its capacity', () => {
  const bucket = new TokenBucket({ capacity: 2, refillPerSecond: 1, now: 0 });
  assert.equal(bucket.take(3_600_000), true);
  assert.equal(bucket.take(3_600_000), true);
  assert.equal(bucket.take(3_600_000), false);
});

test('a bucket is not refilled by a clock that goes backwards', () => {
  const bucket = new TokenBucket({ capacity: 1, refillPerSecond: 1, now: 10_000 });
  assert.equal(bucket.take(10_000), true);
  assert.equal(bucket.take(0), false);
});

test('each client has its own budget', () => {
  const clock = fakeClock();
  const limiter = new RateLimiter({
    perClient: { capacity: 2, refillPerSecond: 0.1 },
    global: { capacity: 100, refillPerSecond: 1 },
    clock,
  });
  assert.deepEqual(limiter.check('a'), { allowed: true });
  assert.deepEqual(limiter.check('a'), { allowed: true });
  assert.deepEqual(limiter.check('a'), { allowed: false, scope: 'client', retryAfter: 10 });
  assert.deepEqual(limiter.check('b'), { allowed: true });
  clock.advance(10_000);
  assert.deepEqual(limiter.check('a'), { allowed: true });
});

test('the shared budget caps everyone together', () => {
  const clock = fakeClock();
  const limiter = new RateLimiter({
    perClient: { capacity: 5, refillPerSecond: 1 },
    global: { capacity: 3, refillPerSecond: 0.5 },
    clock,
  });
  assert.equal(limiter.check('a').allowed, true);
  assert.equal(limiter.check('b').allowed, true);
  assert.equal(limiter.check('c').allowed, true);
  assert.deepEqual(limiter.check('d'), { allowed: false, scope: 'global', retryAfter: 2 });
  clock.advance(2_000);
  assert.equal(limiter.check('d').allowed, true);
});

test('a request refused by the shared budget does not cost the client a token', () => {
  const clock = fakeClock();
  const limiter = new RateLimiter({
    perClient: { capacity: 1, refillPerSecond: 0.001 },
    global: { capacity: 1, refillPerSecond: 1 },
    clock,
  });
  assert.equal(limiter.check('a').allowed, true);
  assert.equal(limiter.check('b').scope, 'global');
  clock.advance(1_000);
  assert.equal(limiter.check('b').allowed, true);
});

test('the number of tracked clients is bounded, least recently used first out', () => {
  const clock = fakeClock();
  const limiter = new RateLimiter({
    perClient: { capacity: 1, refillPerSecond: 0.001 },
    global: { capacity: 1000, refillPerSecond: 1 },
    maxClients: 2,
    clock,
  });
  assert.equal(limiter.check('a').allowed, true);
  assert.equal(limiter.check('b').allowed, true);
  assert.equal(limiter.check('a').allowed, false); // "a" is now the most recent
  assert.equal(limiter.check('c').allowed, true); // evicts "b"
  assert.equal(limiter.clients.size, 2);
  assert.equal(limiter.clients.has('b'), false);
  assert.equal(limiter.check('a').allowed, false); // "a" kept its empty bucket
});

test('client key is the address for IPv4 and the /56 for IPv6', () => {
  assert.equal(clientKey('203.0.113.7'), '203.0.113.7');
  assert.equal(clientKey(' 203.0.113.7 '), '203.0.113.7');
  assert.equal(clientKey('::ffff:203.0.113.7'), '203.0.113.7');
  assert.equal(clientKey('2001:db8:1:2:3:4:5:6'), '2001:0db8:0001:0000::/56');
  assert.equal(clientKey('2001:db8:1:1234::9'), '2001:0db8:0001:1200::/56');
  assert.equal(clientKey('2001:DB8:1:2:ffff::1'), clientKey('2001:db8:1:2::9'));
  // The 256 /64 networks of one /56 are one client.
  assert.equal(clientKey('2001:db8:1:1200::9'), clientKey('2001:db8:1:12ff::9'));
  assert.notEqual(clientKey('2001:db8:1:1300::9'), clientKey('2001:db8:1:12ff::9'));
  assert.equal(clientKey('::1'), '0000:0000:0000:0000::/56');
  assert.equal(clientKey('fe80::1%eth0'), 'fe80:0000:0000:0000::/56');
});

test('the shared bucket can be charged apart from the client bucket', () => {
  const limiter = new RateLimiter({
    perClient: { capacity: 3, refillPerSecond: 0 },
    global: { capacity: 1, refillPerSecond: 0 },
    clock: () => 0,
  });
  // Client checks alone never touch the shared bucket.
  assert.equal(limiter.checkClient('a').allowed, true);
  assert.equal(limiter.checkClient('b').allowed, true);
  assert.equal(limiter.global.tokens, 1);

  assert.equal(limiter.checkGlobal('a').allowed, true);
  // The shared bucket is empty: "b" is refused and gets its token back.
  const refused = limiter.checkGlobal('b');
  assert.equal(refused.allowed, false);
  assert.equal(refused.scope, 'global');
  assert.equal(limiter.clients.get('a').tokens, 2);
  assert.equal(limiter.clients.get('b').tokens, 3);
});

test('client key falls back to a single shared key for anything else', () => {
  for (const value of ['', 'not-an-ip', '999.1.1.1', '1.2.3.4, 5.6.7.8', undefined, null, 42]) {
    assert.equal(clientKey(value), 'unknown', String(value));
  }
});
