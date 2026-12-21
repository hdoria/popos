// The test copies this file next to a private "scan" marker and prepends Node's
// absolute shebang. Only stdin/stdout speak the link protocol. No network or SQL.
import { appendFileSync, existsSync, readFileSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import { createInterface } from 'node:readline'

const args = process.argv.slice(2)
const flag = name => args[args.indexOf(name) + 1]
const number = flag('-number')
const installation = flag('-installation')
const expected = `postgresql://wa_${number.replaceAll('-', '')}:fixture@127.0.0.1/example`
if (process.env.TUCANO_WHATSAPP_DATABASE_URL !== expected || process.env.TUCANO_DATABASE_URL || process.env.PATH ||
    flag('-log-level') !== 'none' || flag('-device-name') !== 'Tucano' || args.length !== 8) process.exit(1)

const send = event => process.stdout.write(JSON.stringify(event) + '\n')
const scan = join(import.meta.dirname, 'scan')
const saved = join(import.meta.dirname, 'saved-phone')
let phone = existsSync(saved) ? readFileSync(saved, 'utf8') : undefined
const contact = { chat: '101@lid', name: 'Contato de teste' }
const incoming = { event: 'message', chat: contact.chat, fromMe: false, ours: false }
let state = 'disconnected'
let at
// Let the test observe pairing first, regardless of how long rendering takes.
setInterval(() => {
  if (state !== 'pairing' || !existsSync(scan)) return
  phone = readFileSync(scan, 'utf8')
  unlinkSync(scan)
  state = 'connected'
  at = Date.now()
  send({ event: 'paired', phone })
  send({ event: 'connected', phone })
  send({ event: 'contact', chat: '202@g.us', name: 'Grupo de teste' })
  send({ ...incoming, chat: '303@lid', id: 'other', at: at - 2000, live: true, pushName: 'Outro contato', content: { type: 'text', text: 'Private' } })
  send({ event: 'contact', ...contact })
  send({ ...incoming, id: 'anchor', at, live: true, content: { type: 'text', text: 'Before permission' } })
}, 25).unref()

send({ event: 'ready', version: 'fixture', whatsmeow: 'none', linked: !!phone, phone })
createInterface({ input: process.stdin }).on('line', line => {
  const { cmd, id, onlyLinked, chat, before } = JSON.parse(line)
  appendFileSync(join(import.meta.dirname, 'commands'), cmd + '\n')
  const ok = (result = {}) => send({ id, ok: true, result })
  const fail = () => send({ id, ok: false, error: { code: 'bad_request', message: 'Unexpected fixture command' } })
  switch (cmd) {
    case 'connect':
      if (onlyLinked) return ok({ linked: false, started: false, state })
      ok({ linked: false, started: true, state: 'connecting' })
      send({ event: 'connecting' })
      state = 'pairing'
      return send({ event: 'qr', code: 'fixture-' + installation, timeoutMs: 60000 })
    case 'status': return ok({ state, linked: state === 'connected' })
    case 'contacts': return ok({ contacts: [] })
    case 'request_history':
      if (state !== 'connected' || chat !== contact.chat || before?.id !== 'anchor' || before.at !== at || before.fromMe !== false) return fail()
      ok()
      send({ ...incoming, id: 'earlier', at: at - 1000, live: false, content: { type: 'text', text: 'Requested history' } })
      return send({ event: 'history', type: 'ON_DEMAND', chats: 1, messages: 1 })
    case 'logout':
      if (existsSync(saved)) unlinkSync(saved)
      state = 'disconnected'
      ok({ told: true })
      return send({ event: 'disconnected', reason: 'logged_out', detail: 'requested', loggedOut: true, reconnecting: false })
    case 'shutdown': return process.exit(0)
    default: return fail()
  }
})
