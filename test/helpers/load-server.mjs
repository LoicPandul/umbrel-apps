// Loads the server the way it runs on an Umbrel: the template is rendered by
// `envsubst` first (Umbrel does `cat file.template | envsubst > file`), then
// imported. Without `envsubst` on the machine, the template is imported as is.

import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const TEMPLATE_PATH = fileURLToPath(
  new URL('../../pandul-lightning-address/lnurl-server.mjs.template', import.meta.url),
);

// Returns the rendered text, or null when `envsubst` is not installed.
export function renderTemplate(source, env = process.env) {
  const result = spawnSync('envsubst', [], { input: source, env, encoding: 'utf8' });
  if (result.error?.code === 'ENOENT') return null;
  if (result.status !== 0) throw new Error('envsubst failed: ' + result.stderr);
  return result.stdout;
}

const source = readFileSync(TEMPLATE_PATH, 'utf8');
const rendered = renderTemplate(source) ?? source;
const renderedPath = join(mkdtempSync(join(tmpdir(), 'lnurl-server-')), 'lnurl-server.mjs');
writeFileSync(renderedPath, rendered);

export const RENDERED_PATH = renderedPath;

export const {
  ConfigError,
  LnurlError,
  NostrKeyError,
  PhoenixdClient,
  PhoenixdError,
  RateLimiter,
  RelayError,
  TokenBucket,
  ZapTracker,
  assertInvoiceMatches,
  buildMetadata,
  buildZapReceipt,
  callbackPath,
  clientKey,
  closeGracefully,
  createHandler,
  createHttpServer,
  decodeInvoice,
  errorBody,
  loadConfig,
  loadNostrKey,
  lookupPath,
  nestsDeeperThan,
  nostrEventId,
  parseCallbackQuery,
  parseOutsideJson,
  parseProxy,
  parseZapRequest,
  payRequest,
  publishToRelay,
  reachRelay,
  readZapRequest,
  relayKey,
  reportPhoenixd,
  schnorrPublicKey,
  schnorrSign,
  schnorrVerify,
  sha256Hex,
  zapRequestCandidates,
  zapSignatureIsValid,
} = await import(pathToFileURL(renderedPath).href);
