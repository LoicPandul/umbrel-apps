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
// SHA-256 of the metadata the app announces, computed outside this code
// (printf '%s' '<metadata>' | sha256sum): what every plain invoice commits to.
const METADATA_HASH = '047a78388bc9fd7f56cea746a439801d3e20a1d4805a243ed7b5b616a13093ee';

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

test('the app has its six services', { skip }, () => {
  assert.deepEqual(Object.keys(services).sort(), ['dashboard', 'lnurl', 'phoenixd', 'sweep', 'tor', 'tunnel']);
});

test('every image is pinned by digest', { skip }, () => {
  for (const [name, service] of Object.entries(services)) {
    assert.match(service.image, /^[\w./-]+:[\w.-]+@sha256:[0-9a-f]{64}$/, name);
    assert.doesNotMatch(service.image, /:latest@/, name);
  }
});

// The oldest release of each program the app may ship. An image moves forward
// from there, never back.
const OLDEST = {
  'acinq/phoenixd': [0, 9, 5],
  node: [26, 15, 1],
  'ghcr.io/getumbrel/tor': [0, 4, 9, 14],
};

test('no image is older than the oldest release the app may ship', { skip }, () => {
  const older = (version, floor) => {
    const index = floor.findIndex((part, position) => version[position] !== part);
    return index !== -1 && !(version[index] > floor[index]);
  };
  assert.ok(older([26, 14, 9], [26, 15, 0]) && !older([26, 15, 0], [26, 15, 0]) && !older([27, 0, 0], [26, 15, 0]));
  for (const [program, floor] of Object.entries(OLDEST)) {
    const users = Object.entries(services).filter(([, service]) => service.image.startsWith(program + ':'));
    assert.ok(users.length > 0, 'no container runs ' + program);
    for (const [name, service] of users) {
      const version = /:([\d.]+)/.exec(service.image)[1].split('.').map(Number);
      assert.ok(!older(version, floor), name + ' runs ' + program + ' ' + version.join('.') + ', older than ' + floor.join('.'));
    }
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

test('phoenixd is reachable by the containers of the app only', { skip }, () => {
  assert.deepEqual(networksOf('phoenixd'), ['phoenixd']);
  assert.deepEqual(membersOf('phoenixd'), ['dashboard', 'lnurl', 'phoenixd', 'sweep']);
  for (const name of ['dashboard', 'lnurl', 'sweep']) {
    assert.equal(
      services[name].environment.PHOENIXD_URL,
      'http://' + addressOf('phoenixd', 'phoenixd') + ':9740',
      name,
    );
  }
  // Each has its own address there, inside the subnet.
  const addresses = membersOf('phoenixd').map((name) => addressOf(name, 'phoenixd'));
  assert.equal(new Set(addresses).size, 4);
  for (const address of addresses) assert.match(address, /^10\.47\.83\.[2-6]$/);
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
  // The page of the device is served by another container: this server has
  // no second listener, and the gateway of the device is not sent to it.
  assert.equal(environment.STATUS_PORT, undefined);
  assert.equal(environment.STATUS_BIND_ADDRESS, undefined);
  for (const [network, address] of Object.entries(services.lnurl.networks)) {
    assert.doesNotMatch(text, new RegExp('APP_HOST: ' + (address?.ipv4_address ?? 'lnurl') + '$', 'm'), network);
  }
  assert.doesNotMatch(text, /APP_HOST: .*lnurl/);
  // Its three networks are private to the app: it has no address on the one
  // all apps share.
  assert.deepEqual(networksOf('lnurl'), ['phoenixd', 'tor', 'tunnel']);
  assert.equal(services.lnurl.networks.default, undefined);
});

test('no container of the app is on the network all apps share', { skip }, () => {
  // umbrelOS names that network `default` for every app. A service that
  // lists no network, or lists that one, would be put on it.
  for (const [name, service] of Object.entries(services)) {
    assert.ok(networksOf(name).length > 0, name + ' lists no network');
    assert.ok(!networksOf(name).includes('default'), name);
    assert.equal(service.network_mode, undefined, name);
    for (const membership of Object.values(service.networks)) {
      assert.match(String(membership?.ipv4_address), /^10\.47\.83\.\d+$/, name);
    }
  }
  assert.deepEqual(membersOf('default'), []);
  assert.equal(model.networks.default, undefined);
  assert.doesNotMatch(text, /^\s+default:/m);
  // Neither is one reached by its name or by the address it has there.
  assert.doesNotMatch(text, /umbrel_main_network|external:|10\.21\.\d+\.\d+/);
});

test('the payer reads the message of the compose file, byte for byte', { skip }, async () => {
  const { loadConfig, sha256Hex } = await import('./helpers/load-server.mjs');
  const description = services.lnurl.environment.LNURL_DESCRIPTION;
  const name = 'Lo' + String.fromCodePoint(0xef) + 'c';
  assert.equal(description, 'Sats for ' + name + ' (Pandul). Thanks!');
  // One code point for the accented letter, two bytes in UTF-8: a wallet
  // hashes these bytes, and the website must serve the same ones.
  assert.equal(description, description.normalize('NFC'));
  assert.equal(Buffer.from(description, 'utf8').length, description.length + 1);
  assert.ok(Buffer.from(description, 'utf8').includes(Buffer.from([0xc3, 0xaf])));
  const config = loadConfig(services.lnurl.environment);
  assert.equal(
    config.metadata,
    '[["text/identifier","sats@pandul.fr"],["text/plain","Sats for ' + name + ' (Pandul). Thanks!"]]',
  );
  // The accented letter stays as it is in the string that is hashed: no
  // JSON escape, which would be other bytes and another hash.
  assert.doesNotMatch(config.metadata, /\\u/);
  assert.equal(config.metadataHash, sha256Hex(config.metadata));
  assert.equal(config.metadataHash, METADATA_HASH);
});

test('each secret is mounted or passed where it is needed, nowhere else', { skip }, () => {
  assert.deepEqual(mountsOf('phoenixd'), [APP_DATA_DIR + '/data/phoenixd']);
  assert.deepEqual(mountsOf('lnurl'), [APP_DATA_DIR + '/lnurl-server.mjs', APP_DATA_DIR + '/data/nostr']);
  assert.deepEqual(mountsOf('tunnel'), [APP_DATA_DIR + '/data/tunnel']);
  // Tor holds its own state and nothing of the app.
  assert.deepEqual(mountsOf('tor'), [APP_DATA_DIR + '/data/tor']);
  assert.equal(services.tor.environment.HOME, '/tmp');
  assert.deepEqual(Object.keys(services.tor.environment), ['HOME']);
  assert.equal(services.lnurl.volumes[0].read_only, true);
  assert.equal(services.tunnel.volumes[0].read_only, true);
  assert.equal(services.lnurl.read_only, true);
  assert.equal(services.tunnel.read_only, true);

  const holders = Object.entries(services)
    .filter(([, service]) => JSON.stringify(service).includes(APP_SEED))
    .map(([name]) => name)
    .sort();
  // The limited-access password: phoenixd, which checks it, and its two readers.
  assert.deepEqual(holders, ['dashboard', 'lnurl', 'phoenixd']);
  assert.equal(services.lnurl.environment.PHOENIXD_PASSWORD, APP_SEED);
  assert.equal(services.dashboard.environment.PHOENIXD_PASSWORD, APP_SEED);
  assert.deepEqual(services.phoenixd.command.slice(0, 2), ['--http-password-limited-access', APP_SEED]);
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
  // A part of the burst is kept for the payers when a few clients take the
  // rest, and what is left holds more than one client may take at once.
  assert.ok(rate('GLOBAL_RESERVE') > 0);
  assert.ok(rate('GLOBAL_BURST') - rate('GLOBAL_RESERVE') > rate('PER_CLIENT_BURST'));
});

test('the containers that take requests have a memory ceiling', { skip }, () => {
  for (const name of ['lnurl', 'tunnel', 'tor', 'dashboard', 'sweep']) {
    assert.ok(Number(services[name].mem_limit) > 0, name);
  }
});

// --- the automatic transfer and the page of the app --------------------------

const DATA = APP_DATA_DIR + '/data';
const volumesOf = (name) =>
  (services[name]?.volumes ?? []).map((volume) => [volume.source, volume.target, volume.read_only === true ? 'ro' : 'rw']);
const holdersOf = (path) =>
  Object.keys(services)
    .filter((name) => mountsOf(name).some((source) => source === path || source.startsWith(path + '/')))
    .sort();

test('the transfer holds the full-access password and nothing else of phoenixd', { skip }, () => {
  assert.deepEqual(volumesOf('sweep'), [
    [APP_DATA_DIR + '/sweep.mjs', '/app/sweep.mjs', 'ro'],
    [DATA + '/phoenixd/phoenix.conf', '/phoenixd/phoenix.conf', 'ro'],
    [DATA + '/sweep', '/offer', 'ro'],
    [DATA + '/settings', '/settings', 'ro'],
    [DATA + '/status', '/status', 'rw'],
  ]);
  // The directory of phoenixd, where the seed is, is mounted by phoenixd
  // alone; of what is in it, one file is mounted elsewhere, by the transfer.
  assert.deepEqual(holdersOf(DATA + '/phoenixd'), ['phoenixd', 'sweep']);
  const inside = Object.keys(services).flatMap((name) =>
    mountsOf(name).filter((source) => source.startsWith(DATA + '/phoenixd')).map((source) => name + ' ' + source),
  );
  assert.deepEqual(inside.sort(), ['phoenixd ' + DATA + '/phoenixd', 'sweep ' + DATA + '/phoenixd/phoenix.conf']);
  // No container mounts the data of the app as a whole.
  for (const name of Object.keys(services)) {
    for (const source of mountsOf(name)) assert.ok(source !== APP_DATA_DIR && source !== DATA, name);
  }
  // The password is read from that file, never passed in the compose file.
  assert.doesNotMatch(JSON.stringify(services.sweep), new RegExp(APP_SEED));
  assert.doesNotMatch(text, /http-password=|PHOENIXD_FULL|FULL_ACCESS/i);
  assert.equal(services.sweep.environment.PHOENIXD_PASSWORD, undefined);
  assert.equal(services.sweep.environment.PHOENIXD_CONF_FILE, '/phoenixd/phoenix.conf');
});

test('the transfer listens on no port and talks to phoenixd alone', { skip }, () => {
  assert.deepEqual(networksOf('sweep'), ['phoenixd']);
  assert.equal(services.sweep.ports, undefined);
  assert.equal(services.sweep.expose, undefined);
  assert.equal(services.sweep.read_only, true);
  assert.equal(services.sweep.user, '1000:1000');
  for (const name of ['PORT', 'BIND_ADDRESS', 'STATUS_PORT']) {
    assert.equal(services.sweep.environment[name], undefined, name);
  }
  // The gateway of the device is sent to another container.
  assert.doesNotMatch(text, new RegExp('APP_HOST: ' + addressOf('sweep', 'phoenixd').replaceAll('.', '\\.') + '$', 'm'));
});

test('the destination of the transfer is a file the transfer alone can read', { skip }, () => {
  assert.deepEqual(holdersOf(DATA + '/sweep'), ['sweep']);
  assert.equal(services.sweep.environment.SWEEP_OFFER_FILE, '/offer/offer');
  // It comes from that file: no offer, and no other destination, is in the compose file.
  assert.doesNotMatch(text, /lno1|lnbc|lnurl1|bc1[a-z0-9]{20}/i);
  const names = Object.values(services).flatMap((service) => Object.keys(service.environment ?? {}));
  assert.deepEqual(names.filter((name) => /OFFER|DESTINATION|ADDRESS$/.test(name)).sort(), [
    'BIND_ADDRESS',
    'BIND_ADDRESS',
    'SWEEP_OFFER_FILE',
  ]);
});

test('the page writes the threshold, the transfer writes its report, and neither the other', { skip }, () => {
  assert.deepEqual(volumesOf('dashboard'), [
    [APP_DATA_DIR + '/dashboard.mjs', '/app/dashboard.mjs', 'ro'],
    [DATA + '/settings', '/settings', 'rw'],
    [DATA + '/status', '/status', 'ro'],
  ]);
  assert.deepEqual(holdersOf(DATA + '/settings'), ['dashboard', 'sweep']);
  assert.deepEqual(holdersOf(DATA + '/status'), ['dashboard', 'sweep']);
  assert.equal(services.dashboard.read_only, true);
  assert.equal(services.dashboard.user, '1000:1000');
  for (const name of ['SWEEP_SETTINGS_FILE', 'SWEEP_STATUS_FILE', 'SWEEP_THRESHOLD_SAT']) {
    assert.equal(services.dashboard.environment[name], services.sweep.environment[name], name);
  }
  assert.equal(services.sweep.environment.SWEEP_THRESHOLD_SAT, '1000');
});

test('the page is on a network of its own and answers the gateway of the device alone', { skip }, () => {
  assert.deepEqual(networksOf('dashboard'), ['dashboard', 'phoenixd']);
  // No other container is on that network, and the page is not on the one
  // all apps share.
  assert.deepEqual(membersOf('dashboard'), ['dashboard']);
  assert.deepEqual(membersOf('default'), []);
  const { environment } = services.dashboard;
  const [subnet] = model.networks.dashboard.ipam.config;
  assert.equal(environment.BIND_ADDRESS, addressOf('dashboard', 'dashboard'));
  // The gateway of umbrelOS runs on the device, which has the first address
  // of the network: the only peer the page answers.
  assert.equal(environment.ALLOWED_PEER, subnet.gateway);
  assert.equal(subnet.gateway, '10.47.83.17');
  assert.notEqual(environment.ALLOWED_PEER, environment.BIND_ADDRESS);
  assert.equal(services.dashboard.ports, undefined);
  // The gateway is sent there, and it asks for a session of the device.
  assert.match(text, new RegExp('^      APP_HOST: ' + environment.BIND_ADDRESS.replaceAll('.', '\\.') + '$', 'm'));
  assert.match(text, new RegExp('^      APP_PORT: ' + environment.PORT + '$', 'm'));
  assert.match(text, /^      PROXY_AUTH_ADD: "true"$/m);
  assert.doesNotMatch(text, /PROXY_AUTH_WHITELIST|PROXY_AUTH_ADD: "?false|PROXY_TRUST_UPSTREAM/);
});

test('the network of the page comes after the first two, and none of the three is internal', { skip }, () => {
  const subnets = ['phoenixd', 'tunnel', 'dashboard'].map((name) => model.networks[name].ipam.config[0].subnet);
  assert.deepEqual(subnets, ['10.47.83.0/29', '10.47.83.8/29', '10.47.83.16/29']);
  for (const name of ['phoenixd', 'tunnel', 'dashboard']) assert.notEqual(model.networks[name].internal, true, name);
  assert.match(addressOf('dashboard', 'dashboard'), /^10\.47\.83\.(18|19|2[0-2])$/);
});

test('the LNURL server, which the Internet reaches, gained no right', { skip }, () => {
  const { environment } = services.lnurl;
  assert.deepEqual(Object.keys(environment).filter((name) => /^SWEEP_|CONF_FILE|OFFER/.test(name)), []);
  assert.deepEqual(holdersOf(DATA + '/sweep').includes('lnurl'), false);
  assert.deepEqual(holdersOf(DATA + '/settings').includes('lnurl'), false);
  assert.deepEqual(holdersOf(DATA + '/status').includes('lnurl'), false);
  // Nothing new is carried by the tunnel.
  assert.deepEqual(membersOf('tunnel'), ['lnurl', 'tunnel']);
});

test('the transfer and the page accept the configuration of the compose file', { skip }, async () => {
  const { loadTemplate } = await import('./helpers/load-template.mjs');
  const sweep = (await loadTemplate('sweep.mjs')).module.loadConfig(services.sweep.environment);
  assert.equal(sweep.defaultThresholdSat, 1000);
  assert.equal(sweep.reportedChain, 'mainnet');
  assert.equal(sweep.offerFile, '/offer/offer');
  const page = (await loadTemplate('dashboard.mjs')).module.loadConfig(services.dashboard.environment);
  assert.equal(page.defaultThresholdSat, 1000);
  assert.equal(page.identifier, 'sats@pandul.fr');
  assert.equal(page.allowedPeer, '10.47.83.17');
  assert.equal(page.bindAddress, '10.47.83.18');
  assert.equal(page.port, 8082);
  assert.equal(page.settingsFile, sweep.settingsFile);
  assert.equal(page.statusFile, sweep.statusFile);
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

test('zap receipts have one way out: a Tor that the LNURL server alone can ask', { skip }, () => {
  const { command } = services.tor;
  const option = (name) => {
    assert.equal(command.filter((word) => word === name).length, 1, name + ' is set once');
    return command[command.indexOf(name) + 1];
  };
  // Off the network all apps share, like phoenixd and the tunnel.
  assert.deepEqual(networksOf('tor'), ['tor', 'tor-out']);
  assert.deepEqual(membersOf('tor'), ['lnurl', 'tor']);
  assert.deepEqual(membersOf('tor-out'), ['tor']);
  // The network of the SOCKS port leads nowhere else.
  assert.equal(model.networks.tor.internal, true);

  // The server is told the address Tor listens on, on that network, and Tor
  // answers the address of the server and no other.
  const tor = addressOf('tor', 'tor');
  const lnurl = addressOf('lnurl', 'tor');
  assert.ok(tor && lnurl);
  assert.equal(services.lnurl.environment.NOSTR_PROXY, 'socks5h://' + tor + ':9050');
  assert.equal(option('--SocksPort'), tor + ':9050');
  assert.equal(option('--SocksPolicy'), 'accept ' + lnurl + ',reject *');
  // Nobody drives this Tor, and it refuses a name resolved outside of it.
  assert.equal(option('--ControlPort'), '0');
  assert.equal(option('--SafeSocks'), '1');
  assert.equal(option('--ClientOnly'), '1');
  assert.equal(option('--DataDirectory'), services.tor.volumes[0].target);
  // No other door: every option of the command line is one of these.
  const names = command.filter((word) => word.startsWith('-'));
  assert.deepEqual(names, [
    '--DataDirectory', '--SocksPort', '--SocksPolicy', '--ControlPort',
    '--SafeSocks', '--ClientOnly', '--AvoidDiskWrites', '--Log',
  ]);
  assert.equal(services.tor.user, '1000:1000');
  assert.equal(services.tor.read_only, true);
  // The image starts tor itself: its entry point is not replaced.
  assert.ok(services.tor.entrypoint == null);

  // The Tor that umbrelOS shares between all apps is not the one used.
  assert.doesNotMatch(text, /TOR_PROXY|TOR_PASSWORD|10\.21\.21\./);
});

test('the networks of the app do not overlap', { skip }, () => {
  const subnets = Object.entries(model.networks)
    .filter(([name]) => name !== 'default')
    .map(([name, network]) => [name, network.ipam.config[0].subnet]);
  assert.deepEqual(subnets.map(([name]) => name).sort(), ['dashboard', 'phoenixd', 'tor', 'tor-out', 'tunnel']);
  const starts = subnets.map(([name, subnet]) => {
    const match = /^10\.47\.83\.(\d+)\/29$/.exec(subnet);
    assert.ok(match, name + ' is ' + subnet);
    assert.equal(Number(match[1]) % 8, 0, subnet);
    return Number(match[1]);
  });
  assert.equal(new Set(starts).size, starts.length);
  // Every fixed address is inside the network it is given on.
  for (const [name, service] of Object.entries(services)) {
    for (const [network, membership] of Object.entries(service.networks)) {
      const address = membership?.ipv4_address;
      if (!address) continue;
      const start = Number(/(\d+)\/29$/.exec(model.networks[network].ipam.config[0].subnet)[1]);
      const last = Number(address.split('.')[3]);
      assert.ok(last > start + 1 && last < start + 7, name + ' on ' + network + ': ' + address);
    }
  }
  // Only the network of the SOCKS port is internal: the others need the Internet.
  const internal = Object.entries(model.networks).filter(([, network]) => network.internal === true).map(([name]) => name);
  assert.deepEqual(internal, ['tor']);
});

test('the server accepts the configuration of the compose file', { skip }, async () => {
  const { loadConfig } = await import('./helpers/load-server.mjs');
  const config = loadConfig(services.lnurl.environment);
  assert.deepEqual(config.nostrProxy, { host: addressOf('tor', 'tor'), port: 9050 });
  assert.equal(config.nostrKeyFile, '/nostr/key');
  assert.deepEqual(
    config.nostrRelays.map((relay) => relay.replace(/\/$/, '')),
    services.lnurl.environment.NOSTR_RELAYS.split(' '),
  );
  assert.equal(config.identifier, 'sats@pandul.fr');
});
