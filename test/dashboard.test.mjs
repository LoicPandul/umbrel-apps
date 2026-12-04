// The page of the app: what it shows, that nothing a donor writes can act in
// it, that it cannot spend, and that the one thing it writes, the threshold
// of the transfer, is taken from its own form alone.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';

import { FULL_PASSWORD, LIMITED_PASSWORD, TEST_OFFER, startFakePhoenixd } from './helpers/fake-phoenixd.mjs';
import { loadTemplate } from './helpers/load-template.mjs';

const { module: dashboard, source } = await loadTemplate('dashboard.mjs');
const { module: sweep } = await loadTemplate('sweep.mjs');
const { createHttpServer, escapeHtml, loadConfig, parseThreshold, plainText, readSweepStatus } = dashboard;

const TOKEN = 'c'.repeat(64);
const HOST = 'device.example:4753';
const NOW = Date.UTC(2026, 10, 30, 12);
const MINUTE = 60_000;

const stops = [];
after(async () => {
  for (const stop of stops) await stop();
});

// The page, served on this machine, in front of a phoenixd made for the tests.
async function setup({ files = {}, phoenixd = {}, env = {}, options = {} } = {}) {
  const time = { now: NOW };
  const fake = await startFakePhoenixd({ clock: () => time.now, feeCreditSat: 1200, balanceSat: 12_345, ...phoenixd });
  const world = { time, fake, logs: [], writes: [], files: { ...files } };
  world.config = loadConfig({
    LNURL_IDENTIFIER: 'sats@pandul.fr',
    PHOENIXD_URL: fake.url,
    PHOENIXD_PASSWORD: LIMITED_PASSWORD,
    SWEEP_SETTINGS_FILE: 'settings',
    SWEEP_STATUS_FILE: 'status',
    ...env,
  });
  const server = createHttpServer({
    config: world.config,
    phoenixd: new dashboard.PhoenixdReader({ baseUrl: world.config.phoenixdUrl, password: world.config.phoenixdPassword, timeoutMs: 2000 }),
    log: (entry) => world.logs.push(entry),
    clock: () => time.now,
    readFileText: async (path) => world.files[path] ?? null,
    writeSettings: async (path, text) => {
      world.writes.push({ path, text });
      world.files[path] = text;
    },
    token: TOKEN,
    ...options,
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  world.port = server.address().port;
  stops.push(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    await fake.stop();
  });

  // A request with exactly these headers: no browser rule applies here.
  world.request = (method, path, { headers = {}, body } = {}) =>
    new Promise((resolve, reject) => {
      const outgoing = httpRequest(
        { host: '127.0.0.1', port: world.port, method, path, headers: { host: HOST, ...headers } },
        (response) => {
          const chunks = [];
          response.on('data', (chunk) => chunks.push(chunk));
          response.on('end', () =>
            resolve({ status: response.statusCode, headers: response.headers, text: Buffer.concat(chunks).toString('utf8') }),
          );
        },
      );
      outgoing.on('error', reject);
      outgoing.end(body);
    });
  world.get = (path = '/') => world.request('GET', path);
  // The form as the browser of the owner posts it, unless told otherwise.
  world.post = (fields, { headers = {}, path = '/threshold' } = {}) => {
    const sent = {
      'content-type': 'application/x-www-form-urlencoded',
      origin: 'http://' + HOST,
      'x-forwarded-host': HOST,
      'sec-fetch-site': 'same-origin',
      ...headers,
    };
    for (const name of Object.keys(sent)) if (sent[name] === undefined) delete sent[name];
    const body = typeof fields === 'string' ? fields : new URLSearchParams(fields).toString();
    return world.request('POST', path, { headers: sent, body });
  };
  return world;
}

const sweepStatus = (now, fields = {}) =>
  JSON.stringify({
    version: 1,
    updatedAt: now - 20_000,
    state: 'below-threshold',
    detail: null,
    thresholdSat: 1000,
    offer: { present: true, valid: true, hint: TEST_OFFER.slice(0, 10) + '...' + TEST_OFFER.slice(-6) },
    failures: 0,
    nextAttemptAt: 0,
    unansweredSince: null,
    lastTransfer: null,
    lastFailure: null,
    ...fields,
  });

// The tags of a page, in order: what a browser would build, not what it would print.
const tagsOf = (html) => [...html.matchAll(/<\/?([a-zA-Z][a-zA-Z0-9]*)\b[^>]*>/g)].map((match) => match[0]);
const tagNamesOf = (html) => [...html.matchAll(/<([a-zA-Z][a-zA-Z0-9]*)\b/g)].map((match) => match[1].toLowerCase());
// The text of a page: inline tags leave no gap, the others end a run of text.
const textOf = (html) =>
  html
    .replace(/<\/?(time|code|span)\b[^>]*>/g, '')
    .replace(/<[^>]*>/g, ' ')
    .replace(/\s+/g, ' ');

// --- what the page shows ----------------------------------------------------

test('the page shows the balance, the fee credit, the channel and the transfer', async () => {
  const world = await setup({
    files: {
      status: sweepStatus(NOW, { lastTransfer: { at: NOW - 3 * 3600_000, amountSat: 20_873, feeSat: 87 } }),
    },
  });
  world.fake.receive(2100, { externalId: 'Thanks for the tutorials!', at: Date.UTC(2026, 10, 28, 9, 5) });
  world.fake.state.balanceSat = 12_345;
  const page = await world.get('/');
  assert.equal(page.status, 200);
  assert.equal(page.headers['content-type'], 'text/html; charset=utf-8');
  const text = textOf(page.text);

  assert.match(text, /sats@pandul\.fr/);
  assert.match(text, /12,345 sat spendable/);
  assert.match(text, /Fee credit 1,200 sat Held by ACINQ to pay for the next channel\. It cannot be withdrawn\./);
  assert.match(text, /Can still receive 1,950,000 sat/);
  assert.match(text, /Channel Open/);
  assert.match(text, /On\. The balance is sent once it reaches 1,000 sat\./);
  assert.match(text, /Sends to lno1qgsqvg\.\.\.7xyfzr /);
  assert.match(text, /Last transfer 20,873 sat 30 Nov 2026,? (at )?09:00 UTC, fee 87 sat/);
  assert.match(text, /Thanks for the tutorials!/);
  assert.match(text, /28 Nov 2026,? (at )?09:05 UTC/);
  assert.match(text, /2,100 sat/);
  assert.match(text, /phoenixd 0\.9\.3-test on mainnet/);
  // The threshold in use, in the form that changes it.
  assert.match(page.text, /<input id="threshold" name="thresholdSat"[^>]* value="1000"/);
  assert.match(text, /Between 500 and 5,000,000 sat\. Each transfer costs 4 sat plus 0\.4%\./);
  // Where the seed is read, never the seed.
  assert.match(text, /The 12 words of the node are not shown on this page/);
  assert.match(text, /cat \/phoenix\/\.phoenix\/seed\.dat/);
});

test('the page shows the last 20 donations, the newest first', async () => {
  const world = await setup();
  for (let index = 1; index <= 25; index += 1) {
    world.fake.receive(index, { externalId: 'donation number ' + index, at: NOW - (26 - index) * MINUTE });
  }
  const page = await world.get('/');
  const comments = [...page.text.matchAll(/donation number (\d+)/g)].map((match) => Number(match[1]));
  assert.deepEqual(comments, Array.from({ length: 20 }, (unused, index) => 25 - index));
  assert.equal(world.fake.state.requests.find((request) => request.path === '/payments/incoming').query, 'limit=20');
});

test('the page says what is missing instead of showing nothing', async () => {
  const empty = await setup({ phoenixd: { channels: [], balanceSat: 0, feeCreditSat: 800 } });
  const text = textOf((await empty.get('/')).text);
  assert.match(text, /0 sat spendable/);
  assert.match(text, /Channel None yet Donations add to the fee credit until it covers the cost of the first channel\./);
  assert.match(text, /No donations yet\./);
  assert.match(text, /The transfer service has not reported yet\./);
  assert.match(text, /Last transfer None yet/);

  // phoenixd is down: the page still answers, and the form is still there.
  const down = await setup({ env: { PHOENIXD_URL: 'http://127.0.0.1:9' } });
  const page = await down.get('/');
  assert.equal(page.status, 200);
  assert.match(textOf(page.text), /The node did not answer\. It may still be starting: reload this page in a minute\./);
  assert.match(textOf(page.text), /The node did not send its payments\./);
  assert.match(page.text, /<form method="post" action="\/threshold"/);

  const testnet = await setup({ phoenixd: { chain: 'testnet3' } });
  assert.match(textOf((await testnet.get('/')).text), /The node runs on testnet3, not on mainnet\./);
});

test('each state of the transfer has its sentence', async () => {
  const sentences = {
    'no-offer': /Off: no offer file yet\. Nothing is sent until the offer of your wallet is in place\./,
    'invalid-offer': /Off: the offer file does not hold a BOLT12 offer\. Nothing is sent\./,
    'own-offer': /Off: the offer file holds an offer of the node itself, not the offer of your wallet\. Nothing is sent\./,
    'no-password': /The transfer service cannot reach the node\. Nothing is sent\./,
    'wrong-chain': /The transfer service cannot reach the node\. Nothing is sent\./,
    'phoenixd-unreachable': /The transfer service cannot reach the node\. Nothing is sent\./,
    'no-channel': /On\. Waiting for a channel that can send\./,
    starting: /On\. A transfer is on its way\./,
    sending: /On\. A transfer is on its way\./,
    'payment-pending': /On\. A transfer is on its way\./,
    'retry-later': /The last transfer failed\. Next try after 30 Nov 2026,? (at )?12:05 UTC\./,
    failed: /The last transfer failed\. Next try after 30 Nov 2026,? (at )?12:05 UTC\./,
    'below-threshold': /On\. The balance is sent once it reaches 1,000 sat\./,
    sent: /On\. The balance is sent once it reaches 1,000 sat\./,
    'something-new': /The transfer service reports a state this page does not know\./,
  };
  const world = await setup();
  for (const [state, sentence] of Object.entries(sentences)) {
    world.files.status = sweepStatus(NOW, {
      state,
      nextAttemptAt: NOW + 5 * MINUTE,
      lastFailure: { at: NOW - MINUTE, reason: 'recipient is offline' },
    });
    const text = textOf((await world.get('/')).text);
    assert.match(text, sentence, state);
    assert.match(text, /Last failure 30 Nov 2026,? (at )?11:59 UTC recipient is offline/, state);
  }
  // A report that stopped coming is said to be old.
  world.files.status = sweepStatus(NOW - 10 * MINUTE);
  assert.match(textOf((await world.get('/')).text), /The transfer service has not reported since 30 Nov 2026,? (at )?11:49 UTC\./);
});

test('an offer of the node itself in the file is said, with where to put the right one', async () => {
  const world = await setup();
  world.files.status = sweepStatus(NOW, { state: 'own-offer' });
  const page = (await world.get('/')).text;
  const text = textOf(page);
  assert.match(page, /<p class="notice problem">Off: the offer file holds an offer of the node itself, not the offer of your wallet\. Nothing is sent\.<\/p>/);
  // Where the offer of the wallet goes, as when the file is missing.
  assert.match(text, /write the BOLT12 offer of your wallet \(it starts with lno1\) to this file:/);
  // The two ends of the offer of the file are there to tell it from the one
  // of the wallet, and not as a destination.
  assert.match(text, /Offer in the file lno1qgsqvg\.\.\.7xyfzr /);
  assert.doesNotMatch(text, /Sends to/);

  // While it sends, the same two ends name the destination.
  world.files.status = sweepStatus(NOW);
  assert.match(textOf((await world.get('/')).text), /Sends to lno1qgsqvg\.\.\.7xyfzr /);
});

test('the gauge draws how far the balance is from the threshold, while the transfer is on', async () => {
  const world = await setup({ files: { status: sweepStatus(NOW) } });
  // The ticks drawn, how many of them are reached, and the line under them.
  const gaugeOf = async () => {
    const page = (await world.get('/')).text;
    const gauge = /<div class="gauge" aria-hidden="true">((?:<span(?: class="on")?><\/span>)*)<\/div><p class="scale">([^<]*)<\/p>/.exec(page);
    if (gauge === null) {
      assert.doesNotMatch(page, /class="gauge"|class="scale"/);
      return null;
    }
    // The reached ticks come first, in one run.
    assert.match(gauge[1], /^(<span class="on"><\/span>)*(<span><\/span>)*$/);
    return {
      ticks: gauge[1].split('</span>').length - 1,
      reached: gauge[1].split('<span class="on">').length - 1,
      caption: gauge[2],
    };
  };
  const next = 'Next transfer at 1,000 sat';
  for (const [balanceSat, reached, caption] of [
    [0, 0, next],
    [5, 0, next],
    [640, 32, next],
    // Never full before the threshold is reached.
    [999, 49, next],
    [1000, 50, 'Threshold of 1,000 sat reached'],
    [12_345, 50, 'Threshold of 1,000 sat reached'],
  ]) {
    world.fake.state.balanceSat = balanceSat;
    assert.deepEqual(await gaugeOf(), { ticks: 50, reached, caption }, balanceSat + ' sat');
  }

  // Against the threshold the transfer uses, not the one just saved.
  world.fake.state.balanceSat = 1250;
  world.files.settings = '{"thresholdSat":5000}\n';
  world.files.status = sweepStatus(NOW, { thresholdSat: 2500 });
  assert.deepEqual(await gaugeOf(), { ticks: 50, reached: 25, caption: 'Next transfer at 2,500 sat' });
  // A report that names none: the one of the page.
  world.files.status = sweepStatus(NOW, { thresholdSat: null });
  assert.deepEqual(await gaugeOf(), { ticks: 50, reached: 12, caption: 'Next transfer at 5,000 sat' });
  world.files.settings = undefined;

  // Drawn while the transfer is on, whatever it is doing.
  for (const state of ['below-threshold', 'sent', 'no-channel', 'starting', 'sending', 'payment-pending']) {
    world.files.status = sweepStatus(NOW, { state });
    assert.equal((await gaugeOf())?.ticks, 50, state);
  }
  // Not drawn when the balance is not on its way anywhere, or not known.
  for (const state of ['no-offer', 'invalid-offer', 'own-offer', 'no-password', 'wrong-chain', 'phoenixd-unreachable', 'retry-later', 'failed', 'something-new']) {
    world.files.status = sweepStatus(NOW, { state });
    assert.equal(await gaugeOf(), null, state);
  }
  world.files.status = sweepStatus(NOW - 10 * MINUTE);
  assert.equal(await gaugeOf(), null, 'a report that stopped coming');
  world.files.status = undefined;
  assert.equal(await gaugeOf(), null, 'no report');

  const down = await setup({ env: { PHOENIXD_URL: 'http://127.0.0.1:9' }, files: { status: sweepStatus(NOW) } });
  assert.doesNotMatch((await down.get('/')).text, /class="gauge"|class="scale"/);
});

test('a balance of nine digits or more is set smaller, and no other', async () => {
  const world = await setup();
  for (const [balanceSat, amount] of [
    [0, '<span class="amount">0 sat</span>'],
    [99_999_999, '<span class="amount">99,999,999 sat</span>'],
    [100_000_000, '<span class="amount long">100,000,000 sat</span>'],
    [2_100_000_000_000_000, '<span class="amount long">2,100,000,000,000,000 sat</span>'],
  ]) {
    world.fake.state.balanceSat = balanceSat;
    const page = (await world.get('/')).text;
    assert.ok(page.includes(amount + ' <span class="unit">spendable</span>'), balanceSat + ' sat');
  }
});

// --- hostile text -----------------------------------------------------------

const HOSTILE = [
  '<script>alert(1)</script>',
  '"><img src=x onerror=alert(1)>',
  "'><svg/onload=alert(1)>",
  '</td></tr></table><form action="https://evil.example" method="post"><button>Claim</button></form>',
  '<a href="javascript:alert(1)">free sats</a>',
  '<style>body{display:none}</style><link rel=stylesheet href=//evil.example/x.css>',
  '<meta http-equiv="refresh" content="0;url=https://evil.example">',
  '<iframe src="https://evil.example"></iframe>',
  '&lt;b&gt;already escaped&lt;/b&gt; &#x3c;script&#x3e;',
  '<!-- <plaintext> ]]> <base href="https://evil.example/">',
  '<input name="thresholdSat" value="5000000" form="x"><button formaction="/threshold">',
];

test('a comment written to act in the page is shown as the text it is', async () => {
  const hostile = await setup();
  const plain = await setup();
  HOSTILE.forEach((comment, index) => {
    hostile.fake.receive(100 + index, { externalId: comment, at: NOW - index * MINUTE });
    plain.fake.receive(100 + index, { externalId: 'thank you ' + index, at: NOW - index * MINUTE });
  });
  // The note of a BOLT12 payer takes the same way.
  hostile.fake.receive(7, { payerNote: '<script src="https://evil.example/x.js"></script>', at: NOW - 30 * MINUTE });
  plain.fake.receive(7, { payerNote: 'thank you', at: NOW - 30 * MINUTE });

  const page = (await hostile.get('/')).text;
  // The page is built of the same tags, in the same order, as with kind donors.
  assert.deepEqual(tagsOf(page), tagsOf((await plain.get('/')).text));
  // And none of them is one a comment tried to add.
  const allowed = ['html', 'head', 'meta', 'title', 'link', 'body', 'main', 'h1', 'h2', 'section', 'p', 'span', 'dl', 'div', 'dt', 'dd', 'code', 'form', 'input', 'label', 'button', 'table', 'thead', 'tbody', 'tr', 'th', 'td', 'time', 'pre', 'footer'];
  assert.deepEqual([...new Set(tagNamesOf(page))].filter((name) => !allowed.includes(name)), []);
  assert.equal(page.match(/<form\b/g).length, 1);
  assert.equal(page.match(/<input\b/g).length, 2);
  // Every comment is there, to be read.
  for (const comment of HOSTILE) assert.ok(page.includes(escapeHtml(comment)), comment);
  assert.ok(page.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));
  assert.ok(page.includes('&amp;lt;b&amp;gt;already escaped'));
});

test('the page holds no script, no inline style and no handler', async () => {
  const world = await setup({ files: { status: sweepStatus(NOW) } });
  world.fake.receive(500, { externalId: 'hello' });
  const pages = [
    (await world.get('/')).text,
    (await world.get('/?saved=1')).text,
    (await world.get('/nothing-here')).text,
    (await world.post({ token: TOKEN, thresholdSat: 'x' })).text,
  ];
  for (const page of pages) {
    assert.doesNotMatch(page, /<script|javascript:|<iframe|<object|<embed|<img|<svg/i);
    for (const tag of tagsOf(page)) {
      assert.doesNotMatch(tag, /\son[a-z]+\s*=|\sstyle\s*=|\ssrcdoc\s*=/i, tag);
      const link = /\s(?:href|src|action)="([^"]*)"/.exec(tag);
      if (link) assert.match(link[1], /^\/[a-z.]*$/, tag);
    }
  }
  const style = await world.get('/style.css');
  assert.equal(style.headers['content-type'], 'text/css; charset=utf-8');
  assert.doesNotMatch(style.text, /@import|url\(|expression\(|javascript:|https?:/i);
  assert.equal((await world.get('/icon.svg')).headers['content-type'], 'image/svg+xml');
  assert.doesNotMatch((await world.get('/icon.svg')).text, /<script|href|on[a-z]+=/i);
});

test('every answer forbids scripts, framing and outside content', async () => {
  const world = await setup();
  const answers = [
    await world.get('/'),
    await world.get('/style.css'),
    await world.get('/icon.svg'),
    await world.get('/nothing-here'),
    await world.post({ token: TOKEN, thresholdSat: '2000' }),
    await world.post({ token: 'wrong', thresholdSat: '2000' }),
    await world.request('PUT', '/'),
  ];
  for (const answer of answers) {
    assert.equal(
      answer.headers['content-security-policy'],
      "default-src 'none'; style-src 'self'; img-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
    );
    assert.equal(answer.headers['x-frame-options'], 'DENY');
    assert.equal(answer.headers['x-content-type-options'], 'nosniff');
    assert.equal(answer.headers['cache-control'], 'no-store');
    // With "no-referrer" a browser would post the form with "Origin: null".
    assert.equal(answer.headers['referrer-policy'], 'same-origin');
  }
});

test('text that cannot be seen or that reorders its line is taken out of a comment', () => {
  assert.equal(plainText('safe\u202etxt.exe'), 'safe txt.exe');
  assert.equal(plainText('a\u0000b\u0007c\u001b[31mred'), 'a b c [31mred');
  assert.equal(plainText('line one\r\nline two\u2028three\u2029four'), 'line one line two three four');
  assert.equal(plainText('zero\u200bwidth\ufeff'), 'zero width');
  assert.equal(plainText('   spaced \t out   '), 'spaced out');
  // The joiners that some scripts and emoji need are kept.
  assert.equal(plainText('\u0646\u0645\u06cc\u200c\u062e\u0648\u0627\u0647\u0645'), '\u0646\u0645\u06cc\u200c\u062e\u0648\u0627\u0647\u0645');
  assert.equal(plainText('\u{1f468}\u200d\u{1f469}\u200d\u{1f467}'), '\u{1f468}\u200d\u{1f469}\u200d\u{1f467}');
  // Cut to 300 characters, never in the middle of one.
  const long = plainText('\u{1f600}'.repeat(5000));
  assert.equal([...long].length, 301);
  assert.ok(long.endsWith('\u2026'));
  assert.equal(plainText(undefined), '');
  assert.equal(plainText({ toString: () => '<b>' }), '');
  assert.equal(escapeHtml('<a href="x" title=\'y\'>&</a>'), '&lt;a href=&quot;x&quot; title=&#39;y&#39;&gt;&amp;&lt;/a&gt;');
});

test('a very long comment is cut, and a page of them stays a page', async () => {
  const world = await setup();
  for (let index = 0; index < 20; index += 1) {
    world.fake.receive(1, { externalId: ('W'.repeat(80) + ' <b>') .repeat(200) });
  }
  const page = (await world.get('/')).text;
  assert.ok(page.length < 60_000, page.length + ' characters');
  assert.doesNotMatch(page, /<b>/);
});

test('nothing phoenixd or the transfer reports can act in the page either', async () => {
  const mark = '<i id=x>"\'&';
  const world = await setup({
    env: { LNURL_IDENTIFIER: mark },
    phoenixd: {
      chain: mark,
      channels: [{ state: mark, inboundLiquiditySat: 5 }],
    },
    files: {
      status: sweepStatus(NOW, {
        state: mark,
        detail: mark,
        offer: { present: true, valid: true, hint: mark },
        lastFailure: { at: NOW, reason: mark },
        lastTransfer: { at: NOW, amountSat: mark, feeSat: mark },
        thresholdSat: mark,
      }),
    },
  });
  world.fake.receive(1, { externalId: mark });
  const page = (await world.get('/')).text;
  assert.doesNotMatch(page, /<i\b/);
  assert.ok(page.includes(escapeHtml(mark)));
  assert.match(page, /<title>Lightning Address<\/title>/);
});

test('the report of the transfer never brings the whole offer to the page', async () => {
  const hint = TEST_OFFER.slice(0, 10) + '...' + TEST_OFFER.slice(-6);
  assert.equal(readSweepStatus(sweepStatus(NOW)).offerHint, hint);
  for (const leaked of [TEST_OFFER, TEST_OFFER.slice(0, 40), 'lno1' + 'q'.repeat(12) + '...' + 'q'.repeat(13), hint + ' ' + TEST_OFFER]) {
    const status = readSweepStatus(sweepStatus(NOW, { offer: { present: true, valid: true, hint: leaked } }));
    assert.equal(status.offerHint, null, leaked.slice(0, 30));
  }
  const world = await setup({ files: { status: sweepStatus(NOW, { offer: { present: true, valid: true, hint: TEST_OFFER } }) } });
  assert.ok(!(await world.get('/')).text.includes(TEST_OFFER.slice(0, 30)));
  for (const text of ['', 'null', '[]', '{', '{"updatedAt":"now"}', '{"updatedAt":1}' + ' '.repeat(20_000)]) {
    assert.equal(readSweepStatus(text), null, text.slice(0, 20));
  }
});

// --- the page cannot spend --------------------------------------------------

test('the page only reads phoenixd, with the password that cannot pay', async () => {
  const world = await setup({ files: { status: sweepStatus(NOW) } });
  await world.get('/');
  await world.get('/?saved=1');
  await world.post({ token: TOKEN, thresholdSat: '2000' });
  await world.post({ token: TOKEN, thresholdSat: 'x' });

  const asked = world.fake.state.requests;
  assert.ok(asked.length >= 9);
  assert.deepEqual([...new Set(asked.map((request) => request.method))], ['GET']);
  assert.deepEqual(
    [...new Set(asked.map((request) => request.path))].sort(),
    ['/getbalance', '/getinfo', '/payments/incoming'],
  );
  assert.deepEqual([...new Set(asked.map((request) => request.access))], ['limited']);

  // The source has no other call: every request is a GET, and no route of
  // phoenixd that spends, or that tells where money goes, is named in it.
  assert.deepEqual([...new Set([...source.matchAll(/method: '([A-Z]+)'/g)].map((match) => match[1]))], ['GET']);
  assert.doesNotMatch(
    source,
    /payinvoice|payoffer|paylnaddress|lnurlpay|lnurlwithdraw|lnurlauth|sendtoaddress|closechannel|bumpfee|createinvoice|createoffer|getoffer|decodeoffer/,
  );
  assert.doesNotMatch(source, /seed\.dat'|phoenix\.conf|http-password/);

  // And phoenixd would refuse: that password opens no payment.
  const refused = await fetch(world.fake.url + '/payoffer', {
    method: 'POST',
    headers: { authorization: world.fake.basic(LIMITED_PASSWORD), 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ offer: TEST_OFFER, sendAll: 'true' }),
  });
  assert.equal(refused.status, 401);
  assert.equal(world.fake.state.balanceSat, 12_345);
});

test('no route of the page sends a payment or changes anything but the threshold', async () => {
  const world = await setup();
  const paths = ['/', '/pay', '/payoffer', '/payinvoice', '/send', '/sweep', '/offer', '/api/pay', '/threshold/../payoffer', '/seed', '/style.css'];
  const fields = { token: TOKEN, thresholdSat: '2000', offer: TEST_OFFER, amountSat: '5000', sendAll: 'true', invoice: 'lnbc1' };
  for (const path of paths) {
    for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
      const answer = await world.request(method, path, {
        headers: { 'content-type': 'application/x-www-form-urlencoded', origin: 'http://' + HOST, 'sec-fetch-site': 'same-origin' },
        body: new URLSearchParams(fields).toString(),
      });
      assert.equal(answer.status, 405, method + ' ' + path);
    }
  }
  for (const path of paths.slice(1, -1)) assert.equal((await world.get(path)).status, 404, path);
  assert.equal((await world.get('/threshold?thresholdSat=2000&token=' + TOKEN)).status, 405);

  assert.deepEqual(world.writes, []);
  assert.deepEqual(world.fake.state.requests.filter((request) => request.method !== 'GET'), []);
  assert.equal(world.fake.state.balanceSat, 12_345);
});

// --- the threshold ----------------------------------------------------------

test('a threshold saved on the page is the one the transfer uses', async () => {
  const world = await setup({ files: { status: sweepStatus(NOW) } });
  const saved = await world.post({ token: TOKEN, thresholdSat: '2500' });
  assert.equal(saved.status, 303);
  assert.equal(saved.headers.location, '/?saved=1#transfer');
  assert.deepEqual(world.writes, [{ path: 'settings', text: '{"thresholdSat":2500}\n' }]);

  const page = await world.get('/?saved=1');
  assert.match(page.text, /<p class="saved" role="status">Threshold saved\. In use within a minute\.<\/p>/);
  assert.match(page.text, /<input id="threshold" name="thresholdSat"[^>]* value="2500"/);
  assert.match(page.text, /<title>Threshold saved - Lightning Address<\/title>/);
  assert.doesNotMatch((await world.get('/')).text, /Threshold saved/);

  // The transfer program reads the same file.
  const full = await startFakePhoenixd({ clock: () => world.time.now, balanceSat: 2000 });
  stops.push(() => full.stop());
  const files = { ...world.files, conf: 'http-password=' + FULL_PASSWORD + '\n', offer: TEST_OFFER };
  const sweeper = new sweep.Sweeper({
    config: {
      ...sweep.loadConfig({
        PHOENIXD_URL: full.url,
        PHOENIXD_CONF_FILE: 'conf',
        SWEEP_OFFER_FILE: 'offer',
        SWEEP_SETTINGS_FILE: 'settings',
        SWEEP_STATUS_FILE: 'status',
      }),
    },
    clock: () => world.time.now,
    readFileText: async (path) => files[path] ?? null,
    writeStatus: async (path, text) => {
      files[path] = text;
      world.files[path] = text;
    },
  });
  world.time.now += MINUTE;
  assert.equal(await sweeper.check(), 'below-threshold');
  assert.equal(full.paymentsAsked().length, 0);
  full.state.balanceSat = 2500;
  assert.equal(await sweeper.check(), 'sent');
  assert.equal(full.paymentsAsked().length, 1);

  // Once the transfer reports the new threshold, the page stops saying "within a minute".
  const later = await world.get('/?saved=1');
  assert.match(later.text, /<p class="saved" role="status">Threshold saved\.<\/p>/);
  assert.match(textOf(later.text), /On\. The balance is sent once it reaches 2,500 sat\./);
});

test('the bounds of the page and of the transfer are the same', () => {
  for (const name of ['THRESHOLD_MIN_SAT', 'THRESHOLD_MAX_SAT', 'THRESHOLD_DEFAULT_SAT']) {
    assert.equal(dashboard[name], sweep[name], name);
  }
  assert.equal(dashboard.THRESHOLD_MIN_SAT, 500);
  assert.equal(dashboard.THRESHOLD_MAX_SAT, 5_000_000);
  // What one writes, the other reads.
  for (const value of [500, 1000, 5_000_000]) {
    assert.equal(sweep.readThreshold(JSON.stringify({ thresholdSat: parseThreshold(String(value)) }) + '\n'), value);
  }
});

const INVALID = [
  '',
  ' ',
  '0',
  '99',
  '499',
  '5000001',
  '9999999999',
  '-1000',
  '+1000',
  '1000.5',
  '1,000',
  '1 000',
  '1e3',
  '0x3e8',
  '١٠٠٠',
  '１０００',
  'abc',
  '1000sat',
  'NaN',
  'Infinity',
  '1000\n2000',
  '{"thresholdSat":1000}',
  '../../offer',
];

test('a threshold that is not a whole number within the bounds is refused', async () => {
  for (const value of INVALID) assert.equal(parseThreshold(value), null, JSON.stringify(value));
  for (const value of [undefined, null, 1000, ['1000'], {}]) assert.equal(parseThreshold(value), null);
  assert.equal(parseThreshold('500'), 500);
  assert.equal(parseThreshold('5000000'), 5_000_000);
  assert.equal(parseThreshold(' 1000 '), 1000);
  assert.equal(parseThreshold('0001000'), 1000);

  const world = await setup({ files: { settings: '{"thresholdSat":3000}\n' } });
  for (const value of INVALID) {
    const answer = await world.post({ token: TOKEN, thresholdSat: value });
    assert.equal(answer.status, 422, JSON.stringify(value));
    assert.match(answer.text, /<p id="threshold-error" class="error" role="alert">Enter a whole number of sats between 500 and 5,000,000\.<\/p>/);
    assert.match(answer.text, /aria-describedby="threshold-help threshold-error" aria-invalid="true" autofocus/);
    assert.match(answer.text, /<title>Threshold not saved - Lightning Address<\/title>/);
  }
  // Sent twice, or not at all.
  assert.equal((await world.post('token=' + TOKEN + '&thresholdSat=2000&thresholdSat=4000')).status, 422);
  assert.equal((await world.post({ token: TOKEN })).status, 422);
  assert.equal((await world.post({ token: TOKEN, threshold: '2000' })).status, 422);

  assert.deepEqual(world.writes, []);
  assert.equal(world.files.settings, '{"thresholdSat":3000}\n');
  // What was typed is shown again, as text.
  const typed = await world.post({ token: TOKEN, thresholdSat: '"><script>alert(1)</script>' });
  assert.match(typed.text, / value="&quot;&gt;&lt;script&gt;al\u2026"/);
  assert.doesNotMatch(typed.text, /<script/);
});

test('a request forged by another site or another app changes nothing', async () => {
  const world = await setup({ files: { settings: '{"thresholdSat":3000}\n' } });
  const good = { token: TOKEN, thresholdSat: '5000000' };
  const forged = [
    // Another site, in the browser of the owner: its origin is its own.
    ['another site', { headers: { origin: 'https://evil.example', 'sec-fetch-site': 'cross-site' } }, 403],
    ['another site, on an old browser', { headers: { origin: 'https://evil.example', 'sec-fetch-site': undefined } }, 403],
    // Another app of the device: same host name, another port.
    ['another app of the device', { headers: { origin: 'http://device.example:8080', 'sec-fetch-site': 'same-site' } }, 403],
    ['another app, on an old browser', { headers: { origin: 'http://device.example:8080', 'sec-fetch-site': undefined } }, 403],
    ['the device page itself', { headers: { origin: 'http://device.example', 'sec-fetch-site': 'same-site' } }, 403],
    ['a sandboxed frame', { headers: { origin: 'null', 'sec-fetch-site': undefined } }, 403],
    ['no origin at all', { headers: { origin: undefined, 'sec-fetch-site': undefined } }, 403],
    ['an origin that is not one', { headers: { origin: 'device.example:4753', 'sec-fetch-site': undefined } }, 403],
    ['a file opened on the laptop', { headers: { origin: 'file://', 'sec-fetch-site': undefined } }, 403],
    ['the right origin, said to be cross-site', { headers: { 'sec-fetch-site': 'cross-site' } }, 403],
    ['the right origin, said to be typed by hand', { headers: { 'sec-fetch-site': 'none' } }, 403],
    ['a host the gateway does not confirm', { headers: { 'x-forwarded-host': 'evil.example' } }, 403],
    ['a host header made to match', { headers: { origin: 'http://evil.example', host: 'evil.example', 'sec-fetch-site': undefined } }, 403],
    // The forms a page can post without asking first.
    ['a text form', { headers: { 'content-type': 'text/plain' } }, 415],
    ['a file form', { headers: { 'content-type': 'multipart/form-data; boundary=x' } }, 415],
    ['JSON', { headers: { 'content-type': 'application/json' } }, 415],
    ['no content type', { headers: { 'content-type': undefined } }, 415],
  ];
  for (const [what, options, status] of forged) {
    const answer = await world.post(good, options);
    assert.equal(answer.status, status, what);
    assert.match(answer.text, /Not saved/, what);
  }
  // The right origin, without the token of the page.
  for (const token of ['', 'c'.repeat(63), 'c'.repeat(65), 'd'.repeat(64), TOKEN.toUpperCase()]) {
    assert.equal((await world.post({ ...good, token })).status, 403, 'token ' + token.slice(0, 8));
  }
  assert.equal((await world.post({ thresholdSat: '5000000' })).status, 403);
  assert.equal((await world.post('token=' + TOKEN + '&token=x&thresholdSat=5000000')).status, 303);
  world.writes.length = 0;
  world.files.settings = '{"thresholdSat":3000}\n';
  // A link or an image cannot do it either.
  assert.equal((await world.get('/threshold?token=' + TOKEN + '&thresholdSat=5000000')).status, 405);
  // More than a form of this page can hold.
  assert.equal((await world.post({ ...good, padding: 'x'.repeat(2000) })).status, 413);

  assert.deepEqual(world.writes, []);
  assert.equal(world.files.settings, '{"thresholdSat":3000}\n');
  assert.deepEqual(
    [...new Set(world.logs.filter((entry) => entry.refused).map((entry) => entry.refused))].sort(),
    ['origin', 'token'],
  );
});

test('the page as its own browser posts it is accepted, behind the gateway or not', async () => {
  const world = await setup();
  for (const headers of [
    {},
    // Over plain HTTP a browser sends no Sec-Fetch-Site.
    { 'sec-fetch-site': undefined },
    // Reached without the gateway header.
    { 'x-forwarded-host': undefined },
    { origin: 'HTTP://DEVICE.EXAMPLE:4753' },
    { 'content-type': 'application/x-www-form-urlencoded; charset=UTF-8' },
    // By its address, or over HTTPS on a name of the owner.
    { host: '192.0.2.10:4753', origin: 'http://192.0.2.10:4753', 'x-forwarded-host': '192.0.2.10:4753' },
    { host: 'umbrel.example.org', origin: 'https://umbrel.example.org', 'x-forwarded-host': 'umbrel.example.org' },
  ]) {
    assert.equal((await world.post({ token: TOKEN, thresholdSat: '4000' }, { headers })).status, 303, JSON.stringify(headers));
  }
});

test('the page writes one file, with one number in it', async () => {
  const world = await setup();
  await world.post({
    token: TOKEN,
    thresholdSat: '4000',
    offer: TEST_OFFER,
    file: '../sweep/offer',
    SWEEP_SETTINGS_FILE: '/offer/offer',
    state: 'sent',
  });
  await world.post({ token: TOKEN, thresholdSat: '500' });
  await world.post({ token: TOKEN, thresholdSat: '5000000' });
  assert.deepEqual(world.writes, [
    { path: 'settings', text: '{"thresholdSat":4000}\n' },
    { path: 'settings', text: '{"thresholdSat":500}\n' },
    { path: 'settings', text: '{"thresholdSat":5000000}\n' },
  ]);
  // In the source, one place writes a file, and the form names no path.
  assert.equal(source.match(/writeSettings\(/g).length, 1);
  assert.equal(source.match(/\bwriteFile\(/g).length, 1);
  assert.match(source, /await writeSettings\(config\.settingsFile, JSON\.stringify\(\{ thresholdSat \}\) \+ '\\n'\)/);
});

test('the threshold reaches the disk whole, and a failure to write is said', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'dashboard-settings-'));
  const settingsFile = join(directory, 'settings', 'sweep.json');
  const world = await setup({ env: { SWEEP_SETTINGS_FILE: settingsFile }, options: { writeSettings: undefined } });
  assert.equal((await world.post({ token: TOKEN, thresholdSat: '4000' })).status, 303);
  assert.equal(readFileSync(settingsFile, 'utf8'), '{"thresholdSat":4000}\n');
  assert.equal(statSync(settingsFile).mode & 0o777, 0o644);
  assert.deepEqual(readdirSync(join(directory, 'settings')), ['sweep.json']);

  const broken = await setup({
    options: {
      writeSettings: async () => {
        throw new Error('read-only file system');
      },
    },
  });
  const answer = await broken.post({ token: TOKEN, thresholdSat: '4000' });
  assert.equal(answer.status, 500);
  assert.match(answer.text, /The threshold could not be written to the device\. Nothing changed\./);
});

// The page writes the directory the transfer reads its threshold from, and
// the transfer writes the one the page reads its report from: neither may be
// stopped by what the other could put there.
test('a link, a pipe, a directory or an oversized file in place of a file is never read', async () => {
  const folder = mkdtempSync(join(tmpdir(), 'app-files-'));
  const path = (name) => join(folder, name);
  writeFileSync(path('plain'), '{"thresholdSat":2000}\n');
  writeFileSync(path('empty'), '');
  writeFileSync(path('largest'), 'x'.repeat(16 * 1024));
  writeFileSync(path('too-large'), 'x'.repeat(16 * 1024 + 1));
  writeFileSync(path('huge'), Buffer.alloc(8 * 1024 * 1024));
  symlinkSync(path('plain'), path('link'));
  mkdirSync(path('directory'));
  assert.equal(spawnSync('mkfifo', [path('pipe')]).status, 0);

  for (const [name, program] of [['transfer', sweep], ['page', dashboard]]) {
    assert.equal(await program.readText(path('plain')), '{"thresholdSat":2000}\n', name);
    assert.equal(await program.readText(path('empty')), '', name);
    assert.equal((await program.readText(path('largest'))).length, 16 * 1024, name);
    assert.equal(await program.readText(path('too-large')), '', name);
    assert.equal(await program.readText(path('huge')), '', name);
    assert.equal(await program.readText(path('link')), null, name);
    assert.equal(await program.readText(path('directory')), null, name);
    assert.equal(await program.readText(path('missing')), null, name);
    // A pipe no one writes to: an ordinary read would wait for ever.
    const answer = await Promise.race([
      program.readText(path('pipe')),
      new Promise((resolve) => setTimeout(() => resolve('waited'), 2000)),
    ]);
    assert.equal(answer, null, name);
  }
});

test('each start of the page has its own token, which only the page shows', async () => {
  const first = await setup({ options: { token: undefined } });
  const second = await setup({ options: { token: undefined } });
  const tokenOf = async (world) => /name="token" value="([^"]*)"/.exec((await world.get('/')).text)[1];
  const [a, b] = [await tokenOf(first), await tokenOf(second)];
  assert.match(a, /^[0-9a-f]{64}$/);
  assert.notEqual(a, b);
  assert.equal((await first.post({ token: a, thresholdSat: '4000' })).status, 303);
  assert.equal((await first.post({ token: b, thresholdSat: '4000' })).status, 403);
  // Not in the stylesheet, the icon or a header.
  for (const path of ['/style.css', '/icon.svg', '/nothing-here']) {
    const answer = await first.get(path);
    assert.ok(!(answer.text + JSON.stringify(answer.headers)).includes(a), path);
  }
});

// --- who may ask ------------------------------------------------------------

function rawExchange(port, text) {
  return new Promise((resolve) => {
    const socket = connect(port, '127.0.0.1');
    let received = '';
    socket.on('connect', () => socket.write(text));
    socket.on('data', (chunk) => (received += chunk));
    socket.on('error', () => resolve(received));
    socket.on('close', () => resolve(received));
    setTimeout(() => socket.destroy(), 1500);
  });
}

test('the page answers the gateway of the device and no one else', async () => {
  // As on the device: the only peer allowed is the gateway address.
  const world = await setup({ env: { ALLOWED_PEER: '10.47.83.17' } });
  for (let round = 0; round < 3; round += 1) {
    assert.equal(await rawExchange(world.port, 'GET / HTTP/1.1\r\nHost: ' + HOST + '\r\n\r\n'), '');
  }
  assert.equal(
    await rawExchange(world.port, 'POST /threshold HTTP/1.1\r\nHost: ' + HOST + '\r\nContent-Length: 0\r\n\r\n'),
    '',
  );
  // Not one request reached the page or phoenixd.
  assert.deepEqual(world.logs, [{ event: 'peer-refused', peer: '127.0.0.1' }]);
  assert.deepEqual(world.fake.state.requests, []);

  const local = await setup({ env: { ALLOWED_PEER: '127.0.0.1' } });
  assert.equal((await local.get('/')).status, 200);
  assert.equal(dashboard.peerAddress('::ffff:10.47.83.17'), '10.47.83.17');
  assert.equal(dashboard.peerAddress(undefined), '');
});

test('the log keeps neither the address asked for, the token nor a comment', async () => {
  const world = await setup();
  world.fake.receive(500, { externalId: 'a private word' });
  await world.get('/?saved=1&note=in-the-url');
  await world.get('/in-the-path');
  await world.post({ token: TOKEN, thresholdSat: '4000' });
  await world.post({ token: 'typed', thresholdSat: 'typed-value' });
  const said = JSON.stringify(world.logs);
  for (const secret of ['in-the-url', 'in-the-path', TOKEN, 'typed', 'typed-value', 'a private word', HOST, LIMITED_PASSWORD]) {
    assert.ok(!said.includes(secret), secret);
  }
  assert.deepEqual(world.logs.map((entry) => [entry.route, entry.method, entry.status]), [
    ['page', 'GET', 200],
    ['other', 'GET', 404],
    ['threshold', 'POST', 303],
    ['threshold', 'POST', 403],
  ]);
  assert.equal(world.logs[2].thresholdSat, 4000);
});

test('a HEAD request gets the headers of the page and no body', async () => {
  const world = await setup();
  const head = await world.request('HEAD', '/');
  assert.equal(head.status, 200);
  assert.equal(head.text, '');
  assert.ok(Number(head.headers['content-length']) > 1000);
});

test('the configuration is checked at the start', () => {
  const env = {
    PHOENIXD_URL: 'http://10.47.83.2:9740',
    PHOENIXD_PASSWORD: LIMITED_PASSWORD,
    SWEEP_SETTINGS_FILE: '/settings/sweep.json',
    SWEEP_STATUS_FILE: '/status/sweep.json',
  };
  const config = loadConfig(env);
  assert.equal(config.defaultThresholdSat, 1000);
  assert.equal(config.allowedPeer, '');
  for (const name of Object.keys(env)) {
    assert.throws(() => loadConfig({ ...env, [name]: '' }), dashboard.ConfigError, name);
  }
  for (const [name, value] of [
    ['PHOENIXD_URL', 'http://user:secret@10.47.83.2:9740'],
    ['PHOENIXD_CHAIN', 'regtest'],
    ['BIND_ADDRESS', 'dashboard'],
    ['ALLOWED_PEER', 'app_proxy'],
    ['PORT', '0'],
    ['SWEEP_THRESHOLD_SAT', '50'],
    ['LNURL_IDENTIFIER', 'x'.repeat(101)],
  ]) {
    assert.throws(() => loadConfig({ ...env, [name]: value }), dashboard.ConfigError, name + '=' + value);
  }
});
