// The server ships as an Umbrel template: Umbrel pipes it through `envsubst`
// at install, start and update. These tests prove that pass leaves it intact.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

import { TEMPLATE_PATH, renderTemplate } from './helpers/load-server.mjs';

const source = readFileSync(TEMPLATE_PATH, 'utf8');

test('the source has no shell-style variable reference', () => {
  const offenders = source
    .split('\n')
    .map((line, index) => ({ line, number: index + 1 }))
    .filter(({ line }) => /\$[A-Za-z_{]/.test(line))
    .map(({ line, number }) => number + ': ' + line.trim());
  assert.deepEqual(offenders, []);
});

test('envsubst renders the source unchanged, whatever the environment', (t) => {
  // Every identifier of the source defined as a variable: the worst case.
  const hostile = { PATH: process.env.PATH };
  for (const name of new Set(source.match(/[A-Za-z_][A-Za-z0-9_]*/g))) hostile[name] = 'SUBSTITUTED';
  const rendered = renderTemplate(source, hostile);
  if (rendered === null) return t.skip('envsubst is not installed');
  assert.equal(rendered, source);
});

test('the source has no dependency outside Node.js', () => {
  const imports = [...source.matchAll(/^import .* from '([^']+)';$/gm)].map((match) => match[1]);
  assert.ok(imports.length > 0);
  assert.deepEqual(
    imports.filter((specifier) => !specifier.startsWith('node:')),
    [],
  );
});
