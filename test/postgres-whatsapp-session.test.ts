// Exercise the real link program without a phone or network connection to WhatsApp.
// Only the opt-in QR check below can connect to the live service.
import { spawnSync } from 'node:child_process'
import { randomBytes, randomUUID } from 'node:crypto'
import { existsSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { linkSchema, provisionLink } from '../src/core/postgres/whatsapp-session'
import { QrDriver, type QrStatus } from '../src/core/whatsapp/qr'
import { resolveLinkBinary, WhatsAppLink, type PostgresLinkSession } from '../src/core/whatsapp/link'
import { cleanProof, connection, defaultRevocations, discardRevocations, loadProof, prepareProof, type ProofInstallation } from './helpers/postgres-proof'

it('builds names only from canonical link IDs', () => {
  expect(linkSchema('00000000-0000-4000-b000-000000000001')).toBe('wa_0000000000004000b000000000000001')
  for (const value of ['', 'public', 'a.b', '00000000-0000-3000-b000-000000000001', randomUUID() + ' ', randomUUID().toUpperCase()]) expect(() => linkSchema(value)).toThrow()
})

const proof = process.env['POSTGRES_PROOF'] === '1' && process.env['WHATSAPP_LINK_PROOF'] === '1'
describe.skipIf(!proof)('WhatsApp linked device isolation on PostgreSQL', () => {
  const bin = resolveLinkBinary({ env: {}, resourcesPath: '', roots: [join(import.meta.dirname, '..')] })
  let root = ''
  const pools: pg.Pool[] = []
  let alpha: ProofInstallation
  let beta: ProofInstallation
  let admin: pg.Pool

  function pool(config: pg.PoolConfig): pg.Pool {
    const db = new pg.Pool(config)
    db.on('error', () => undefined)
    pools.push(db)
    return db
  }

  beforeAll(async () => {
    expect(bin, 'Build the WhatsApp program for this platform first').toBeDefined()
    root = join(mkdtempSync(join(tmpdir(), 'pg-link-')), 'proof')
    await prepareProof(root)
    ;[alpha, beta] = loadProof(root) as [ProofInstallation, ProofInstallation]
    admin = pool(connection(alpha, 'admin'))
  }, 300_000)

  afterAll(async () => {
    await Promise.all(pools.map(p => p.end()))
    if (!root) return
    if (existsSync(join(root, 'proof.json'))) await cleanProof(root)
    discardRevocations(defaultRevocations(root))
  }, 120_000)

  async function makeSession(installation = alpha, numberId: string = randomUUID()): Promise<PostgresLinkSession> {
    const config = connection(installation, 'admin')
    const db = pool(config)
    const name = linkSchema(numberId)
    const password = randomBytes(24).toString('hex')
    await db.query(`CREATE ROLE ${name} LOGIN PASSWORD '${password}'`)
    await provisionLink(db, installation.identity.id, numberId)
    return {
      numberId, installationId: installation.identity.id,
      databaseUrl: `postgres://${name}:${password}@127.0.0.1:${installation.port}/${config.database}?sslmode=disable`
    }
  }

  function refuses(session: PostgresLinkSession, message: RegExp): void {
    const result = spawnSync(bin!, ['-number', session.numberId, '-installation', session.installationId], {
      env: { TUCANO_WHATSAPP_DATABASE_URL: session.databaseUrl }, timeout: 15_000, encoding: 'utf8'
    })
    expect(result.status).toBe(1)
    expect(result.stdout).toBe('')
    expect(result.stderr).toMatch(message)
    expect(result.stderr.includes(new URL(session.databaseUrl).password)).toBe(false)
  }

  async function run(session: PostgresLinkSession, check: (link: WhatsAppLink) => Promise<void>): Promise<void> {
    const logs: string[] = []
    const link = new WhatsAppLink({ session, bin, restartFirstMs: 30_000 }, { event() {}, log: l => logs.push(l) })
    try {
      const result = await link.start().catch(() => { throw new Error('No ready event') })
      expect(result.event).toBe('ready')
      await check(link)
    } finally {
      await link.stop()
      expect(link.running).toBe(false)
      expect(logs.join(' ').includes(new URL(session.databaseUrl).password)).toBe(false)
    }
  }

  it('keeps a device in one schema and refuses a second process, another role or installation', async () => {
    const first = await makeSession()
    const other = await makeSession()
    await expect(provisionLink(admin, first.installationId, first.numberId)).rejects.toThrow()
    await expect(provisionLink(admin, beta.identity.id, randomUUID())).rejects.toThrow('Wrong installation')
    await run(first, async link => {
      expect(await link.status()).toMatchObject({ linked: false })
      expect(await link.connect({ onlyLinked: true })).toMatchObject({ linked: false, started: false })
      refuses(first, /lock the session/)
      refuses({ ...first, numberId: other.numberId }, /role and schema/)
      refuses({ ...first, installationId: beta.identity.id }, /session identity/)
      await run(other, async b => { expect(await b.status()).toMatchObject({ linked: false }) })
    })
    const table = linkSchema(first.numberId) + '.whatsmeow_device'
    const peer = pool({ connectionString: other.databaseUrl })
    const self = pool({ connectionString: first.databaseUrl })
    const app = pool(connection(alpha, 'app'))
    for (const db of [peer, app]) await expect(db.query(`SELECT 1 FROM ${table}`)).rejects.toMatchObject({ code: '42501' })
    await expect(self.query('SELECT 1 FROM public.people')).rejects.toMatchObject({ code: '42501' })
    await expect(self.query(`DELETE FROM ${linkSchema(first.numberId)}.session_identity`)).rejects.toMatchObject({ code: '42501' })
    expect((await admin.query("SELECT to_regclass('public.whatsmeow_device') AS device")).rows[0].device).toBeNull()
    const sameId = await makeSession(beta, first.numberId)
    await run(sameId, async link => { expect(await link.status()).toMatchObject({ linked: false }) })
    refuses({ ...sameId, installationId: alpha.identity.id }, /session identity/)
  }, 60_000)

  it('lets the QR driver inspect a new session offline and refuse an unexpected account', async () => {
    const session = await makeSession()
    const states: QrStatus[] = []
    let lost = 0
    const inspect = async (expectedPhone?: string) => {
      const driver = new QrDriver({ status: s => states.push(s) }, {
        postgres: { session, bin }, expectedPhone, receive() {}, loggedOut() { lost++ }
      })
      try {
        await driver.start(undefined, true)
        return driver.status
      } finally {
        await driver.stop()
      }
    }
    expect(await inspect()).toEqual({ status: 'disconnected' })
    expect(lost).toBe(0)
    expect(await inspect('10001')).toMatchObject({ status: 'disconnected', error: expect.any(String) })
    expect(lost).toBe(1)
    expect(states.some(s => !!s.qr || !!s.pairingCode)).toBe(false)
  }, 45_000)

  it('clears contact identifiers left by a missing device before offline inspection', async () => {
    const session = await makeSession()
    const schema = linkSchema(session.numberId)
    await run(session, async link => { expect((await link.status()).linked).toBe(false) })
    await admin.query(`INSERT INTO ${schema}.whatsmeow_lid_map (lid, pn) VALUES ('501','10002')`)
    await admin.query(`INSERT INTO ${schema}.whatsmeow_privacy_tokens (our_jid, their_jid, token, timestamp)
      VALUES ('10002@s.whatsapp.net', '501@s.whatsapp.net', decode('01','hex'), 1)`)
    await run(session, async () => {
      for (const table of ['whatsmeow_privacy_tokens', 'whatsmeow_lid_map']) {
        expect((await admin.query(`SELECT 1 FROM ${schema}.${table}`)).rowCount).toBe(0)
      }
    })
  }, 45_000)

  it('exits on losing the backend and lets a fresh process claim the session', async () => {
    const session = await makeSession()
    let code: number | null | undefined
    const link = new WhatsAppLink({ session, bin, restartFirstMs: 60_000 }, {
      event() {}, exit: e => { code = e.code }, log() {}
    })
    try {
      await link.start()
      const result = await admin.query('SELECT pg_terminate_backend(pid) AS stopped FROM pg_stat_activity WHERE usename = $1', [linkSchema(session.numberId)])
      expect(result.rows).toEqual([{ stopped: true }])
      await link.status().catch(() => undefined)
      await expect.poll(() => code, { timeout: 15_000 }).toBe(1)
      await run(session, async fresh => { expect((await fresh.status()).linked).toBe(false) })
    } finally {
      await link.stop()
    }
  }, 60_000)

  it('checks role privileges and identity before every restart', async () => {
    const session = await makeSession()
    const name = linkSchema(session.numberId)
    await run(session, async link => { expect((await link.status()).linked).toBe(false) })
    for (const [grant, revoke] of [
      [`GRANT SELECT ON public.people TO ${name}`, `REVOKE SELECT ON public.people FROM ${name}`],
      [`GRANT DELETE ON ${name}.session_identity TO ${name}`, `REVOKE DELETE ON ${name}.session_identity FROM ${name}`],
      [`REVOKE SELECT ON ${name}.whatsmeow_device FROM ${name}`, `GRANT SELECT ON ${name}.whatsmeow_device TO ${name}`]
    ] as const) {
      await admin.query(grant)
      try {
        refuses(session, /role and schema/)
      } finally {
        await admin.query(revoke)
      }
    }
    await admin.query(`INSERT INTO ${name}.session_identity SELECT * FROM ${name}.session_identity`)
    refuses(session, /session identity/)
  }, 60_000)

  it.skipIf(process.env['TUCANO_WHATSAPP_SMOKE'] !== '1')('gets a real QR without pairing and ends the session', async () => {
    const session = await makeSession()
    let received = false
    const link = new WhatsAppLink({ session, bin }, {
      event(e) { if (e.event === 'qr') received = e.code.length > 20 }
    })
    try {
      await link.start()
      await link.connect()
      await expect.poll(() => received, { timeout: 45_000, interval: 250 }).toBe(true)
      await link.logout()
    } finally {
      await link.stop()
    }
    expect(link.running).toBe(false)
    await run(session, async reopened => { expect((await reopened.status()).linked).toBe(false) })
  }, 90_000)

  it('reopens a synthetic device, rejects ambiguity and logs out only its own device', async () => {
    const a = await makeSession()
    const b = await makeSession()
    const seed = async (session: PostgresLinkSession, id: string) => {
      const table = linkSchema(session.numberId) + '.whatsmeow_device'
      const data = (n: number) => `decode(repeat('01', ${n}), 'hex')`
      await admin.query(`INSERT INTO ${table} (jid, registration_id, noise_key, identity_key, signed_pre_key, signed_pre_key_id,
        signed_pre_key_sig, adv_key, adv_details, adv_account_sig, adv_account_sig_key, adv_device_sig)
        VALUES ($1, 1, ${data(32)}, ${data(32)}, ${data(32)}, 1, ${data(64)}, ${data(32)}, ${data(1)}, ${data(64)}, ${data(32)}, ${data(64)})`,
        [id + ':1@s.whatsapp.net'])
    }
    for (const s of [a, b]) {
      await run(s, async link => { expect((await link.status()).linked).toBe(false) })
      await seed(s, s === a ? '10001' : '10002')
    }
    await run(a, async link => {
      const schema = linkSchema(a.numberId)
      await admin.query(`INSERT INTO ${schema}.whatsmeow_lid_map (lid, pn) VALUES ('500','10001')`)
      await admin.query(`INSERT INTO ${schema}.whatsmeow_privacy_tokens (our_jid, their_jid, token, timestamp)
        VALUES ('10001@s.whatsapp.net', '500@s.whatsapp.net', decode('01','hex'), 1)`)
      expect(await link.status()).toMatchObject({ linked: true, phone: '10001' })
      expect(await link.logout()).toMatchObject({ told: false })
      for (const table of ['whatsmeow_privacy_tokens', 'whatsmeow_lid_map']) {
        expect((await admin.query(`SELECT 1 FROM ${schema}.${table}`)).rowCount).toBe(0)
      }
      expect((await link.status()).linked).toBe(false)
    })
    await run(b, async link => {
      expect(await link.status()).toMatchObject({ linked: true, phone: '10002' })
      await seed(b, '10003')
      await expect(link.status()).rejects.toThrow()
      await expect(link.logout()).rejects.toThrow()
    })
    refuses(b, /single valid device/)
    expect((await admin.query(`SELECT jid FROM ${linkSchema(b.numberId)}.whatsmeow_device`)).rowCount).toBe(2)
  }, 60_000)
})
