import { accessSync, closeSync, constants, fstatSync, lstatSync, openSync, readdirSync, readFileSync, type Stats } from 'node:fs'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { INSTALLATION_ID } from '../core/postgres/revocations'
import { linkSchema } from '../core/postgres/whatsapp-session'
import { LINK_BIN_ENV, type PostgresLinkSession } from '../core/whatsapp/link'

const posix = process.platform !== 'win32'
const trustedOwner = (s: Stats) => s.uid === 0 || s.uid === process.geteuid?.()

// The server uses only operator-supplied paths. No discovery in app resources or the working directory.
// Check the ancestors too: a writable parent can be used to replace the program between restarts.
function trustedPath(value: string | undefined): string {
  if (!value || !isAbsolute(value)) throw new Error()
  const path = resolve(value)
  for (let part = path; ; part = dirname(part)) {
    const s = lstatSync(part)
    if (s.isSymbolicLink()) throw new Error()
    const stickyDirectory = s.isDirectory() && (s.mode & 0o1000)
    if (posix && (!trustedOwner(s) || ((s.mode & 0o022) && !stickyDirectory))) throw new Error()
    if (part === dirname(part)) return path
  }
}

function readCredential(path: string): string {
  if (!lstatSync(path).isFile()) throw new Error()
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
  try {
    const s = fstatSync(fd)
    if (!s.isFile() || (posix && (!trustedOwner(s) || (s.mode & 0o077)))) throw new Error()
    return readFileSync(fd, 'utf8').replace(/\r?\n$/, '')
  } finally {
    closeSync(fd)
  }
}

// Match native/whatsapp/database.go. Only the number chooses the login and search path.
// Keep the original URL (including any escaped password) for the child's environment.
function sessionUrl(path: string, schema: string): string {
  const raw = readCredential(path)
  if (/[\x00-\x20\x7f\\#]/.test(raw) || decodeURIComponent(raw).includes('\0')) throw new Error()
  const url = URL.parse(raw)
  if (!url || (url.protocol !== 'postgres:' && url.protocol !== 'postgresql:')) throw new Error()
  if (decodeURIComponent(url.username) !== schema || !url.password || !url.hostname ||
    url.hostname.includes('%') || url.port === '0' || url.pathname.length < 2) throw new Error()
  if (url.searchParams.size > 1) throw new Error()
  for (const [key, mode] of url.searchParams) {
    if (key !== 'sslmode' || !['', 'disable', 'require', 'verify-ca', 'verify-full'].includes(mode)) throw new Error()
  }
  return raw
}

export function whatsappConfig(installationId: string, env: NodeJS.ProcessEnv = process.env): { bin: string; sessions: PostgresLinkSession[] } | undefined {
  const folder = env['TUCANO_WHATSAPP_SESSIONS']
  if (folder === undefined) return undefined
  if (!INSTALLATION_ID.test(installationId)) throw new Error('TUCANO_INSTALLATION_ID is invalid for WhatsApp')
  // Never propagate filesystem or URL errors. They may include a path or the credentials themselves.
  let bin: string
  try {
    bin = trustedPath(env[LINK_BIN_ENV])
    if (!lstatSync(bin).isFile()) throw new Error()
    accessSync(bin, constants.X_OK)
  } catch {
    throw new Error('TUCANO_WHATSAPP_BIN must name a trusted executable by absolute path')
  }
  try {
    const dir = trustedPath(folder)
    const s = lstatSync(dir)
    if (!s.isDirectory() || (posix && (s.mode & 0o077))) throw new Error()
    const sessions = readdirSync(dir).sort().map(name => {
      if (!name.endsWith('.url')) throw new Error()
      const numberId = name.slice(0, -4)
      const databaseUrl = sessionUrl(join(dir, name), linkSchema(numberId))
      return { numberId, installationId, databaseUrl }
    })
    if (!sessions.length) throw new Error()
    return { bin, sessions }
  } catch {
    throw new Error('TUCANO_WHATSAPP_SESSIONS must name a private directory of valid PostgreSQL session files')
  }
}
