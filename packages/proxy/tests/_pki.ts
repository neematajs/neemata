import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

export type Certificate = {
  certPath: string
  keyPath: string
  cert: Buffer
  key: Buffer
}

/** Creates a certificate authority and a `localhost` certificate signed by it. */
export function createPki(): {
  directory: string
  ca: Certificate
  leaf: Certificate
} {
  const directory = mkdtempSync(join(tmpdir(), 'neemata-proxy-pki-'))
  const file = (name: string) => join(directory, name)
  const openssl = (...args: string[]) =>
    execFileSync('openssl', args, { stdio: 'pipe' })
  const load = (name: string): Certificate => {
    const certPath = file(`${name}.cert.pem`)
    const keyPath = file(`${name}.key.pem`)
    return {
      certPath,
      keyPath,
      cert: readFileSync(certPath),
      key: readFileSync(keyPath),
    }
  }
  const newKey = ['-newkey', 'rsa:2048', '-nodes', '-keyout']

  writeFileSync(
    file('ca.cnf'),
    '[req]\ndistinguished_name=dn\nx509_extensions=ca\n[dn]\n[ca]\nbasicConstraints=critical,CA:TRUE\nkeyUsage=critical,keyCertSign\nsubjectKeyIdentifier=hash\n',
  )
  writeFileSync(
    file('leaf.ext'),
    'basicConstraints=CA:FALSE\nextendedKeyUsage=serverAuth\nsubjectAltName=DNS:localhost,DNS:*.localhost,IP:127.0.0.1\n',
  )
  // prettier-ignore
  openssl(
    'req', '-x509', '-config', file('ca.cnf'), '-subj', '/CN=Neemata test CA',
    '-days', '2', ...newKey, file('ca.key.pem'), '-out', file('ca.cert.pem'),
  )
  // prettier-ignore
  openssl(
    'req', '-new', '-config', file('ca.cnf'), '-subj', '/CN=localhost',
    ...newKey, file('leaf.key.pem'), '-out', file('leaf.csr'),
  )
  // prettier-ignore
  openssl(
    'x509', '-req', '-in', file('leaf.csr'), '-days', '2', '-set_serial', '1',
    '-CA', file('ca.cert.pem'), '-CAkey', file('ca.key.pem'),
    '-extfile', file('leaf.ext'), '-out', file('leaf.cert.pem'),
  )

  return { directory, ca: load('ca'), leaf: load('leaf') }
}
