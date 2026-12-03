// The compose file as Docker reads it: which container can reach which, and
// what each one holds. Skipped when `docker compose` is not installed.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

const COMPOSE_PATH = fileURLToPath(
  new URL('../pandul-lightning-address/docker-compose.yml', import.meta.url),
);
const APP_DATA_DIR = '/umbrel/app-data/pandul-lightning-address';
const APP_SEED = 'a'.repeat(64);

function readModel() {
  // umbrelOS takes `app_proxy` out before Docker sees the file: it has no image.
  const override = join(mkdtempSync(join(tmpdir(), 'compose-')), 'no-proxy.yml');
  writeFileSync(override, 'services:\n  app_proxy: !reset null\n');
  const result = spawnSync(
    'docker',
    ['compose', '--project-name', 'pandul-lightning-address', '--file', COMPOSE_PATH, '--file', override, 'config', '--format', 'json'],
    { env: { ...process.env, APP_DATA_DIR, APP_SEED }, encoding: 'utf8' },
  );
  if (result.error?.code === 'ENOENT') return null;
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}

const model = readModel();
const text = readFileSync(COMPOSE_PATH, 'utf8');
const services = model?.services ?? {};
const skip = model === null ? 'docker compose is not installed' : false;

const networksOf = (name) => Object.keys(services[name]?.networks ?? {}).sort();
const membersOf = (network) => Object.keys(services).filter((name) => networksOf(name).includes(network)).sort();
const addressOf = (name, network) => services[name]?.networks?.[network]?.ipv4_address;
const mountsOf = (name) => (services[name]?.volumes ?? []).map((volume) => volume.source);

test('the app has its three services', { skip }, () => {
  assert.deepEqual(Object.keys(services).sort(), ['lnurl', 'phoenixd', 'tunnel']);
});

test('every image is pinned by digest', { skip }, () => {
  for (const [name, service] of Object.entries(services)) {
    assert.match(service.image, /^[\w./-]+:[\w.-]+@sha256:[0-9a-f]{64}$/, name);
    assert.doesNotMatch(service.image, /:latest@/, name);
  }
});

test('no container is privileged, on the host network or publishes a port', { skip }, () => {
  for (const [name, service] of Object.entries(services)) {
    assert.equal(service.privileged, undefined, name);
    assert.equal(service.network_mode, undefined, name);
    assert.equal(service.pid, undefined, name);
    assert.equal(service.ports, undefined, name);
    assert.equal(service.cap_add, undefined, name);
    assert.equal(service.devices, undefined, name);
    assert.deepEqual(service.cap_drop, ['ALL'], name);
    assert.deepEqual(service.security_opt, ['no-new-privileges:true'], name);
  }
});

test('phoenixd is reachable by the LNURL server only', { skip }, () => {
  assert.deepEqual(networksOf('phoenixd'), ['phoenixd']);
  assert.deepEqual(membersOf('phoenixd'), ['lnurl', 'phoenixd']);
  assert.equal(
    services.lnurl.environment.PHOENIXD_URL,
    'http://' + addressOf('phoenixd', 'phoenixd') + ':9740',
  );
});

test('the tunnel reaches the LNURL server and nothing else of the device', { skip }, () => {
  // Off the network that all apps share, where any app could read its traffic.
  assert.deepEqual(networksOf('tunnel'), ['tunnel']);
  assert.deepEqual(membersOf('tunnel'), ['lnurl', 'tunnel']);
  assert.equal(services.tunnel.extra_hosts, undefined);
});

test('invoices are served to the tunnel only', { skip }, () => {
  const { environment } = services.lnurl;
  // Listening on the tunnel network alone, and for the tunnel alone.
  assert.equal(environment.BIND_ADDRESS, addressOf('lnurl', 'tunnel'));
  assert.equal(environment.ALLOWED_PEER, addressOf('tunnel', 'tunnel'));
  assert.ok(addressOf('lnurl', 'tunnel') && addressOf('tunnel', 'tunnel'));
  // The device's own page gets the listener that creates no invoice.
  assert.ok(environment.STATUS_PORT);
  assert.notEqual(environment.STATUS_PORT, environment.PORT ?? '8080');
  assert.match(text, new RegExp('^      APP_PORT: ' + environment.STATUS_PORT + '$', 'm'));
  assert.deepEqual(networksOf('lnurl'), ['default', 'phoenixd', 'tunnel']);
  assert.equal(services.lnurl.networks.default?.aliases, undefined);
});

test('each secret is mounted or passed where it is needed, nowhere else', { skip }, () => {
  assert.deepEqual(mountsOf('phoenixd'), [APP_DATA_DIR + '/data/phoenixd']);
  assert.deepEqual(mountsOf('lnurl'), [APP_DATA_DIR + '/lnurl-server.mjs', APP_DATA_DIR + '/data/nostr']);
  assert.deepEqual(mountsOf('tunnel'), [APP_DATA_DIR + '/data/tunnel']);
  assert.equal(services.lnurl.volumes[0].read_only, true);
  assert.equal(services.tunnel.volumes[0].read_only, true);
  assert.equal(services.lnurl.read_only, true);
  assert.equal(services.tunnel.read_only, true);

  const holders = Object.entries(services)
    .filter(([, service]) => JSON.stringify(service).includes(APP_SEED))
    .map(([name]) => name)
    .sort();
  assert.deepEqual(holders, ['lnurl', 'phoenixd']);
  assert.equal(services.lnurl.environment.PHOENIXD_PASSWORD, APP_SEED);
  // The tunnel token comes from a file, never from the compose file.
  assert.ok(services.tunnel.command.includes('--token-file'));
  assert.doesNotMatch(JSON.stringify(services.tunnel), /TUNNEL_TOKEN"|--token"/);
});

test('the tunnel keeps its diagnostics to itself', { skip }, () => {
  const { command } = services.tunnel;
  const metrics = command[command.indexOf('--metrics') + 1];
  assert.match(metrics, /^127\.0\.0\.1:\d+$/);
  assert.ok(command.includes('--no-autoupdate'));
});

test('the invoices of a day of abuse stay small on the disk', { skip }, () => {
  const { environment } = services.lnurl;
  const rate = (name) => Number(environment['INVOICE_RATE_' + name]);
  // phoenixd never deletes an invoice: about 6 kB each, measured on 0.9.3.
  const perDay = rate('GLOBAL_BURST') + rate('GLOBAL_PER_MINUTE') * 60 * 24;
  assert.ok(perDay <= 10_000, perDay + ' invoices a day');
  // No client can take the whole budget alone.
  assert.ok(rate('PER_CLIENT_PER_MINUTE') < rate('GLOBAL_PER_MINUTE'));
  assert.ok(rate('PER_CLIENT_BURST') < rate('GLOBAL_BURST'));
});

test('the containers that take requests have a memory ceiling', { skip }, () => {
  for (const name of ['lnurl', 'tunnel']) {
    assert.ok(Number(services[name].mem_limit) > 0, name);
  }
});

test('phoenixd runs with explicit liquidity limits', { skip }, () => {
  const { command } = services.phoenixd;
  const option = (name) => command[command.indexOf(name) + 1];
  assert.equal(option('--auto-liquidity'), '2m');
  assert.equal(option('--max-fee-credit'), '50k');
  assert.ok(Number(option('--max-mining-fee')) >= 5000 && Number(option('--max-mining-fee')) <= 20000);
});

test('the key of the zap receipts is held by the LNURL server alone', { skip }, () => {
  const nostr = APP_DATA_DIR + '/data/nostr';
  const holders = Object.keys(services).filter((name) => mountsOf(name).some((source) => source.startsWith(nostr)));
  assert.deepEqual(holders, ['lnurl']);
  // The server creates the key itself: the one mount it may write to.
  const [code, key] = services.lnurl.volumes;
  assert.equal(code.read_only, true);
  assert.equal(key.target, '/nostr');
  assert.notEqual(key.read_only, true);
  assert.equal(services.lnurl.environment.NOSTR_KEY_FILE, '/nostr/key');
  // The key comes from that file, never from the compose file.
  assert.doesNotMatch(text, /NOSTR_(SECRET|PRIVATE)|nsec1|npub1/i);
  const keyLike = text.split('\n').filter((line) => /\b[0-9a-f]{64}\b/.test(line.replace(/@sha256:[0-9a-f]{64}/, '')));
  assert.deepEqual(keyLike, []);
});

test('zap receipts go to a short list of relays, by name and over TLS', { skip }, () => {
  const relays = services.lnurl.environment.NOSTR_RELAYS.split(' ');
  assert.ok(relays.length >= 2 && relays.length <= 4, relays.length + ' relays');
  for (const relay of relays) {
    assert.match(relay, /^wss:\/\/[a-z0-9-]+(\.[a-z0-9-]+)+$/, relay);
  }
  assert.equal(new Set(relays).size, relays.length);
});

test('the server accepts the configuration of the compose file', { skip }, async () => {
  const { loadConfig } = await import('./helpers/load-server.mjs');
  const config = loadConfig(services.lnurl.environment);
  assert.equal(config.nostrKeyFile, '/nostr/key');
  assert.deepEqual(
    config.nostrRelays.map((relay) => relay.replace(/\/$/, '')),
    services.lnurl.environment.NOSTR_RELAYS.split(' '),
  );
  assert.equal(config.identifier, 'sats@pandul.fr');
});
