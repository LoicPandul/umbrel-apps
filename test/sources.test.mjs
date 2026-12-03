// What a reviewer reads must be what runs: no file of the repository holds a
// character that cannot be seen or that reorders the text around it.

import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

const ROOT = fileURLToPath(new URL('..', import.meta.url));

// Format characters (joiners, direction marks and overrides), line and
// paragraph separators, spaces other than the plain one, and control
// characters other than the line feed.
const HIDDEN = /[\p{Cf}\p{Zl}\p{Zp}\u00a0\u1680\u2000-\u200a\u202f\u205f\u3000]|(?!\n)\p{Cc}/u;

function* files(directory) {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (!entry.isDirectory()) yield path;
    else if (!entry.name.startsWith('.') && entry.name !== 'node_modules') yield* files(path);
  }
}

test('no file holds an invisible or text-reordering character', () => {
  const offenders = [];
  for (const path of files(ROOT)) {
    readFileSync(path, 'utf8')
      .split('\n')
      .forEach((line, index) => {
        if (HIDDEN.test(line)) offenders.push(relative(ROOT, path) + ':' + (index + 1));
      });
  }
  assert.deepEqual(offenders, []);
});
