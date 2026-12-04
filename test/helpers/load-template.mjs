// Loads a program of the app the way it runs on an Umbrel: the template is
// rendered by `envsubst` first (Umbrel does `cat file.template | envsubst >
// file`), then imported. Without `envsubst` on the machine, the template is
// imported as is.

import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { renderTemplate } from './load-server.mjs';

// `name` is the file the template renders to, such as "sweep.mjs".
export async function loadTemplate(name) {
  const templatePath = fileURLToPath(
    new URL('../../pandul-lightning-address/' + name + '.template', import.meta.url),
  );
  const source = readFileSync(templatePath, 'utf8');
  const renderedPath = join(mkdtempSync(join(tmpdir(), 'app-template-')), name);
  writeFileSync(renderedPath, renderTemplate(source) ?? source);
  return { templatePath, source, renderedPath, module: await import(pathToFileURL(renderedPath).href) };
}

// What the Umbrel template pass must leave alone, for any template: returns
// the lines it would rewrite, and the text it would produce in the worst
// case, where every identifier of the source is a variable of the
// environment (null without `envsubst`).
export function templateHazards(source) {
  const offenders = source
    .split('\n')
    .map((line, index) => ({ line, number: index + 1 }))
    .filter(({ line }) => /\$[A-Za-z_{]/.test(line))
    .map(({ line, number }) => number + ': ' + line.trim());
  const hostile = { PATH: process.env.PATH };
  for (const name of new Set(source.match(/[A-Za-z_][A-Za-z0-9_]*/g))) hostile[name] = 'SUBSTITUTED';
  const imports = [...source.matchAll(/^import .* from '([^']+)';$/gm)].map((match) => match[1]);
  return {
    offenders,
    rendered: renderTemplate(source, hostile),
    foreignImports: imports.filter((specifier) => !specifier.startsWith('node:')),
    importCount: imports.length,
  };
}
