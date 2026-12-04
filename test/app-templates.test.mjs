// The transfer and the page ship as Umbrel templates, like the server: Umbrel
// pipes them through `envsubst` at install, start and update. These tests
// prove that pass leaves them intact, and that both run on Node.js alone.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

import { templateHazards } from './helpers/load-template.mjs';

const APP = new URL('../pandul-lightning-address/', import.meta.url);

for (const name of ['sweep.mjs', 'dashboard.mjs']) {
  const source = readFileSync(new URL(name + '.template', APP), 'utf8');
  const hazards = templateHazards(source);

  test(name + ' has no shell-style variable reference', () => {
    assert.deepEqual(hazards.offenders, []);
  });

  test('envsubst renders ' + name + ' unchanged, whatever the environment', (t) => {
    if (hazards.rendered === null) return t.skip('envsubst is not installed');
    assert.equal(hazards.rendered, source);
  });

  test(name + ' has no dependency outside Node.js', () => {
    assert.ok(hazards.importCount > 0);
    assert.deepEqual(hazards.foreignImports, []);
    assert.doesNotMatch(source, /\brequire\(|\bimport\(|child_process|node:vm|\beval\(|new Function/);
  });
}

test('umbrelOS renders the two programs to the files the containers mount', () => {
  const compose = readFileSync(new URL('docker-compose.yml', APP), 'utf8');
  for (const name of ['sweep.mjs', 'dashboard.mjs']) {
    assert.match(compose, new RegExp('- \\$\\{APP_DATA_DIR\\}/' + name.replace('.', '\\.') + ':/app/' + name.replace('.', '\\.') + ':ro'));
  }
  // The rendered files are never committed: they would shadow the templates.
  const ignored = readFileSync(fileURLToPath(new URL('../.gitignore', import.meta.url)), 'utf8').split('\n');
  for (const name of ['sweep.mjs', 'dashboard.mjs', 'lnurl-server.mjs']) {
    assert.ok(ignored.includes('pandul-lightning-address/' + name), name);
  }
});

test('the device backup leaves out the offer, and the manifest opens the page', () => {
  const manifest = readFileSync(new URL('umbrel-app.yml', APP), 'utf8');
  assert.match(manifest, /^backupIgnore:\n  - data\/tunnel\/token\n  - data\/sweep\/offer\n/m);
  assert.match(manifest, /^path: ""$/m);
  assert.match(manifest, /^version: "1\.3\.1"$/m);
  assert.match(manifest, /^defaultShell: phoenixd$/m);
});
