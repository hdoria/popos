import { chmodSync, mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { whatsappConfig } from '../src/server/whatsapp-config'

const first = '00000000-0000-4000-b000-000000000001'
const second = '00000000-0000-4000-b000-000000000002'
const role = 'wa_0000000000004000b000000000000001'
const url = `postgresql://${role}:fixture%40value@db.example.com:5544/pilot`
const other = 'postgres://wa_0000000000004000b000000000000002:fixture@[::1]/pilot?sslmode=disable'
const installationId = 'Pilot-1'

function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'wa-server-')))
  const bin = join(root, 'tucano-whatsapp.exe')
  const dir = join(root, 'sessions')
  mkdirSync(dir, { mode: 0o700 })
  writeFileSync(bin, 'unused', { mode: 0o700 })
  const file = join(dir, first + '.url')
  const env = { TUCANO_WHATSAPP_BIN: bin, TUCANO_WHATSAPP_SESSIONS: dir }
  return { root, bin, dir, file, env }
}

it('leaves the connector off without a sessions directory, even with inherited database settings', () => {
  expect(whatsappConfig(installationId, { TUCANO_WHATSAPP_BIN: 'unused', TUCANO_DATABASE_URL: url, TUCANO_WHATSAPP_DATABASE_URL: url })).toBeUndefined()
})

it('returns each link with its own URL and the server installation in stable order', () => {
  const { dir, file, bin, env } = fixture()
  writeFileSync(join(dir, second + '.url'), other + '\r\n', { mode: 0o400 })
  writeFileSync(file, url + '\n', { mode: 0o600 })
  expect(whatsappConfig(installationId, env)).toEqual({ bin, sessions: [
    { numberId: first, installationId, databaseUrl: url },
    { numberId: second, installationId, databaseUrl: other }
  ] })
})

it('requires a valid installation, an explicit executable and an absolute, nonempty directory', () => {
  const { dir, file, bin, env } = fixture()
  expect(() => whatsappConfig(installationId, env)).toThrow(/TUCANO_WHATSAPP_SESSIONS/)
  writeFileSync(file, url, { mode: 0o600 })
  expect(() => whatsappConfig('pilot/other', env)).toThrow(/TUCANO_INSTALLATION_ID/)
  for (const path of [undefined, '', 'relative', dir, bin + '-missing']) {
    expect(() => whatsappConfig(installationId, { ...env, TUCANO_WHATSAPP_BIN: path })).toThrow(/^TUCANO_WHATSAPP_BIN [^/\\]+$/)
  }
  for (const path of ['', 'relative', bin, dir + '-missing']) {
    expect(() => whatsappConfig(installationId, { ...env, TUCANO_WHATSAPP_SESSIONS: path })).toThrow(/^TUCANO_WHATSAPP_SESSIONS [^/\\]+$/)
  }
})

it('rejects every unexpected entry, including a directory or a noncanonical link ID', () => {
  for (const name of ['notes', first + '.URL', first.toUpperCase() + '.url', first.replace('-4', '-3') + '.url', 'other.url']) {
    const { dir, env } = fixture()
    writeFileSync(join(dir, second + '.url'), other, { mode: 0o600 })
    writeFileSync(join(dir, name), url, { mode: 0o600 })
    expect(() => whatsappConfig(installationId, env)).toThrow(/TUCANO_WHATSAPP_SESSIONS/)
  }
  const { file, env } = fixture()
  mkdirSync(file, { mode: 0o700 })
  expect(() => whatsappConfig(installationId, env)).toThrow(/TUCANO_WHATSAPP_SESSIONS/)
})

it('matches the Go connector URL policy and keeps credentials and paths out of errors', () => {
  const { file, env } = fixture()
  for (const value of [
    '', 'host=localhost', url.replace('postgresql:', 'https:'), url.replace(role, 'app'), url.replace(role, role + '0'),
    url.replace(':fixture%40value', ''), url.replace('db.example.com', ''), url.replace('/pilot', ''), url.replace('5544', '0'),
    url.replace('db.example.com', '%41'), url.replace('5544', '65536'), url.replace('%40', '%xx'), url.replace('%40', '%00'), url + '%00', url + '#ignored',
    url + '\n' + url, url + '?options=-c%20role%3Dadmin', url + '?search_path=public', url + '?sslmode=invalid',
    url + '?sslmode=disable&sslmode=verify-full', url + '?sslmode=require&role=other'
  ]) {
    writeFileSync(file, value, { mode: 0o600 })
    expect(() => whatsappConfig(installationId, env)).toThrow(new Error('TUCANO_WHATSAPP_SESSIONS must name a private directory of valid PostgreSQL session files'))
  }
  for (const mode of ['verify-ca', 'verify-full', 'require', 'disable']) {
    writeFileSync(file, url + '?sslmode=' + mode)
    expect(whatsappConfig(installationId, env)?.sessions).toHaveLength(1)
  }
})

it.skipIf(process.platform === 'win32')('refuses links to the program, directory or a credential', () => {
  const { root, bin, dir, file, env } = fixture()
  writeFileSync(file, url, { mode: 0o600 })
  symlinkSync(bin, bin + '-link')
  symlinkSync(dir, dir + '-link')
  const alias = join(root, 'alias')
  symlinkSync(root, alias)
  expect(() => whatsappConfig(installationId, { ...env, TUCANO_WHATSAPP_SESSIONS: join(alias, 'sessions') })).toThrow(/TUCANO_WHATSAPP_SESSIONS/)
  expect(() => whatsappConfig(installationId, { ...env, TUCANO_WHATSAPP_BIN: bin + '-link' })).toThrow(/TUCANO_WHATSAPP_BIN/)
  expect(() => whatsappConfig(installationId, { ...env, TUCANO_WHATSAPP_SESSIONS: dir + '-link' })).toThrow(/TUCANO_WHATSAPP_SESSIONS/)
  writeFileSync(join(root, 'other'), other, { mode: 0o600 })
  symlinkSync(join(root, 'other'), join(dir, second + '.url'))
  expect(() => whatsappConfig(installationId, env)).toThrow(/TUCANO_WHATSAPP_SESSIONS/)
})

it.skipIf(process.platform === 'win32')('requires private credentials and a trusted executable', () => {
  const { root, bin, dir, file, env } = fixture()
  writeFileSync(file, url, { mode: 0o600 })
  chmodSync(root, 0o777)
  expect(() => whatsappConfig(installationId, env)).toThrow(/TUCANO_WHATSAPP_BIN/)
  chmodSync(root, 0o700)
  for (const mode of [0o600, 0o775, 0o707]) {
    chmodSync(bin, mode)
    expect(() => whatsappConfig(installationId, env)).toThrow(/TUCANO_WHATSAPP_BIN/)
  }
  chmodSync(bin, 0o755)
  chmodSync(dir, 0o750)
  expect(() => whatsappConfig(installationId, env)).toThrow(/TUCANO_WHATSAPP_SESSIONS/)
  chmodSync(dir, 0o700)
  chmodSync(file, 0o604)
  expect(() => whatsappConfig(installationId, env)).toThrow(/TUCANO_WHATSAPP_SESSIONS/)
})
