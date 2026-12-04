// The server as a process, the way the container runs it, and the hook that
// umbrelOS runs before it: what happens to zaps when the key can or cannot be
// stored. Payments must be taken either way.

import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, test } from 'node:test';

import { RENDERED_PATH, schnorrPublicKey } from './helpers/load-server.mjs';

const HOOK_PATH = fileURLToPath(new URL('../pandul-lightning-address/hooks/pre-start', import.meta.url));
const notRoot = process.getuid?.() === 0 ? 'runs as root' : false;
const directory = () => mkdtempSync(join(tmpdir(), 'lnurl-start-'));

function freePort() {
  return new Promise((resolve) => {
    const server = createServer();
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

const children = [];
after(() => {
  for (const child of children) child.kill('SIGKILL');
});

// Starts the server and waits for both listeners.
async function run(env) {
  const port = await freePort();
  const statusPort = await freePort();
  const child = spawn(process.execPath, [RENDERED_PATH], {
    env: {
      PATH: process.env.PATH,
      LNURL_IDENTIFIER: 'sats@pandul.fr',
      LNURL_PUBLIC_BASE_URL: 'https://pay.example.org',
      // Nothing listens there: the server starts all the same.
      PHOENIXD_URL: 'http://127.0.0.1:' + (await freePort()),
      PHOENIXD_PASSWORD: 'limited-access-test-password',
      BIND_ADDRESS: '127.0.0.1',
      STATUS_BIND_ADDRESS: '127.0.0.1',
      PORT: String(port),
      STATUS_PORT: String(statusPort),
      ...env,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  children.push(child);
  const output = { text: '' };
  child.stdout.on('data', (chunk) => (output.text += chunk));
  child.stderr.on('data', (chunk) => (output.text += chunk));
  const exited = new Promise((resolve) => child.on('exit', (code) => resolve(code)));
  const lines = () =>
    output.text
      .split('\n')
      .filter((line) => line.startsWith('{'))
      .map((line) => JSON.parse(line));
  const deadline = Date.now() + 10_000;
  while (lines().filter((line) => line.event === 'listening').length < 2) {
    assert.ok(Date.now() < deadline && child.exitCode === null, 'the server did not start: ' + output.text);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  const lookup = async (onPort) => (await fetch('http://127.0.0.1:' + onPort + '/.well-known/lnurlp/sats')).json();
  const stop = async () => {
    child.kill('SIGTERM');
    return exited;
  };
  return { lines, output, port, statusPort, lookup, stop };
}

// Nothing listens at the address of the proxy: no receipt leaves in these tests.
const ZAPS = { NOSTR_RELAYS: 'wss://relay.example wss://other.example', NOSTR_PROXY: 'socks5h://127.0.0.1:9' };

test('first start: the key is created, and its public key announced', async () => {
  const home = directory();
  const keyFile = join(home, 'key');
  const server = await run({ ...ZAPS, NOSTR_KEY_FILE: keyFile });

  const enabled = server.lines().find((line) => line.event === 'nostr-enabled');
  assert.match(enabled.pubkey, /^[0-9a-f]{64}$/);
  assert.equal(enabled.relays, 2);
  assert.equal(enabled.proxy, '127.0.0.1:9');
  assert.deepEqual(readdirSync(home), ['key']);
  assert.equal(statSync(keyFile).mode & 0o777, 0o600);

  for (const port of [server.port, server.statusPort]) {
    const body = await server.lookup(port);
    assert.equal(body.allowsNostr, true);
    assert.equal(body.nostrPubkey, enabled.pubkey);
  }
  // A throwaway key, read here to check what the server says of it: the
  // public key and nothing else.
  const secret = readFileSync(keyFile, 'utf8').trim();
  assert.equal(schnorrPublicKey(Buffer.from(secret, 'hex')).toString('hex'), enabled.pubkey);
  assert.ok(!server.output.text.includes(secret), 'the output holds the secret key');
  assert.ok(!server.output.text.includes(keyFile), 'the output holds the path of the key');
  assert.equal(await server.stop(), 0);

  // Second start: same file, same key.
  const again = await run({ ...ZAPS, NOSTR_KEY_FILE: keyFile });
  assert.equal(again.lines().find((line) => line.event === 'nostr-enabled').pubkey, enabled.pubkey);
  assert.equal(readFileSync(keyFile, 'utf8').trim(), secret);
  assert.equal(await again.stop(), 0);
});

test('a key that cannot be stored turns zaps off and nothing else', { skip: notRoot }, async () => {
  const locked = directory();
  chmodSync(locked, 0o500);
  const garbled = join(directory(), 'key');
  writeFileSync(garbled, 'not a key\n');

  for (const [keyFile, error] of [
    // What an update leaves when the directory was created for root.
    [join(locked, 'key'), 'cannot create the Nostr key file (EACCES)'],
    [join(directory(), 'missing', 'key'), 'cannot create the Nostr key file (ENOENT)'],
    [garbled, 'the Nostr key file does not hold a key'],
  ]) {
    const server = await run({ ...ZAPS, NOSTR_KEY_FILE: keyFile });
    const events = server.lines().map((line) => line.event);
    assert.deepEqual(server.lines().find((line) => line.event === 'nostr-disabled'), {
      time: server.lines().find((line) => line.event === 'nostr-disabled').time,
      event: 'nostr-disabled',
      error,
    });
    assert.ok(!events.includes('nostr-enabled'));
    for (const port of [server.port, server.statusPort]) {
      const body = await server.lookup(port);
      assert.equal(body.tag, 'payRequest');
      assert.equal(body.callback, 'https://pay.example.org/lnurlp/sats/callback');
      assert.equal('allowsNostr' in body, false);
      assert.equal('nostrPubkey' in body, false);
    }
    // The callback still answers: here phoenixd is down, hence the 502, not a crash.
    const callback = await fetch('http://127.0.0.1:' + server.port + '/lnurlp/sats/callback?amount=21000');
    assert.equal(callback.status, 502);
    assert.equal(await server.stop(), 0);
  }
  chmodSync(locked, 0o700);
  assert.deepEqual(readdirSync(locked), []);
  assert.equal(readFileSync(garbled, 'utf8'), 'not a key\n');
});

test('without a key file the server says nothing about Nostr', async () => {
  const server = await run({});
  assert.ok(!server.output.text.includes('nostr'));
  assert.equal('allowsNostr' in (await server.lookup(server.port)), false);
  assert.equal(await server.stop(), 0);
});

// --- the hook umbrelOS runs before the containers start ----------------------

function appWithHook() {
  const app = join(directory(), 'app');
  mkdirSync(join(app, 'hooks'), { recursive: true });
  cpSync(HOOK_PATH, join(app, 'hooks', 'pre-start'));
  chmodSync(join(app, 'hooks', 'pre-start'), 0o755);
  return app;
}

function runHook(app, env = {}) {
  return spawnSync(join(app, 'hooks', 'pre-start'), [], {
    env: { PATH: process.env.PATH, ...env },
    encoding: 'utf8',
  });
}

const ownsAsDevice = process.getuid?.() === 1000 ? false : 'needs the uid of the device user (1000)';

test('the hook is executable, as umbrelOS only runs hooks that are', () => {
  assert.equal(statSync(HOOK_PATH).mode & 0o111, 0o111);
  assert.match(readFileSync(HOOK_PATH, 'utf8'), /^#!\/usr\/bin\/env bash\n/);
});

test('the hook creates the directory of the key for the server, after an update too', { skip: ownsAsDevice }, () => {
  // An update leaves the data directory as it was: without that directory.
  const app = appWithHook();
  mkdirSync(join(app, 'data', 'phoenixd'), { recursive: true });
  const first = runHook(app);
  assert.equal(first.status, 0, first.stderr);
  const created = statSync(join(app, 'data', 'nostr'));
  assert.equal(created.mode & 0o777, 0o700);
  assert.equal(created.uid, 1000);
  assert.equal(created.gid, 1000);

  // Run at every start: an existing key is left as it is.
  writeFileSync(join(app, 'data', 'nostr', 'key'), 'kept\n', { mode: 0o600 });
  chmodSync(join(app, 'data', 'nostr'), 0o755);
  assert.equal(runHook(app).status, 0);
  assert.equal(statSync(join(app, 'data', 'nostr')).mode & 0o777, 0o700);
  assert.equal(readFileSync(join(app, 'data', 'nostr', 'key'), 'utf8'), 'kept\n');
  assert.equal(statSync(join(app, 'data', 'nostr', 'key')).mode & 0o777, 0o600);
  // With it, the directories of the automatic transfer and of the page.
  assert.deepEqual(readdirSync(join(app, 'data')).sort(), ['nostr', 'phoenixd', 'settings', 'status', 'sweep', 'tor']);
});

test('the hook creates the directories of the transfer and of the page', { skip: ownsAsDevice }, () => {
  const app = appWithHook();
  mkdirSync(join(app, 'data', 'phoenixd'), { recursive: true });
  assert.equal(runHook(app).status, 0);
  for (const name of ['sweep', 'settings', 'status']) {
    const created = statSync(join(app, 'data', name));
    assert.equal(created.mode & 0o777, 0o700, name);
    assert.equal(created.uid, 1000, name);
    assert.equal(created.gid, 1000, name);
    assert.deepEqual(readdirSync(join(app, 'data', name)), [], name);
  }

  // Run at every start: the offer and the threshold are left as they are.
  writeFileSync(join(app, 'data', 'sweep', 'offer'), 'lno1kept\n', { mode: 0o600 });
  writeFileSync(join(app, 'data', 'settings', 'sweep.json'), '{"thresholdSat":2500}\n');
  chmodSync(join(app, 'data', 'sweep'), 0o777);
  assert.equal(runHook(app).status, 0);
  assert.equal(statSync(join(app, 'data', 'sweep')).mode & 0o777, 0o700);
  assert.equal(readFileSync(join(app, 'data', 'sweep', 'offer'), 'utf8'), 'lno1kept\n');
  assert.equal(statSync(join(app, 'data', 'sweep', 'offer')).mode & 0o777, 0o600);
  assert.equal(readFileSync(join(app, 'data', 'settings', 'sweep.json'), 'utf8'), '{"thresholdSat":2500}\n');
});

test('the hook leaves the file of phoenixd ready to be mounted, and never touches a written one', { skip: ownsAsDevice }, () => {
  // Docker makes a directory of a file that is not there: phoenixd could
  // not start. Before its first start the file is there, empty.
  const app = appWithHook();
  mkdirSync(join(app, 'data', 'phoenixd'), { recursive: true });
  assert.equal(runHook(app).status, 0);
  const conf = join(app, 'data', 'phoenixd', 'phoenix.conf');
  assert.equal(statSync(conf).isFile(), true);
  assert.equal(statSync(conf).size, 0);
  assert.equal(statSync(conf).mode & 0o777, 0o600);
  assert.equal(statSync(conf).uid, 1000);
  assert.deepEqual(readdirSync(join(app, 'data', 'phoenixd')), ['phoenix.conf']);

  // After an update the file holds the passwords: it is not rewritten.
  writeFileSync(conf, 'http-password=kept\n');
  writeFileSync(join(app, 'data', 'phoenixd', 'seed.dat'), 'kept too\n', { mode: 0o600 });
  const { ino } = statSync(conf);
  assert.equal(runHook(app).status, 0);
  assert.equal(readFileSync(conf, 'utf8'), 'http-password=kept\n');
  assert.equal(statSync(conf).ino, ino);
  assert.equal(readFileSync(join(app, 'data', 'phoenixd', 'seed.dat'), 'utf8'), 'kept too\n');

  // The directory of phoenixd is never created by the hook: the app ships it.
  const bare = appWithHook();
  assert.equal(runHook(bare).status, 0);
  assert.equal(existsSync(join(bare, 'data', 'phoenixd')), false);
});

test('the hook follows no symbolic link for the transfer either', { skip: ownsAsDevice }, () => {
  const target = directory();
  chmodSync(target, 0o755);
  const app = appWithHook();
  mkdirSync(join(app, 'data'));
  for (const name of ['sweep', 'settings', 'status', 'phoenixd']) symlinkSync(target, join(app, 'data', name));
  const linked = runHook(app);
  assert.equal(linked.status, 0);
  assert.equal(statSync(target).mode & 0o777, 0o755);
  assert.deepEqual(readdirSync(target), []);
  // The directory that is not a link is still made ready.
  assert.equal(statSync(join(app, 'data', 'nostr')).mode & 0o777, 0o700);

  // A link in place of the file of phoenixd is left alone as well.
  const other = appWithHook();
  mkdirSync(join(other, 'data', 'phoenixd'), { recursive: true });
  const elsewhere = join(target, 'elsewhere');
  symlinkSync(elsewhere, join(other, 'data', 'phoenixd', 'phoenix.conf'));
  assert.equal(runHook(other).status, 0);
  assert.equal(existsSync(elsewhere), false);
  assert.deepEqual(readdirSync(target), []);
});

test('the app ships the file of phoenixd empty, and the new directories empty', () => {
  const app = fileURLToPath(new URL('../pandul-lightning-address/', import.meta.url));
  assert.equal(statSync(join(app, 'data', 'phoenixd', 'phoenix.conf')).size, 0);
  for (const name of ['sweep', 'settings', 'status']) {
    assert.deepEqual(readdirSync(join(app, 'data', name)), ['.gitkeep'], name);
  }
});

test('the hook creates the directory of Tor the same way, and leaves what Tor wrote', { skip: ownsAsDevice }, () => {
  const app = appWithHook();
  mkdirSync(join(app, 'data'), { recursive: true });
  assert.equal(runHook(app).status, 0);
  const created = statSync(join(app, 'data', 'tor'));
  // Tor refuses a data directory that others can read.
  assert.equal(created.mode & 0o777, 0o700);
  assert.equal(created.uid, 1000);
  assert.equal(created.gid, 1000);
  writeFileSync(join(app, 'data', 'tor', 'state'), 'guards\n', { mode: 0o600 });
  assert.equal(runHook(app).status, 0);
  assert.equal(readFileSync(join(app, 'data', 'tor', 'state'), 'utf8'), 'guards\n');

  // A link in place of one directory leaves the other one served.
  const target = directory();
  const other = appWithHook();
  mkdirSync(join(other, 'data'));
  symlinkSync(target, join(other, 'data', 'tor'));
  const linked = runHook(other);
  assert.equal(linked.status, 0);
  assert.match(linked.stderr, /data\/tor is a symbolic link/);
  assert.deepEqual(readdirSync(target), []);
  assert.equal(statSync(join(other, 'data', 'nostr')).mode & 0o777, 0o700);
});

test('the hook follows the data directory umbrelOS names', { skip: ownsAsDevice }, () => {
  const app = appWithHook();
  const elsewhere = directory();
  assert.equal(runHook(app, { APP_DATA_ROOT: elsewhere }).status, 0);
  assert.equal(statSync(join(elsewhere, 'nostr')).mode & 0o777, 0o700);
  assert.equal(existsSync(join(app, 'data')), false);
});

test('the hook never follows a symbolic link', { skip: ownsAsDevice }, () => {
  const target = directory();
  chmodSync(target, 0o755);

  const app = appWithHook();
  mkdirSync(join(app, 'data'));
  symlinkSync(target, join(app, 'data', 'nostr'));
  const linked = runHook(app);
  assert.equal(linked.status, 0);
  assert.match(linked.stderr, /symbolic link/);
  assert.equal(statSync(target).mode & 0o777, 0o755);
  assert.deepEqual(readdirSync(target), []);

  const other = appWithHook();
  symlinkSync(target, join(other, 'data'));
  assert.equal(runHook(other).status, 0);
  assert.deepEqual(readdirSync(target), []);
  assert.equal(statSync(target).mode & 0o777, 0o755);
});
