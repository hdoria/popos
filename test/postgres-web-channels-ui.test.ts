// Making a channel and talking to one person in the app's real page on the built server (out/), on PostgreSQL, in
// Chromium, on a wide screen and on a 390 px phone: the owner makes a channel closed to one colleague from its
// dialog, a colleague on a phone makes an open one, and two people open their conversation by clicking each other's
// name. Each page shows only what its person reads, an @handle between two people stays text, nothing calls what
// the server doesn't answer, nothing fails, and after a restart it is all there. Needs `npm run build`, Chromium
// (Playwright) and Docker: runs only with POSTGRES_PROOF=1. CHANNELS_SHOTS: a folder for screenshots, if wanted.
import { type ChildProcess, execFileSync, spawn } from 'node:child_process'
import { randomBytes, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import pg from 'pg'
import { chromium, type Browser, type Page } from 'playwright'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { PostgresAdministration } from '../src/core/postgres/administration'
import { PostgresPeople } from '../src/core/postgres/people'
import { MEMBER_DEFAULTS } from '../src/shared/administration'
import { skipFirstSetup } from './helpers/first-setup'
import { cleanProof, connection, discardRevocations, ensureRoot, ensureServer, freePort, proofInstallation, type ProofInstallation } from './helpers/postgres-proof'

const PROOF = process.env['POSTGRES_PROOF'] === '1'
const REPO = join(import.meta.dirname, '..')
const BUILT = join(REPO, 'out', 'main', 'server.js')
const ready = PROOF && (process.env['GITHUB_ACTIONS'] === 'true' || (existsSync(BUILT) && existsSync(chromium.executablePath())))
const SHOTS = process.env['CHANNELS_SHOTS']
const FIELD = '.composer__field textarea'
const SERVED = ['snapshot', 'firstSetup', 'putOffFirstSetup', 'arrival', 'endArrival', 'inbox', 'listRoutines', 'listSkills', 'olderMessages', 'threadMessages', 'editThreadSummary', 'channelSummary', 'editSummary', 'searchMessages', 'setChannelPeople', 'sendMessage', 'typing', 'markRead', 'createChannel', 'openPair', 'renameChannel', 'setTopic', 'setThreads']
const CHANNEL_SUMMARY = 'A equipe reservou o auditório para terça.'
const SUMMARY = 'Reunião reservada na terça-feira.'
const FIRST_LABEL = 'Comissão do projeto'
const CLOSED_LABEL = 'Comitê de orçamento'
const OPEN_LABEL = 'Notícias da equipe'
const labelField = (page: Page) => page.locator('.modal').getByRole('textbox', { name: 'Rótulo (opcional)', exact: true })

async function labeledChannel(page: Page, label: string, name: string): Promise<void> {
  const title = page.locator('.topbar__name')
  await title.getByText(label, { exact: true }).waitFor()
  await title.getByText(`#${name}`, { exact: true }).waitFor()
}

interface Watch {
  methods: Set<string>
  failed: string[]
  errors: string[]
}

function watch(page: Page): Watch {
  const w: Watch = { methods: new Set(), failed: [], errors: [] }
  page.on('request', (r) => {
    if (new URL(r.url()).pathname !== '/rpc') return
    const method = (r.postDataJSON() as { method?: string } | null)?.method
    if (method) w.methods.add(method)
  })
  page.on('response', (r) => {
    const path = new URL(r.url()).pathname
    if (r.status() >= 400 && path !== '/favicon.ico') w.failed.push(`${r.status()} ${path}`)
  })
  page.on('pageerror', (e) => w.errors.push(e.message))
  return w
}

describe.skipIf(!ready)('channels and pairs in the browser on PostgreSQL', () => {
  let root = ''
  let db: ProofInstallation
  let admin: pg.Pool
  let browser: Browser
  let server: ChildProcess | undefined
  let data = ''
  let revocations = ''
  let port = 0
  const url = (): string => `http://127.0.0.1:${port}`

  const env = (): NodeJS.ProcessEnv => {
    const c = connection(db, 'admin')
    const base = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('TUCANO_') && !/OPENAI|GEMINI/.test(name)))
    return {
      ...base,
      TUCANO_DATA: data,
      TUCANO_REVOCATIONS: revocations,
      TUCANO_HOST: '127.0.0.1',
      TUCANO_PORT: String(port),
      TUCANO_LOCALE: 'pt',
      TUCANO_DATABASE_URL: `postgres://${c.user}:${c.password}@${c.host}:${c.port}/${c.database}`,
      TUCANO_INSTALLATION_ID: db.identity.id,
      TUCANO_INSTALLATION_NAME: 'Pomar'
    }
  }
  const cli = (...args: string[]): string => execFileSync(process.execPath, [BUILT, ...args], { env: env(), encoding: 'utf8', timeout: 60_000 })
  const start = async (): Promise<void> => {
    let out = ''
    server = spawn(process.execPath, [BUILT], { env: env(), stdio: ['ignore', 'pipe', 'pipe'] })
    server.stdout!.on('data', (d: Buffer) => (out += d.toString()))
    server.stderr!.on('data', (d: Buffer) => (out += d.toString()))
    for (const end = Date.now() + 60_000; !/Tucano server: http/.test(out); await new Promise((r) => setTimeout(r, 100))) {
      if (server.exitCode !== null || Date.now() > end) throw new Error(`The server did not start:\n${out}`)
    }
  }
  const stop = async (): Promise<void> => {
    if (!server || server.exitCode !== null) return
    const exited = new Promise((r) => server!.once('exit', r))
    server.kill('SIGTERM')
    await exited
  }

  beforeAll(async () => {
    root = join(mkdtempSync(join(tmpdir(), 'pg-channels-ui-')), 'proof')
    mkdirSync(root)
    const { path, id } = ensureRoot(root)
    db = proofInstallation(path, id, 'empty', { id: randomUUID(), port: await freePort() }, { adminPassword: randomBytes(24).toString('hex'), appPassword: '', serverKey: randomBytes(32).toString('base64') })
    await ensureServer(db)
    admin = new pg.Pool(connection(db, 'admin'))
    admin.on('error', () => undefined)
    data = mkdtempSync(join(tmpdir(), 'pg-channels-ui-data-'))
    revocations = mkdtempSync(join(tmpdir(), 'pg-channels-ui-registry-'))
    writeFileSync(join(data, 'server.key'), db.secrets.serverKey, { mode: 0o600 })
    port = await freePort()
    browser = await chromium.launch({ headless: true })
  }, 300_000)

  afterAll(async () => {
    await browser?.close()
    await stop()
    await admin?.end()
    if (root && existsSync(join(root, 'proof.json'))) await cleanProof(root)
    if (revocations) discardRevocations(revocations)
  }, 120_000)

  it('makes a closed and an open channel from their dialog and opens a pair by a name, wide and on a phone', async () => {
    cli('owner', 'Ana Ficticia')
    await start()
    const context = async (phone = false): Promise<Page> => {
      const ctx = await browser.newContext({ locale: 'pt-BR', viewport: phone ? { width: 390, height: 844 } : { width: 1280, height: 800 }, ...(phone ? { isMobile: true, hasTouch: true } : {}), serviceWorkers: 'block' })
      await ctx.route('**/*', (route) => (new URL(route.request().url()).origin === url() ? route.continue() : route.abort()))
      const page = await ctx.newPage()
      page.setDefaultTimeout(20_000)
      return page
    }
    const shot = async (page: Page, name: string): Promise<void> => {
      if (SHOTS) await page.screenshot({ path: join(SHOTS, `${name}.png`), animations: 'disabled' })
    }
    // Nothing wider than the screen: no sideways scroll, and a dialog within it.
    const fits = async (page: Page): Promise<void> => {
      const { width, scroll } = await page.evaluate(() => ({ width: window.innerWidth, scroll: document.documentElement.scrollWidth }))
      expect(scroll).toBeLessThanOrEqual(width)
      const box = (await page.locator('.modal__card').count()) ? await page.locator('.modal__card').first().boundingBox() : null
      if (box) {
        expect(box.x).toBeGreaterThanOrEqual(0)
        expect(box.x + box.width).toBeLessThanOrEqual(width + 0.5)
      }
    }
    const sidebar = (page: Page): Promise<string> => page.locator('.sidebar').innerText()
    const say = async (page: Page, text: string): Promise<void> => {
      const field = page.locator(FIELD)
      await field.fill(text)
      await field.press('Enter')
    }

    const owner = await context()
    const ownerWatch = watch(owner)
    const code = /\?code=([\w-]+)/.exec(cli('pair'))![1]!
    await owner.goto(`${url()}/?code=${code}`)
    await Promise.all([owner.waitForURL(`${url()}/`), owner.locator('form[action="./pair"] button').click()])
    await skipFirstSetup(owner)
    await owner.locator(FIELD).waitFor()

    const people = new PostgresPeople(admin)
    const ownerPerson = (await people.people()).find((p) => p.role === 'owner')!
    const join_ = async (name: string, phone = false): Promise<Page> => {
      const invite = await people.createInvite(ownerPerson, { role: 'member' })
      const page = await context(phone)
      await page.goto(`${url()}/?invite=${invite.code}`)
      await page.locator('#name').fill(name)
      await Promise.all([page.waitForURL(`${url()}/`), page.locator('form[action="./join"] button').click()])
      await page.locator(FIELD).waitFor()
      return page
    }
    const bruno = await join_('Bruno Ficticio')
    const brunoWatch = watch(bruno)
    const caio = await join_('Caio Ficticio', true)
    const caioWatch = watch(caio)
    // Check what reaches the outsider's browser, including the snapshot after restart.
    const stream = await caio.context().newCDPSession(caio)
    await stream.send('Network.enable')
    const privateText = ['channel_summary_changed', CHANNEL_SUMMARY, SUMMARY, 'Pauta reservada do projeto', FIRST_LABEL, CLOSED_LABEL]
    let sawPublic = false
    let sawPrivate = false
    stream.on('Network.eventSourceMessageReceived', ({ data }) => {
      sawPublic ||= data.includes('Bom dia no mural')
      sawPrivate ||= privateText.some(text => data.includes(text))
    })
    await expect.poll(() => sidebar(owner)).toContain('Caio Ficticio')

    // Wide: the owner's new channel, closed to Bruno, from its dialog.
    await owner.locator('.sidebar button[title^="Novo canal"]').click()
    const dialog = owner.locator('.modal')
    await dialog.getByText('Quem lê', { exact: true }).waitFor()
    // While the whole team reads it the people can't be picked, and the hint says what to do first.
    await dialog.getByText('Todo o time lê. Pra escolher quem lê, desmarque Todo o time primeiro.', { exact: true }).waitFor()
    expect(await dialog.getByRole('button', { name: /Bruno Ficticio/ }).isDisabled()).toBe(true)
    await dialog.locator('input').first().fill('Projeto Inicial')
    await labelField(owner).fill(FIRST_LABEL)
    await dialog.getByRole('textbox', { name: /^Tema/ }).fill('Primeira pauta')
    await dialog.getByRole('button', { name: 'Todo o time' }).click()
    await dialog.getByRole('button', { name: /Bruno Ficticio/ }).click()
    await dialog.getByText(/Só você e as pessoas marcadas leem/).waitFor()
    await fits(owner)
    await shot(owner, 'wide-new-closed-channel')
    await dialog.getByRole('button', { name: 'Criar canal' }).click()
    await expect.poll(() => owner.locator('.modal').count()).toBe(0)
    await expect.poll(() => sidebar(owner)).toContain('projeto-inicial')
    await labeledChannel(owner, FIRST_LABEL, 'projeto-inicial')
    await expect.poll(() => sidebar(bruno)).toContain(FIRST_LABEL)
    await expect.poll(() => owner.locator('.topbar__topic').innerText()).toBe('Primeira pauta')
    await owner.locator('button.topbar__name').click()
    expect(await labelField(owner).inputValue()).toBe(FIRST_LABEL)
    await dialog.locator('input').first().fill('Projeto Sigiloso')
    await labelField(owner).fill(CLOSED_LABEL)
    await dialog.getByRole('textbox', { name: /^Tema/ }).fill('Pauta final')
    await dialog.getByRole('button', { name: 'Salvar' }).click()
    await expect.poll(() => sidebar(owner)).toContain('projeto-sigiloso')
    await labeledChannel(owner, CLOSED_LABEL, 'projeto-sigiloso')
    await say(owner, 'Pauta reservada do projeto')
    await expect.poll(() => sidebar(bruno)).toContain('projeto-sigiloso')
    await bruno.locator('.sidebar .nav-item', { hasText: CLOSED_LABEL }).filter({ hasText: '#projeto-sigiloso' }).click()
    await labeledChannel(bruno, CLOSED_LABEL, 'projeto-sigiloso')
    await bruno.getByText('Pauta reservada do projeto', { exact: true }).waitFor()
    await expect.poll(() => bruno.locator('.topbar__topic').innerText()).toBe('Pauta final')
    await shot(bruno, 'wide-closed-channel-as-member')
    await bruno.locator('button.topbar__name').click()
    expect(await labelField(bruno).inputValue()).toBe(CLOSED_LABEL)
    expect(await labelField(bruno).isEditable()).toBe(false)
    await bruno.keyboard.press('Escape')
    await bruno.locator('.modal').waitFor({ state: 'hidden' })
    await checkThreadSummary(owner, bruno)
    await labeledChannel(owner, CLOSED_LABEL, 'projeto-sigiloso')
    const reader = await openChannelSummary(bruno)
    expect(await reader.isEditable()).toBe(false)
    const editor = await openChannelSummary(owner)
    await editor.fill(CHANNEL_SUMMARY)
    await owner.getByRole('button', { name: 'Salvar resumo' }).click()
    await expect.poll(() => reader.inputValue()).toBe(CHANNEL_SUMMARY)
    for (const page of [owner, bruno]) await page.getByTitle('O que esta conversa já cobriu').click()

    // Phone: Caio makes an open channel from the drawer; everyone hears of it.
    await caio.locator('.mobile-nav').click()
    await caio.locator('.sidebar button[title^="Novo canal"]').click()
    const small = caio.locator('.modal')
    await small.getByText('Quem lê', { exact: true }).waitFor()
    await small.getByText(/desmarque Todo o time primeiro/).waitFor()
    await small.locator('input').first().fill('Mural')
    await labelField(caio).fill(OPEN_LABEL)
    await fits(caio)
    await shot(caio, 'phone-new-open-channel')
    await small.getByRole('button', { name: 'Criar canal' }).click()
    await expect.poll(() => caio.locator('.modal').count()).toBe(0)
    await caio.locator(FIELD).waitFor()
    await labeledChannel(caio, OPEN_LABEL, 'mural')
    await fits(caio)
    for (const page of [owner, bruno]) await expect.poll(() => sidebar(page)).toContain(OPEN_LABEL)
    // Clearing only the label restores the #name for readers already in the app.
    await caio.locator('button.topbar__name').click()
    expect(await labelField(caio).inputValue()).toBe(OPEN_LABEL)
    await labelField(caio).fill('')
    await fits(caio)
    await small.getByRole('button', { name: 'Salvar' }).click()
    await small.waitFor({ state: 'hidden' })
    await expect.poll(() => caio.locator('.topbar__name h1').innerText()).toBe('mural')
    for (const page of [owner, bruno]) await expect.poll(() => sidebar(page)).not.toContain(OPEN_LABEL)
    await caio.locator(`${FIELD}[placeholder*="mural"]`).waitFor()
    await say(caio, 'Bom dia no mural')
    for (const page of [owner, bruno]) await expect.poll(() => sidebar(page)).toContain('mural')
    // Not the closed one: neither its name nor what was said there.
    await caio.locator('.mobile-nav').click()
    expect(await sidebar(caio)).not.toContain('projeto-sigiloso')
    expect(await sidebar(caio)).not.toContain(CLOSED_LABEL)
    expect(await caio.locator('body').innerText()).not.toContain('Pauta reservada')

    // Phone: Caio opens his conversation with Bruno by his name, and writes an @ that calls no one.
    await caio.locator('.sidebar .person-item', { hasText: 'Bruno Ficticio' }).click()
    await caio.locator(`${FIELD}[placeholder*="Bruno Ficticio"]`).waitFor()
    await say(caio, '@lia oi, conversa so nossa')
    await caio.locator('.messages').getByText(/conversa so nossa/).waitFor()
    expect(await caio.locator('.conversation .mention').count()).toBe(0)
    await fits(caio)
    await shot(caio, 'phone-pair')
    // Wide: Bruno sees it under Caio's name and answers; the owner never does.
    await expect.poll(() => bruno.locator('.sidebar .person-item', { hasText: 'Caio Ficticio' }).innerText()).toMatch(/1/)
    await bruno.locator('.sidebar .person-item', { hasText: 'Caio Ficticio' }).click()
    await bruno.locator(`${FIELD}[placeholder*="Caio Ficticio"]`).waitFor()
    await bruno.locator('.messages').getByText(/conversa so nossa/).waitFor()
    expect(await bruno.locator('.conversation .mention').count()).toBe(0)
    await say(bruno, 'Combinado, so entre nos')
    await caio.getByText('Combinado, so entre nos', { exact: true }).waitFor()
    await shot(bruno, 'wide-pair')

    // Without post, clicking someone he has no conversation with yet: nothing opens, and the refusal shows.
    const ownerId = (await admin.query<{ id: string }>(`SELECT id FROM people WHERE role = 'owner'`)).rows[0]!.id
    const roles = new PostgresAdministration(admin)
    await roles.setMemberPermissions(ownerId, MEMBER_DEFAULTS.filter((p) => p !== 'post'))
    try {
      const where = bruno.url()
      await bruno.locator('.sidebar .person-item', { hasText: 'Ana Ficticia' }).click()
      await bruno.locator('.toast').getByText('Você não pode enviar mensagens. Fale com quem administra a instalação.', { exact: true }).waitFor()
      await shot(bruno, 'wide-pair-refused')
      expect(bruno.url()).toBe(where)
    } finally {
      await roles.setMemberPermissions(ownerId, [...MEMBER_DEFAULTS])
    }
    // Refused, his field sends again where he is.
    await say(bruno, 'De volta, Caio')
    await caio.getByText('De volta, Caio', { exact: true }).waitFor()

    // A slow answer to openPair. Meanwhile the field on screen takes no new words and sends nothing, keeping the draft
    // it had, so what is meant for the new conversation never lands in the channel; then the conversation opens.
    // Keep the origin guard active while the delay is removed, even for RPCs still in flight.
    await owner.context().route('**/rpc*', async (route) => {
      if ((route.request().postDataJSON() as { method?: string } | null)?.method === 'openPair') await new Promise((r) => setTimeout(r, 2_500))
      await route.fallback()
    })
    await owner.locator('.sidebar').getByText('mural').click()
    const typed = owner.locator(`${FIELD}[placeholder*="mural"]`)
    await typed.fill('Rascunho do mural')
    await owner.locator('.sidebar .person-item', { hasText: 'Bruno Ficticio' }).click()
    await expect.poll(() => typed.getAttribute('readonly')).not.toBeNull()
    // Clicking the channel already on screen again changes nothing: the field stays held.
    await owner.locator('.sidebar').getByText('mural').click()
    await new Promise((r) => setTimeout(r, 200))
    expect(await typed.getAttribute('readonly')).not.toBeNull()
    await typed.focus()
    await owner.keyboard.type(' e algo particular para o Bruno')
    await owner.keyboard.press('Enter')
    expect(await typed.inputValue()).toBe('Rascunho do mural')
    expect(await owner.locator('.composer__send').isDisabled()).toBe(true)
    await shot(owner, 'wide-pair-opening')
    await owner.locator(`${FIELD}[placeholder*="Bruno Ficticio"]`).waitFor()
    expect((await admin.query(`SELECT count(*)::int AS n FROM messages WHERE text LIKE '%Rascunho do mural%' OR text LIKE '%particular para o Bruno%'`)).rows[0].n).toBe(0)
    await say(owner, 'Agora sim, Bruno')
    await bruno.locator('.sidebar .person-item', { hasText: 'Ana Ficticia' }).click()
    await bruno.locator('.messages').getByText('Agora sim, Bruno', { exact: true }).waitFor()
    // Back in the channel, the draft is as it was before the click, and sends there.
    await owner.locator('.sidebar').getByText('mural').click()
    await expect.poll(() => owner.locator(`${FIELD}[placeholder*="mural"]`).inputValue()).toBe('Rascunho do mural')
    await owner.locator(FIELD).press('Enter')
    await expect.poll(async () => (await admin.query<{ pair: boolean; text: string }>(`SELECT c.pair, m.text FROM messages m JOIN conversations c ON c.id = m.conversation_id WHERE m.text LIKE 'Rascunho do mural%'`)).rows).toEqual([{ pair: false, text: 'Rascunho do mural' }])
    // Changed her mind while it was on its way: she stays where she went, though the conversation was made.
    await owner.locator('.sidebar .person-item', { hasText: 'Caio Ficticio' }).click()
    await owner.locator('.sidebar').getByText('geral').click()
    await owner.locator(`${FIELD}[placeholder*="geral"]`).waitFor()
    await new Promise((r) => setTimeout(r, 3_500))
    expect(await owner.locator(`${FIELD}[placeholder*="geral"]`).count()).toBe(1)
    await expect.poll(async () => (await admin.query(`SELECT count(*)::int AS n FROM conversations WHERE pair`)).rows[0].n).toBe(3)
    await say(owner, 'Ainda no geral')
    await expect.poll(async () => (await admin.query<{ name: string }>(`SELECT c.name FROM messages m JOIN conversations c ON c.id = m.conversation_id WHERE m.text = 'Ainda no geral'`)).rows).toEqual([{ name: 'geral' }])
    await owner.context().unroute('**/rpc*')
    await owner.locator('.sidebar').getByText('mural').click()
    await owner.getByText('Bom dia no mural', { exact: true }).waitFor()
    expect(await owner.locator('body').innerText()).not.toMatch(/conversa so nossa|so entre nos/)

    // In the database: one pair of two, closed; the closed channel with its two; each message once.
    const rows = (await admin.query<{ name: string; closed: boolean; pair: boolean; people: number }>('SELECT c.name, c.closed, c.pair, (SELECT count(*)::int FROM conversation_people p WHERE p.conversation_id = c.id) AS people FROM conversations c ORDER BY c.created_at')).rows
    expect(rows.filter((r) => r.pair)).toEqual([0, 1, 2].map(() => expect.objectContaining({ closed: true, people: 2 })))
    expect(rows.find((r) => r.name === 'projeto-sigiloso')).toEqual(expect.objectContaining({ closed: true, pair: false, people: 2 }))
    expect(rows.find((r) => r.name === 'mural')).toEqual(expect.objectContaining({ closed: false, pair: false, people: 0 }))

    for (const [who, w] of [['owner', ownerWatch], ['bruno', brunoWatch], ['caio', caioWatch]] as const) {
      expect([...w.methods].filter((m) => !SERVED.includes(m)), who).toEqual([])
      expect(w.failed, who).toEqual([])
      expect(w.errors, who).toEqual([])
    }
    expect(caioWatch.methods).toContain('openPair')
    expect(ownerWatch.methods).toContain('createChannel')

    // Restarted: the phone comes back with its channel and its conversation, and the owner still without it.
    // Both pages start over by themselves, and that would cut short a `goto` of the test at that moment.
    const startedOver = Promise.all([caio.waitForEvent('domcontentloaded'), owner.waitForEvent('domcontentloaded')])
    await stop()
    await start()
    await startedOver
    await caio.goto(`${url()}/`)
    await caio.locator(FIELD).waitFor()
    await caio.locator('.mobile-nav').click()
    await expect.poll(() => sidebar(caio)).toContain('mural')
    expect(await sidebar(caio)).not.toContain(OPEN_LABEL)
    expect(await sidebar(caio)).not.toContain(CLOSED_LABEL)
    await caio.locator('.sidebar .person-item', { hasText: 'Bruno Ficticio' }).click()
    await caio.getByText('Combinado, so entre nos', { exact: true }).waitFor()
    await expect.poll(() => sawPublic).toBe(true)
    expect(sawPrivate).toBe(false)
    await stream.detach()
    await owner.goto(`${url()}/`)
    await owner.locator(FIELD).waitFor()
    expect(await owner.locator('body').innerText()).not.toMatch(/so entre nos|conversa so nossa/)
    await owner.locator('.sidebar .nav-item', { hasText: CLOSED_LABEL }).getByText('#projeto-sigiloso', { exact: true }).waitFor()
    // A readable label never displaces the #name in the quick switcher.
    await owner.locator('.sidebar').getByText('geral', { exact: true }).click()
    await owner.locator(`${FIELD}[placeholder*="geral"]`).waitFor()
    const mod = await owner.evaluate(() => /Mac/.test(navigator.platform) ? 'Meta' : 'Control')
    await owner.keyboard.press(mod + '+k')
    await owner.locator('.search input').fill('#projeto-sigiloso')
    await owner.getByRole('option', { name: /#projeto-sigiloso/ }).filter({ hasText: CLOSED_LABEL }).click()
    await labeledChannel(owner, CLOSED_LABEL, 'projeto-sigiloso')
    await owner.getByText('Pauta reservada do projeto', { exact: true }).waitFor()
    const restored = await openChannelSummary(owner)
    expect(await restored.inputValue()).toBe(CHANNEL_SUMMARY)
    expect(caioWatch.errors).toEqual([])
  }, 300_000)
})

async function openChannelSummary(page: Page) {
  await page.getByTitle('O que esta conversa já cobriu').click()
  const field = page.getByRole('textbox', { name: 'Resumo da conversa' })
  await field.waitFor()
  return field
}

// The member sees the keeper's edit live, read-only. Reopening the thread loads the saved text.
async function checkThreadSummary(owner: Page, member: Page): Promise<void> {
  const open = async (page: Page) => {
    const root = page.locator('article.msg', { hasText: 'Pauta reservada do projeto' })
    await root.hover()
    await root.getByRole('button', { name: 'Responder na thread' }).click()
    await page.getByRole('button', { name: 'Resumo da thread' }).click()
    return page.getByRole('textbox', { name: 'Resumo da thread' })
  }
  const reader = await open(member)
  expect(await reader.isEditable()).toBe(false)
  const editor = await open(owner)
  await editor.fill(SUMMARY)
  await owner.getByRole('button', { name: 'Salvar resumo' }).click()
  await expect.poll(() => reader.inputValue()).toBe(SUMMARY)
  await owner.reload()
  const restored = await open(owner)
  expect(await restored.inputValue()).toBe(SUMMARY)
  for (const page of [owner, member]) await page.getByRole('button', { name: 'Fechar a thread' }).click()
}
