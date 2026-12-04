// A certificate made for one run of the tests, with the openssl command. Its
// key is worth nothing: it signs for names that do not exist, and is written
// to a directory of its own under the temporary one.

import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getCACertificates, setDefaultCACertificates } from 'node:tls';

// Returns { key, cert } in PEM, the certificate being its own authority.
export function throwawayCertificate(names) {
  const directory = mkdtempSync(join(tmpdir(), 'relay-certificate-'));
  const keyFile = join(directory, 'key.pem');
  const certFile = join(directory, 'cert.pem');
  const result = spawnSync(
    'openssl',
    [
      'req', '-x509', '-nodes', '-days', '2',
      '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1',
      '-keyout', keyFile, '-out', certFile,
      '-subj', '/CN=' + names[0],
      '-addext', 'subjectAltName=' + names.map((name) => 'DNS:' + name).join(','),
    ],
    { encoding: 'utf8' },
  );
  if (result.error || result.status !== 0) {
    throw new Error('these tests need the openssl command: ' + (result.error?.message ?? result.stderr));
  }
  return { key: readFileSync(keyFile, 'utf8'), cert: readFileSync(certFile, 'utf8') };
}

// Makes this process, and this one alone, trust a certificate as it trusts
// the authorities of the system: the server under test is given no
// authority of its own, here as on a device.
export function trustInThisProcess(cert) {
  setDefaultCACertificates([...getCACertificates('default'), cert]);
}
