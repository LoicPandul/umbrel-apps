// A request made from the device itself, the way the gateway of umbrelOS
// reaches the page of the app: from the machine that runs Docker, whose
// address on each network of the app is the first one of that network.
//
// With Docker as root, that machine is the host of this script. Rootless
// Docker keeps its networks in a network namespace of its own: the request
// is made from inside it.

import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const HTTP =
  'const [url, method, headers, body] = process.argv.slice(1);' +
  'fetch(url, { method, headers: JSON.parse(headers), body: body || undefined, redirect: "manual", signal: AbortSignal.timeout(6000) })' +
  '.then(async (answer) => console.log(JSON.stringify({ status: answer.status, location: answer.headers.get("location"),' +
  ' csp: answer.headers.get("content-security-policy"), text: await answer.text() })),' +
  ' () => console.log(JSON.stringify({ status: "closed" })));';

function insideDockerNetwork() {
  const options = execFileSync('docker', ['info', '--format', '{{.SecurityOptions}}'], { encoding: 'utf8' });
  if (!options.includes('rootless')) return [];
  const state = join(process.env.XDG_RUNTIME_DIR ?? '/run/user/' + process.getuid(), 'dockerd-rootless');
  const pid = readFileSync(join(state, 'child_pid'), 'utf8').trim();
  const enter = ['nsenter', '--user', '--preserve-credentials', '--mount', '--target', pid];
  // Newer versions keep the networks in a namespace detached from that process.
  return existsSync(join(state, 'netns')) ? [...enter, 'nsenter', '--net=' + join(state, 'netns')] : [...enter, '--net'];
}

const prefix = insideDockerNetwork();

export function fromDevice(url, { method = 'GET', headers = {}, body = '' } = {}) {
  const [command, ...args] = [...prefix, process.execPath, '-e', HTTP, url, method, JSON.stringify(headers), body];
  return JSON.parse(execFileSync(command, args, { encoding: 'utf8' }));
}

// The same request from a container put on a network of Docker.
export function fromNetwork(image, network, url, { method = 'GET', headers = {}, body = '' } = {}) {
  return JSON.parse(
    execFileSync(
      'docker',
      ['run', '--rm', '--network', network, '--entrypoint', 'node', image, '-e', HTTP, url, method, JSON.stringify(headers), body],
      { encoding: 'utf8' },
    ),
  );
}
