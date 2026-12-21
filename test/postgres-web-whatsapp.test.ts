// POSTGRES_PROOF=1 runs the built server and a disposable PostgreSQL installation.
// POSTGRES_WEB_OPENING=1 also opens the panel in Chromium. Only the link is simulated.
import { type ChildProcess, execFileSync, spawn } from 'node:child_process'
import { randomBytes, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { existsSync, linkSync, mkdtempSync, readFileSync, realpathSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { PostgresPeople } from '../src/core/postgres/people'
import type { Snapshot } from '../src/shared/rpc'
import type { WhatsAppState } from '../src/shared/whatsapp'
import { openPage, type Page, waitFor } from './helpers/postgres-page'
import { cleanProof, connection, ensureRoot, ensureServer, freePort, proofInstallation } from './helpers/postgres-proof'

const built = join(import.meta.dirname, '..', 'out', 'main', 'server.js')
const enabled = process.env.POSTGRES_PROOF === '1'
const chat = '101@lid'
const number = { name: 'Loja de teste', description: '', kind: 'qr' }
const agent = 'Agente de teste'

describe.skipIf(!enabled)('WhatsApp on the PostgreSQL web server', () => {
  const id = randomUUID()
  const installation = randomUUID()
  let dir = ''
  let base = ''
  let ownerKey = ''
  let agentId = ''
  let sql: pg.Pool
  let server: ChildProcess
  let owner: Page
  let admin: Page
  let member: Page

  const state = async () => (await owner.call<WhatsAppState>('whatsappState')).numbers
  const messages = async () => (await sql.query('SELECT id, text FROM whatsapp_messages WHERE number_id = $1', [id])).rows
  const commands = () => readFileSync(join(dir, 'commands'), 'utf8').trim().split('\n')
  const scan = (phone = '10000000000') => {
    // The fake watches for the marker in a different process. Publish the complete number
    // at once and still fail if it has not consumed the previous scan.
    const pending = join(dir, 'scan.pending')
    writeFileSync(pending, phone, { flag: 'wx' })
    try {
      linkSync(pending, join(dir, 'scan'))
    } finally {
      unlinkSync(pending)
    }
  }

  beforeAll(async () => {
    if (!existsSync(built)) throw new Error('Run npm run build before testing the web server')
    dir = mkdtempSync(join(realpathSync(tmpdir()), 'pg-web-whatsapp-'))
    const proof = ensureRoot(join(dir, 'proof'))
    const db = proofInstallation(proof.path, proof.id, 'empty', { id: installation, port: await freePort() }, {
      adminPassword: randomBytes(24).toString('hex'), appPassword: '', serverKey: randomBytes(32).toString('base64')
    })
    await ensureServer(db)
    const c = connection(db, 'admin')
    sql = new pg.Pool(c)
    sql.on('error', () => undefined)

    const data = mkdtempSync(join(dir, 'data-'))
    const sessions = mkdtempSync(join(dir, 'sessions-'))
    const bin = join(dir, 'link.mjs')
    const fixture = readFileSync(join(import.meta.dirname, 'helpers', 'postgres-whatsapp-fake.mjs'), 'utf8')
    writeFileSync(bin, `#!${process.execPath}\n${fixture}`, { mode: 0o700 })
    writeFileSync(join(sessions, id + '.url'), `postgresql://wa_${id.replaceAll('-', '')}:fixture@127.0.0.1/example`, { mode: 0o600 })
    writeFileSync(join(data, 'server.key'), db.secrets.serverKey, { mode: 0o600 })
    const port = await freePort()
    base = `http://127.0.0.1:${port}`
    const env = {
      PATH: process.env.PATH, TUCANO_DATA: data, TUCANO_HOST: '127.0.0.1', TUCANO_PORT: String(port), TUCANO_LOCALE: 'pt',
      TUCANO_DATABASE_URL: `postgres://${c.user}:${c.password}@${c.host}:${c.port}/${c.database}`,
      TUCANO_INSTALLATION_ID: installation, TUCANO_INSTALLATION_NAME: 'Empresa Ficticia',
      TUCANO_WHATSAPP_BIN: bin, TUCANO_WHATSAPP_SESSIONS: sessions
    }
    const args = ['--no-experimental-sqlite', built]
    execFileSync(process.execPath, [...args, 'owner', 'Ana Ficticia'], { env, timeout: 60_000 })
    ownerKey = readFileSync(join(data, 'owner.key'), 'utf8').trim()
    server = spawn(process.execPath, args, { env, stdio: ['ignore', 'pipe', 'pipe'] })
    let output = ''
    server.stdout!.on('data', d => { output += d })
    server.stderr!.on('data', d => { output += d })
    await waitFor('server startup', () => {
      if (server.exitCode !== null) throw new Error(`Server stopped during startup: ${output}`)
      return output.includes('Tucano server: http')
    }, 60_000)

    const open = (key: string) => openPage(base, { cookie: 'tucano=' + key })
    owner = await open(ownerKey)
    const enroll = async (role: 'admin' | 'member', name: string) => {
      const { code } = await owner.call<{ code: string }>('invitePerson', { role, name })
      const joined = await new PostgresPeople(sql).join(code, name, Date.now(), { lang: 'pt' })
      if ('error' in joined) throw new Error(joined.error)
      return open(joined.key)
    }
    member = await enroll('member', 'Beto Ficticio')
    admin = await enroll('admin', 'Carla Ficticia')
    agentId = (await owner.call<{ id: string }>('createAgent', { name: agent })).id
  }, 300_000)

  afterAll(async () => {
    for (const page of [owner, admin, member]) page?.close()
    if (server?.exitCode === null && server.signalCode === null) {
      const exited = once(server, 'exit')
      server.kill('SIGTERM')
      await exited
    }
    await sql?.end()
    if (dir && existsSync(join(dir, 'proof', 'proof.json'))) await cleanProof(join(dir, 'proof'))
  }, 120_000)

  it('limits pairing to admins and owners, imports only granted history and clears it on logout', async () => {
    writeFileSync(join(dir, 'commands'), '')
    const access = [{ agentId, chat, level: 'read', send: 'ask' }]
    const current = async () => ({ id, revision: (await state())[0]!.revision })
    const calls = {
      whatsappState: undefined, whatsappAdd: { number }, whatsappUpdate: { id, name: 'Suporte' },
      whatsappRemove: { id }, whatsappConnect: { id }, whatsappDisconnect: { id },
      whatsappChats: { id }, whatsappSetAccess: { id, access }, whatsappHistory: { id, chat }
    }
    const methods = (await owner.call<Snapshot>('snapshot', {})).postgres!.methods
    expect(methods.filter(m => m.startsWith('whatsapp')).sort()).toEqual(Object.keys(calls).sort())
    await expect(member.call('whatsappAdd', { number })).rejects.toThrow(/admin/i)
    expect(await state()).toEqual([])

    expect(await owner.call('whatsappAdd', { number })).toMatchObject({ id, ...number })
    await expect.poll(state, { timeout: 15_000 }).toMatchObject([{ id, status: 'pairing', qr: 'fixture-' + installation }])
    await waitFor('the admin to hear of the change', () => admin.events().some(e => e.type === 'whatsapp'))
    await expect(member.call('whatsappState')).rejects.toThrow(/admin/i)
    scan()
    await expect.poll(state, { timeout: 15_000 }).toMatchObject([{ id, status: 'connected', phone: '10000000000' }])
    expect((await state())[0]?.qr).toBeUndefined()
    const before = await current()
    await expect(owner.call('whatsappChats', { id })).rejects.toThrow()
    await expect.poll(() => admin.call('whatsappChats', before), { timeout: 15_000 }).toMatchObject([
      { id: chat, name: 'Contato de teste', inboundAt: expect.any(Number) },
      { id: '303@lid', name: 'Outro contato', inboundAt: expect.any(Number) }
    ])
    expect(await messages()).toEqual([])
    await expect(owner.call('whatsappHistory', { ...before, chat })).rejects.toThrow()
    await expect(owner.call('whatsappSetAccess', { ...before, access: [{ ...access[0], level: 'reply' }] })).rejects.toThrow()
    expect(await admin.call('whatsappSetAccess', { ...before, access })).toMatchObject({ access, chats: [{ id: chat }] })
    const reviewed = await current()
    expect(reviewed.revision).not.toBe(before.revision)
    await expect(owner.call('whatsappSetAccess', { ...before, access: [] })).rejects.toThrow()
    await expect(owner.call('whatsappHistory', { ...reviewed, chat: '303@lid' })).rejects.toThrow()
    for (const [method, params] of Object.entries(calls)) await expect(member.call(method, params && 'id' in params ? { ...params, ...reviewed } : params), method).rejects.toThrow(/admin/i)
    expect(commands()).not.toContain('request_history')

    await owner.call('whatsappHistory', { ...reviewed, chat })
    await expect.poll(messages, { timeout: 15_000 }).toEqual([{ id: 'earlier', text: 'Requested history' }])
    expect(commands().filter(c => c === 'request_history')).toHaveLength(1)
    expect(await admin.call('whatsappUpdate', { ...reviewed, name: 'Suporte' })).toMatchObject({ id, name: 'Suporte' })
    await expect(owner.call('whatsappDisconnect', reviewed)).rejects.toThrow()
    expect(commands()).not.toContain('logout')
    await admin.call('whatsappDisconnect', await current())
    expect(commands()).toContain('logout')
    const [offline] = await state()
    expect(offline).toMatchObject({ id, name: 'Suporte', status: 'disconnected', chats: [], access: [] })
    expect(offline?.phone).toBeUndefined()
    const empty = await current()
    expect(await owner.call('whatsappChats', empty)).toEqual([])
    expect(await messages()).toEqual([])

    await owner.call('whatsappConnect', empty)
    await expect.poll(state, { timeout: 15_000 }).toMatchObject([{ status: 'pairing', qr: 'fixture-' + installation }])
    scan('10000000002')
    await expect.poll(state, { timeout: 15_000 }).toMatchObject([{ id, status: 'connected', phone: '10000000002', access: [] }])
    const replacement = await current()
    await expect(owner.call('whatsappRemove', empty)).rejects.toThrow()
    await expect(owner.call('whatsappSetAccess', { ...reviewed, access })).rejects.toThrow()
    expect(await messages()).toEqual([])
    await owner.call('whatsappRemove', replacement)
    expect(await admin.call('whatsappAdd', { number })).toMatchObject({ id, ...number })
    await expect(owner.call('whatsappRemove', replacement)).rejects.toThrow()
    expect(await state()).toHaveLength(1)
    await admin.call('whatsappRemove', await current())
    expect(await state()).toEqual([])
  }, 90_000)

  it('clears an incomplete pairing offline without connecting or logging out a different recorded phone', async () => {
    const saved = join(dir, 'saved-phone')
    const current = async () => ({ id, revision: (await state())[0]!.revision })
    for (const method of ['whatsappDisconnect', 'whatsappRemove'] as const) {
      // The device store survived a crash before the panel could record the phone.
      writeFileSync(saved, '10000000005')
      writeFileSync(join(dir, 'commands'), '')
      await owner.call('whatsappAdd', { number })
      await expect.poll(state).toMatchObject([{ id, status: 'disconnected' }])
      expect((await state())[0]?.phone).toBeUndefined()
      const slot = await current()
      await expect(member.call(method, slot)).rejects.toThrow(/admin/i)
      await expect(owner.call(method, { ...slot, revision: 'stale' })).rejects.toThrow()
      expect(existsSync(saved)).toBe(true)
      expect(commands()).not.toContain('connect')
      expect(commands()).not.toContain('logout')
      await admin.call(method, slot)
      expect(existsSync(saved)).toBe(false)
      expect(commands().filter(c => c === 'logout')).toHaveLength(1)
      expect(commands()).not.toContain('connect')
      if (method === 'whatsappDisconnect') await owner.call('whatsappRemove', await current())
      expect(await state()).toEqual([])
    }

    writeFileSync(saved, '10000000006')
    writeFileSync(join(dir, 'commands'), '')
    await owner.call('whatsappAdd', { number })
    await sql.query('UPDATE whatsapp_numbers SET phone = $1 WHERE id = $2', ['10000000007', id])
    await expect(owner.call('whatsappRemove', await current())).rejects.toThrow()
    expect(commands()).not.toContain('logout')
    expect(existsSync(saved)).toBe(true)
    writeFileSync(saved, '10000000007')
    await owner.call('whatsappRemove', await current())
    expect(await state()).toEqual([])
  }, 90_000)

  it.skipIf(process.env.POSTGRES_WEB_OPENING !== '1')('links, grants and disconnects from People and roles in Chromium', async () => {
    const { chromium } = await import('playwright')
    const browser = await chromium.launch({ headless: true })
    try {
      const ctx = await browser.newContext({ locale: 'pt-BR', serviceWorkers: 'block' })
      await ctx.route('**/*', route => new URL(route.request().url()).origin === base ? route.continue() : route.abort())
      await ctx.addCookies([{ name: 'tucano', value: ownerKey, url: base, httpOnly: true }])
      const page = await ctx.newPage()
      const errors: string[] = []
      page.on('pageerror', e => errors.push(e.message))
      page.setDefaultTimeout(15_000)
      await page.goto(base)
      await page.getByRole('button', { name: 'Pessoas e papéis' }).click()
      await page.getByRole('button', { name: 'Adicionar número' }).click()
      await page.locator('.wa-modal input').fill(number.name)
      await page.locator('.wa-modal button[type="submit"]').click()
      await page.locator('.wa-pair .device-qr svg').waitFor()
      scan()
      const connection = page.locator('.wa-conn')
      await connection.getByText('Conectado', { exact: true }).waitFor()
      expect(await page.locator('.wa-pair').count()).toBe(0)
      await page.locator('.wa-select--add button').click()
      await page.getByRole('option', { name: agent }).click()
      await page.locator('.wa-picker .member').filter({ hasText: 'Outro contato' }).waitFor()
      await page.locator('.wa-picker .member').filter({ hasText: 'Contato de teste' }).click()
      expect(await page.locator('.wa-picker .member').count()).toBe(2)
      await page.locator('.wa-picker .btn--primary').click()
      await page.locator('.wa-picker').waitFor({ state: 'hidden' })
      await page.locator('.wa-chat').getByText('Só ler').waitFor()
      await page.getByRole('button', { name: 'Trazer mensagens anteriores' }).click()
      await page.locator('.wa-history--ok').waitFor()
      await expect.poll(messages, { timeout: 15_000 }).toEqual([{ id: 'earlier', text: 'Requested history' }])
      await connection.getByRole('button', { name: 'Desconectar' }).click()
      await page.getByRole('dialog').getByRole('button', { name: 'Desconectar' }).click()
      await connection.getByText('Desconectado', { exact: true }).waitFor()
      expect(await page.locator('.wa-chat').count()).toBe(0)
      expect(await messages()).toEqual([])
      await page.getByRole('button', { name: 'Remover número' }).click()
      await page.getByRole('dialog').getByRole('button', { name: 'Remover número' }).click()
      await page.getByText('Nenhum número ainda').waitFor()
      expect(errors).toEqual([])
    } finally {
      await browser.close()
    }
  }, 120_000)
})
