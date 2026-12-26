// Agents in the app's real page on the built server (out/), on PostgreSQL, in Chromium (#35): the owner makes an
// agent in a dialog, a member on a phone-sized screen sees it live without its instructions, opens their private
// conversation with it from the sidebar, watches the answer being written and finds the same conversation after a
// reload, and the owner calls it by @handle in the channel. Without an AI service the page says agents don't answer
// and promises nothing. The server's AI service is answered inside the server process by test/helpers/
// fake-openai.mjs, which refuses anything leaving the machine: nothing reaches OpenAI. openai-in-parts.ts sends the
// answers asked for in parts, and fake-agent-draft.ts writes the draft of a new agent.
// Needs `npm run build`, Chromium (Playwright) and Docker: runs only with POSTGRES_PROOF=1.
import { type ChildProcess, execFileSync, spawn } from 'node:child_process'
import { randomBytes, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import pg from 'pg'
import { chromium, type Browser, type Page } from 'playwright'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { PostgresPeople } from '../src/core/postgres/people'
import { makeAgent } from './helpers/make-agent'
import { cleanProof, connection, discardRevocations, ensureRoot, ensureServer, freePort, proofInstallation, type ProofInstallation } from './helpers/postgres-proof'

const PROOF = process.env['POSTGRES_PROOF'] === '1'
const REPO = join(import.meta.dirname, '..')
const BUILT = join(REPO, 'out', 'main', 'server.js')
const FAKES = ['fake-openai.mjs', 'openai-in-parts.ts', 'fake-agent-draft.ts'].map((name) => join(REPO, 'test', 'helpers', name))
const ready = PROOF && (process.env['GITHUB_ACTIONS'] === 'true' || (existsSync(BUILT) && existsSync(chromium.executablePath())))
const FIELD = '.composer__field textarea'
const SECRET = 'PLAYBOOK-INTERNO: nunca citar as margens'
// Where the screenshots go, when asked (POSTGRES_UI_SHOTS): one per screen this test opens, wide and on a phone.
const SHOTS = process.env['POSTGRES_UI_SHOTS']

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

describe.skipIf(!ready)('agents in the browser on PostgreSQL', () => {
  let root = ''
  let db: ProofInstallation
  let admin: pg.Pool
  let browser: Browser
  let server: ChildProcess | undefined
  let data = ''
  let revocations = ''
  let port = 0
  let output = ''
  const url = (): string => `http://127.0.0.1:${port}`

  // The server's environment: nothing of this machine's settings or keys; the fixture key only when asked.
  const env = (keyed: boolean): NodeJS.ProcessEnv => {
    const c = connection(db, 'admin')
    const base = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('TUCANO_') && !/^(OPENAI|GEMINI)_API_KEY$/.test(name)))
    return {
      ...base,
      TUCANO_DATA: data,
      TUCANO_REVOCATIONS: revocations,
      TUCANO_HOST: '127.0.0.1',
      TUCANO_PORT: String(port),
      TUCANO_LOCALE: 'pt',
      TUCANO_DATABASE_URL: `postgres://${c.user}:${c.password}@${c.host}:${c.port}/${c.database}`,
      TUCANO_INSTALLATION_ID: db.identity.id,
      ...(keyed ? { TUCANO_OPENAI_API_KEY: 'fixture-only-not-a-key' } : {})
    }
  }
  const cli = (...args: string[]): string => execFileSync(process.execPath, [BUILT, ...args], { env: env(false), encoding: 'utf8', timeout: 60_000 })
  const start = async (keyed: boolean): Promise<void> => {
    output = ''
    // The simulated services go in first, whatever the server does after.
    server = spawn(process.execPath, [...FAKES.flatMap((fake) => ['--import', pathToFileURL(fake).href]), BUILT], { env: env(keyed), stdio: ['ignore', 'pipe', 'pipe'] })
    server.stdout!.on('data', (d: Buffer) => (output += d.toString()))
    server.stderr!.on('data', (d: Buffer) => (output += d.toString()))
    for (const end = Date.now() + 60_000; !/Tucano server: http/.test(output); await new Promise((r) => setTimeout(r, 100))) {
      if (server.exitCode !== null || Date.now() > end) throw new Error(`The server did not start:\n${output}`)
    }
    expect(output).toContain('[test] simulated AI service: nothing leaves this machine')
  }
  const stop = async (): Promise<void> => {
    if (!server || server.exitCode !== null) return
    const exited = new Promise((r) => server!.once('exit', r))
    server.kill('SIGTERM')
    await exited
  }

  beforeAll(async () => {
    root = join(mkdtempSync(join(tmpdir(), 'pg-agents-ui-')), 'proof')
    mkdirSync(root)
    const { path, id } = ensureRoot(root)
    db = proofInstallation(path, id, 'empty', { id: randomUUID(), port: await freePort() }, { adminPassword: randomBytes(24).toString('hex'), appPassword: '', serverKey: randomBytes(32).toString('base64') })
    await ensureServer(db)
    admin = new pg.Pool(connection(db, 'admin'))
    admin.on('error', () => undefined)
    data = mkdtempSync(join(tmpdir(), 'pg-agents-ui-data-'))
    revocations = mkdtempSync(join(tmpdir(), 'pg-agents-ui-registry-'))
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

  it('lets the owner make an agent that a member talks to privately and both call in the channel, wide and on a phone', async () => {
    cli('owner', 'Ana Ficticia')
    await start(true)
    const context = async (width: number, height: number): Promise<Page> => {
      const ctx = await browser.newContext({ locale: 'pt-BR', viewport: { width, height }, serviceWorkers: 'block' })
      await ctx.route('**/*', (route) => (new URL(route.request().url()).origin === url() ? route.continue() : route.abort()))
      const page = await ctx.newPage()
      page.setDefaultTimeout(20_000)
      return page
    }
    const shot = async (page: Page, name: string): Promise<void> => {
      if (SHOTS) await page.screenshot({ path: join(SHOTS, `${name}.png`), animations: 'disabled' })
    }
    // Nothing wider than the screen: no sideways scroll.
    const fits = (page: Page): Promise<boolean> => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1)
    const say = async (page: Page, text: string): Promise<void> => {
      const field = page.locator(FIELD)
      await field.fill(text)
      await field.press('Enter')
    }
    // On a phone the sidebar is a drawer behind the menu button.
    const drawer = async (page: Page): Promise<void> => {
      if ((page.viewportSize()?.width ?? 1280) > 760) return
      await page.locator('.mobile-nav').click()
      await page.locator('.app.is-nav-open .sidebar').waitFor()
    }

    const owner = await context(1280, 800)
    const ownerWatch = watch(owner)
    const code = /\?code=([\w-]+)/.exec(cli('pair'))![1]!
    await owner.goto(`${url()}/?code=${code}`)
    await Promise.all([owner.waitForURL(`${url()}/`), owner.locator('form[action="./pair"] button').click()])
    await owner.locator(FIELD).waitFor()

    const people = new PostgresPeople(admin)
    const ownerPerson = (await people.people()).find((p) => p.role === 'owner')!
    const invite = await people.createInvite(ownerPerson, { role: 'member' })
    const member = await context(390, 844)
    const memberWatch = watch(member)
    await member.goto(`${url()}/?invite=${invite.code}`)
    await member.locator('#name').fill('Bruno Ficticio')
    await Promise.all([member.waitForURL(`${url()}/`), member.locator('form[action="./join"] button').click()])
    await member.locator(FIELD).waitFor()

    // The owner makes the agent in its dialog.
    const geral = new URL(owner.url()).hash
    await makeAgent(owner, 'Lia', {
      testing: true,
      who: async (dialog) => {
        await dialog.locator('.swatch.c-teal').click()
        await dialog.getByRole('button', { name: 'Pelúcia' }).click()
        await dialog.getByText('chamam com @lia').waitFor()
        await shot(owner, 'owner-new-agent-who-1280')
      },
      job: async (dialog) => {
        await dialog.getByRole('button', { name: 'Atendimento' }).click()
        await shot(owner, 'owner-new-agent-job-1280')
        await dialog.locator('textarea').fill(SECRET)
        await dialog.getByLabel('Papel').fill('Atende fornecedores')
      }
    })
    await owner.locator('.agent-first').getByRole('button', { name: 'Ver perfil completo' }).waitFor()
    await shot(owner, 'owner-first-steps-1280')

    // In test, only the owner has it: tried in private, and released from there.
    const release = owner.getByRole('button', { name: 'Liberar para a equipe' })
    await owner.locator('.agent-row', { hasText: 'Lia' }).getByText('Em teste').waitFor()
    await say(owner, 'Um teste antes da equipe')
    await owner.getByText('Resposta simulada para: Um teste antes da equipe').waitFor()
    await shot(owner, 'owner-agent-testing-1280')
    await owner.setViewportSize({ width: 390, height: 844 })
    await release.waitFor()
    await expect(fits(owner)).resolves.toBeTruthy()
    await shot(owner, 'owner-agent-testing-390')
    await owner.setViewportSize({ width: 1280, height: 800 })
    await owner.emulateMedia({ colorScheme: 'dark' })
    await shot(owner, 'owner-agent-testing-dark-1280')
    await owner.emulateMedia({ colorScheme: 'light' })
    const inTest = new URL(owner.url()).hash
    await owner.locator('button.topbar__name').click()
    await owner.getByRole('button', { name: 'Ver perfil completo' }).click()
    await owner.getByRole('tab', { name: 'Pessoas' }).click()
    await owner.getByText('Em teste. Só estas pessoas veem este agente.').waitFor()
    await shot(owner, 'owner-agent-testing-page-1280')
    await owner.goto(`${url()}/${inTest}`)
    await member.reload()
    await member.locator(FIELD).waitFor()
    await expect(member.locator('.agent-row').count()).resolves.toBe(0)
    await release.click()
    await owner.getByText('Lia já está disponível para a equipe.').waitFor()
    await release.waitFor({ state: 'detached' })
    await shot(owner, 'owner-agent-released-1280')

    // A draft written from a description is only a form to review: closed there, it made nothing.
    await owner.getByRole('button', { name: 'Novo agente' }).click()
    const drafted = owner.locator('.new-agent')
    await drafted.getByLabel('Nome').fill('Rita')
    await drafted.getByRole('button', { name: 'Continuar' }).click()
    await expect(drafted.getByRole('button', { name: 'Escrever rascunho' }).isDisabled()).resolves.toBeTruthy()
    await drafted.getByLabel('Descreva o trabalho em uma frase').fill('Responder dúvidas de férias e benefícios usando nossas políticas')
    await shot(owner, 'owner-new-agent-describe-1280')
    await drafted.getByRole('button', { name: 'Escrever rascunho' }).click()
    await expect.poll(async () => await drafted.getByLabel('O que ele vai fazer?').inputValue()).toContain('Você responde dúvidas da equipe')
    await expect(drafted.getByLabel('Papel').inputValue()).resolves.toBe('Apoio de RH')
    await drafted.getByText('Política de férias e benefícios').waitFor()
    await shot(owner, 'owner-new-agent-draft-1280')
    await owner.setViewportSize({ width: 390, height: 844 })
    await expect(fits(owner)).resolves.toBeTruthy()
    await shot(owner, 'owner-new-agent-draft-390')
    await owner.setViewportSize({ width: 1280, height: 800 })
    await owner.emulateMedia({ colorScheme: 'dark' })
    await shot(owner, 'owner-new-agent-draft-dark-1280')
    await owner.emulateMedia({ colorScheme: 'light' })
    // The keyboard keeps its place through another draft.
    await drafted.getByRole('button', { name: 'Escrever de novo' }).press('Enter')
    await drafted.getByText('Rascunho pronto para revisar.').waitFor({ state: 'attached' })
    await expect(drafted.locator('.new-agent__redraft button:focus').count()).resolves.toBe(1)
    await owner.keyboard.press('Escape')
    await drafted.waitFor({ state: 'detached' })
    await expect(owner.locator('.agent-row', { hasText: 'Rita' }).count()).resolves.toBe(0)
    const used = await admin.query("SELECT purpose FROM ai_usage WHERE purpose = 'agent-draft'")
    expect(used.rows).toHaveLength(2)
    await owner.goto(`${url()}/${geral}`)
    await owner.locator(FIELD).waitFor()

    // Its gear opens its page, and the look unfolds under its face. What is not saved lasts through another screen and a
    // reload, and goes away when discarded.
    const lia = owner.locator('.agent-row', { hasText: 'Lia' })
    const profile = owner.locator('.agent-page')
    const unsaved = owner.locator('.agent-page__save')
    const nameOf = owner.getByLabel('Nome', { exact: true })
    await lia.hover()
    await lia.locator('.agent-row__gear').click()
    await owner.getByRole('tab', { name: 'Perfil' }).click()
    await profile.locator('textarea').waitFor()
    await shot(owner, 'owner-agent-page-profile-1280')
    await owner.getByRole('button', { name: 'Mudar a aparência' }).click()
    await owner.locator('.agent-hero__look .swatch.c-rose').click()
    await nameOf.fill('Lia Rascunho')
    await unsaved.getByText('Mudanças não salvas').waitFor()
    await shot(owner, 'owner-agent-page-look-1280')
    await expect.poll(() => owner.locator('.sidebar').innerText()).not.toContain('Lia Rascunho')
    await owner.goto(`${url()}/${geral}`)
    await owner.locator(FIELD).waitFor()
    await lia.hover()
    await lia.locator('.agent-row__gear').click()
    await owner.reload()
    await unsaved.waitFor()
    await expect(nameOf.inputValue()).resolves.toBe('Lia Rascunho')
    await unsaved.getByRole('button', { name: 'Descartar' }).click()
    await unsaved.waitFor({ state: 'detached' })
    await expect(nameOf.inputValue()).resolves.toBe('Lia')
    await owner.goto(`${url()}/${geral}`)
    await owner.locator(FIELD).waitFor()

    // The owner's other computer comes back to what was being written there, as long as it is signed in. Signed out while
    // it hears nothing, and reloaded before it hears, it keeps none of that (src/server/forget-texts.ts).
    const asleep = await context(1280, 800)
    await asleep.addInitScript(() => {
      window.name = Object.keys(sessionStorage).join(' ')
    })
    const [link = ''] = /\?code=[\w-]+/u.exec(cli('pair')) ?? []
    await asleep.goto(`${url()}/${link}`)
    await Promise.all([asleep.waitForURL(`${url()}/`), asleep.locator('form[action="./pair"] button').click()])
    await asleep.locator(FIELD).fill('Mensagem que ninguém mandou')
    await asleep.reload()
    await asleep.locator(FIELD).waitFor()
    await expect.poll(async () => await asleep.locator(FIELD).inputValue()).toBe('Mensagem que ninguém mandou')
    await asleep.locator('.agent-row', { hasText: 'Lia' }).hover()
    await asleep.locator('.agent-row', { hasText: 'Lia' }).locator('.agent-row__gear').click()
    await asleep.getByRole('tab', { name: 'Perfil' }).click()
    await asleep.getByLabel('Nome', { exact: true }).fill('Lia Dormindo')
    await asleep.getByText('Mudanças não salvas').waitFor()
    await asleep.route('**/*', async (route) => { await (route.request().isNavigationRequest() ? route.fallback() : route.abort()) })
    const cookies = await asleep.context().cookies()
    const key = cookies.find(({ name }) => name === 'tucano')?.value ?? ''
    const signedOut = await fetch(`${url()}/sign-out`, { method: 'POST', headers: { cookie: `tucano=${key}`, origin: url() } })
    expect(signedOut.status).toBe(204)
    await asleep.reload()
    await asleep.getByRole('status').waitFor()
    const opened = await asleep.evaluate(() => window.name)
    expect(opened.split(' ')).toStrictEqual(expect.arrayContaining(['tucano-agent-edits', 'tucano-drafts']))
    const left = await asleep.evaluate(() => Object.keys(sessionStorage).join(' '))
    expect(left).not.toContain('tucano-')
    await asleep.context().close()

    // The member, on a phone, hears of it live: no way to edit it, and never its instructions.
    const draft = 'Rascunho do canal @li'
    await member.locator(FIELD).fill(draft)
    await drawer(member)
    await expect.poll(() => member.locator('.sidebar').innerText()).toContain('Lia')
    expect(await member.locator('.agent-row__gear').count()).toBe(0)
    expect(await member.getByRole('button', { name: 'Novo agente' }).count()).toBe(0)
    await member.locator('.agent-row', { hasText: 'Lia' }).click({ button: 'right' })
    await member.locator('.menu').waitFor()
    expect(await member.locator('.menu').innerText()).not.toContain('Editar')
    await member.keyboard.press('Escape')
    expect(await member.content()).not.toContain(SECRET)
    // The look the owner chose, drawn on the member's screen too.
    await member.locator('.agent-row', { hasText: 'Lia' }).locator('.felt').waitFor()

    // Their private conversation, from the sidebar, once it opened: the answer is written while they watch. No
    // way to edit the agent as a member. The DM's own settings are theirs.
    const before = new URL(member.url()).hash
    // The old field stays read-only until the private conversation is ready. Hold the request so the
    // assertion does not depend on how quickly this machine answers it.
    let releaseDm!: () => void
    const openingDm = new Promise<void>((resolve) => { releaseDm = resolve })
    // Keep the origin guard active while the delay is removed, even for RPCs still in flight.
    await member.context().route('**/rpc?*', async (route) => {
      if ((route.request().postDataJSON() as { method?: string } | null)?.method === 'openDm') await openingDm
      await route.fallback()
    })
    try {
      await member.locator('.agent-row', { hasText: 'Lia' }).locator('.nav-item').first().click()
      const previous = member.locator(FIELD)
      await expect.poll(() => previous.getAttribute('readonly')).not.toBeNull()
      await previous.focus()
      await member.keyboard.type('Only for Lia')
      await member.keyboard.press('Enter')
      expect(await previous.inputValue()).toBe(draft)
    } finally {
      releaseDm()
    }
    await member.waitForFunction((was) => location.hash.startsWith('#/c/') && location.hash !== was, before)
    const dm = new URL(member.url()).hash
    await member.context().unroute('**/rpc?*')
    expect((await admin.query("SELECT 1 FROM messages WHERE text LIKE 'Only for Lia%' OR text LIKE 'Rascunho do canal%'")).rows).toEqual([])
    await member.locator(`${FIELD}[placeholder="Mensagem pra Lia"]`).waitFor()
    for (const label of ['Ajustes de Lia', 'Configurações de Lia']) expect(await member.getByRole('button', { name: label }).count(), label).toBe(0)
    await say(member, 'Oi Lia, me responde devagar')
    await member.getByText('Lia está escrevendo a resposta.').waitFor()
    await member.locator('.reply-rows .steps__now', { hasText: 'Pensando' }).waitFor()
    await member.locator('.reply-rows .avatar').waitFor()
    await shot(member, 'member-dm-writing-390')
    // Reload on a different conversation. The sidebar should show the waiting agent without opening its DM.
    await drawer(member)
    await member.locator('.sidebar').getByText('geral', { exact: true }).click()
    await member.waitForFunction((url) => location.hash !== url, dm)
    await member.reload()
    await member.locator(FIELD).waitFor()
    await drawer(member)
    const liaRow = member.locator('.agent-row', { hasText: 'Lia' })
    await liaRow.locator('.working-dots:not(.is-done)').waitFor({ timeout: 5000 })
    await liaRow.locator('.nav-item').first().click()
    await member.getByText('Lia está escrevendo a resposta.').waitFor()
    writeFileSync(join(data, 'allow-reply'), '')
    await member.getByText('Resposta simulada para: Oi Lia, me responde devagar').waitFor()
    await member.locator('.reply-rows .msg').waitFor({ state: 'detached' })
    expect(await fits(member)).toBe(true)
    await shot(member, 'member-dm-answered-390')

    // Back after a reload: the same conversation, as it was. No one else reads it.
    await member.reload()
    await member.locator(FIELD).waitFor()
    expect(new URL(member.url()).hash).toBe(dm)
    await member.getByText('Resposta simulada para: Oi Lia, me responde devagar').waitFor()
    await member.getByText('Oi Lia, me responde devagar', { exact: true }).waitFor()
    expect(await owner.content()).not.toContain('me responde devagar')

    // With a provider's key, the words show as they come, also to a page that opens again, and the message takes their
    // place.
    rmSync(join(data, 'allow-reply'))
    await say(member, 'Me conta palavra por palavra, por favor')
    const whole = 'Resposta simulada para: Me conta palavra por palavra, por favor'
    const begun = member.locator('.reply-rows .msg', { hasText: whole.slice(0, 32) })
    await begun.waitFor()
    await expect(begun.textContent()).resolves.not.toContain(whole)
    await shot(member, 'member-dm-key-words-390')
    await member.reload()
    await begun.waitFor()
    writeFileSync(join(data, 'allow-reply'), '')
    await member.locator('.messages').getByText(whole).waitFor()
    await begun.waitFor({ state: 'detached' })
    await expect(member.getByText(whole).count()).resolves.toBe(1)
    await expect(owner.content()).resolves.not.toContain('palavra por palavra')

    // The member can choose how to receive replies in their own DM without editing Lia.
    const preferences = async () => {
      await member.locator('button.topbar__name').click()
      await member.locator('.agent-card__settings').click()
      await member.locator('.choices').waitFor()
    }
    await preferences()
    await member.getByRole('radio').nth(1).click()
    await member.getByRole('button', { name: 'Salvar', exact: true }).click()
    await member.locator('.choices').waitFor({ state: 'detached' })
    await member.reload()
    await member.locator(FIELD).waitFor()
    await preferences()
    expect(await member.getByRole('radio').nth(1).getAttribute('aria-checked')).toBe('true')
    await member.getByRole('button', { name: 'Cancelar', exact: true }).click()
    expect(await member.content()).not.toContain(SECRET)

    await say(member, 'Uma pergunta em particular')
    const privateThread = member.locator('.side-panel--thread')
    await privateThread.getByText('Resposta simulada para: Uma pergunta em particular').waitFor()
    await member.keyboard.press('Escape')
    await privateThread.waitFor({ state: 'detached' })
    await member.reload()
    await member.locator('.thread-reply__main').click()
    await privateThread.getByText('Resposta simulada para: Uma pergunta em particular').waitFor()
    await member.keyboard.press('Escape')
    await privateThread.waitFor({ state: 'detached' })
    expect(await owner.content()).not.toContain('Uma pergunta em particular')

    // In the channel, by @handle: the menu offers it, and both see the answer.
    await owner.locator('.sidebar').getByText('geral', { exact: true }).click()
    await owner.locator(FIELD).fill('@li')
    await owner.locator('.mention-menu__item', { hasText: '@lia' }).waitFor()
    rmSync(join(data, 'allow-reply'))
    await say(owner, '@lia qual o resumo de hoje? Responde devagar')
    // The answer goes to a thread of its own: until then the channel shows who is at work, and the thread too once open.
    const atWork = owner.locator('.messages .reply-rows .msg', { hasText: 'Pensando' })
    await atWork.locator('.avatar').waitFor()
    await shot(owner, 'owner-channel-writing-1280')
    // On a phone what it is doing keeps its words, with the buttons under it.
    await owner.setViewportSize({ width: 390, height: 844 })
    await shot(owner, 'owner-channel-writing-390')
    const words = await atWork.locator('.steps__now').evaluate((e) => [e.scrollWidth, e.clientWidth])
    expect(words[0]).toBeLessThanOrEqual(words[1] ?? 0)
    await expect(fits(owner)).resolves.toBeTruthy()
    await owner.setViewportSize({ width: 1280, height: 800 })
    await atWork.getByRole('button', { name: 'Ver thread' }).click()
    await owner.locator('.side-panel--thread .reply-rows .msg').waitFor()
    await expect(owner.locator('.reply-rows .msg').count()).resolves.toBe(1)
    await shot(owner, 'owner-thread-writing-1280')
    await owner.keyboard.press('Escape')
    writeFileSync(join(data, 'allow-reply'), '')
    const answered = async (page: Page, read = async (): Promise<void> => {}) => {
      // The sender sees the response card, another reader sees the thread link.
      await page.locator(page === owner ? '.thread-reply__main' : 'button.thread-link').click()
      const thread = page.locator('.side-panel--thread')
      await expect.poll(() => thread.innerText()).toMatch(/Resposta simulada para: Ana Ficticia:[\s\S]{0,20}@lia\s*qual o resumo de hoje\?/)
      await read()
      await page.keyboard.press('Escape')
      await thread.waitFor({ state: 'detached' })
    }
    // The answer called the owner in that thread, and the open thread reads it.
    await answered(owner, async () => {
      await expect.poll(() => ownerWatch.methods.has('readNotices')).toBe(true)
    })
    await drawer(member)
    await member.locator('.sidebar').getByText('geral', { exact: true }).click()
    await answered(member)
    expect(await fits(member)).toBe(true)
    await shot(owner, 'owner-channel-1280')
    await shot(member, 'member-channel-390')

    // The owner renames it, from its gear: the member's page follows.
    await owner.locator('.agent-row', { hasText: 'Lia' }).hover()
    await owner.locator('.agent-row', { hasText: 'Lia' }).locator('.agent-row__gear').click()
    await profile.waitFor()
    expect(await profile.locator('textarea').inputValue()).toBe(SECRET)
    await nameOf.fill('Lia Nova')
    await unsaved.getByRole('button', { name: 'Salvar' }).click()
    await unsaved.waitFor({ state: 'detached' })
    await owner.getByText('Salvo', { exact: true }).waitFor()
    await drawer(member)
    await expect.poll(() => member.locator('.sidebar').innerText()).toContain('Lia Nova')
    await member.keyboard.press('Escape')

    // Her page, from the card a click on her name opens: who may call her, and it comes back after a reload.
    await owner.locator('.agent-row', { hasText: 'Lia Nova' }).locator('.nav-item').first().click()
    await owner.locator(`${FIELD}[placeholder="Mensagem pra Lia Nova"]`).waitFor()
    await owner.locator('button.topbar__name').click()
    await owner.getByRole('dialog').getByRole('button', { name: 'Ver perfil completo' }).click()
    await owner.getByRole('tab', { name: 'Pessoas' }).click()
    await profile.getByText('Quem vê este agente e pode chamá-lo.').waitFor()
    await profile.locator('.agent-page__people li').first().waitFor()
    expect(new URL(owner.url()).hash).toMatch(/^#\/agent\//u)
    await owner.reload()
    await owner.getByRole('tab', { name: 'Pessoas' }).click()
    await profile.locator('.agent-page__people li').first().waitFor()
    await shot(owner, 'owner-agent-page-people-1280')
    await owner.getByRole('tab', { name: 'Canais e skills' }).click()
    await shot(owner, 'owner-agent-page-channels-1280')
    await owner.getByRole('tab', { name: 'Ferramentas e documentos' }).click()
    await shot(owner, 'owner-agent-page-tools-1280')
    // The wiki is switched among the documents, and saved with the rest.
    const wiki = profile.getByRole('switch', { name: /consulte a wiki/u })
    await wiki.click()
    await unsaved.getByRole('button', { name: 'Salvar' }).click()
    await unsaved.waitFor({ state: 'detached' })
    await expect(wiki.getAttribute('aria-checked')).resolves.toBe('true')
    await owner.getByRole('tab', { name: 'Perfil' }).click()
    await owner.emulateMedia({ colorScheme: 'dark' })
    await shot(owner, 'owner-agent-page-dark-1280')
    await owner.emulateMedia({ colorScheme: 'light' })
    // The same address says nothing to someone who doesn't manage agents.
    const other = await member.context().newPage()
    await other.goto(`${url()}/${new URL(owner.url()).hash}`)
    await other.locator('.sidebar').waitFor()
    await expect(other.locator('.agent-page').count()).resolves.toBe(0)
    await other.close()

    // On a phone the owner reaches its page from the DM's top bar, and it fits the screen.
    await owner.setViewportSize({ width: 390, height: 844 })
    await drawer(owner)
    const was = new URL(owner.url()).hash
    await owner.locator('.agent-row', { hasText: 'Lia Nova' }).locator('.nav-item').first().click()
    await owner.waitForFunction((h) => location.hash.startsWith('#/c/') && location.hash !== h, was)
    await owner.locator(`${FIELD}[placeholder="Mensagem pra Lia Nova"]`).waitFor()
    await owner.getByRole('button', { name: 'Configurações de Lia Nova' }).click()
    await profile.locator('textarea').fill('Outra instrução')
    await unsaved.waitFor()
    expect(await fits(owner)).toBe(true)
    await shot(owner, 'owner-agent-page-390')
    await unsaved.getByRole('button', { name: 'Descartar' }).click()

    // Both steps of a new agent fit there too, and leaving makes nothing.
    await drawer(owner)
    await owner.getByRole('button', { name: 'Novo agente' }).click()
    const making = owner.locator('.new-agent')
    await making.getByLabel('Nome').fill('Rascunho')
    await expect(fits(owner)).resolves.toBeTruthy()
    await shot(owner, 'owner-new-agent-who-390')
    await making.getByRole('button', { name: 'Continuar' }).click()
    await making.getByLabel('Descreva o trabalho em uma frase').waitFor()
    await expect(fits(owner)).resolves.toBeTruthy()
    await shot(owner, 'owner-new-agent-describe-390')
    await making.getByRole('button', { name: 'Voltar' }).click()
    // A double click changes one step: it neither creates the agent nor closes the dialog, though the next step is
    // shorter here and leaves the shade under the pointer.
    await making.getByRole('button', { name: 'Continuar' }).dblclick()
    await making.getByRole('button', { name: 'Em branco' }).click()
    await making.locator('textarea').fill('Texto que não pode sumir')
    await making.getByRole('button', { name: 'Voltar' }).dblclick()
    await making.getByLabel('Nome').waitFor()
    await making.getByRole('button', { name: 'Continuar' }).click()
    await expect(making.locator('textarea').inputValue()).resolves.toBe('Texto que não pode sumir')
    await making.getByRole('button', { name: 'Comercial' }).click()
    await making.getByRole('button', { name: 'Criar agente' }).waitFor()
    await expect(fits(owner)).resolves.toBeTruthy()
    await shot(owner, 'owner-new-agent-job-390')
    // Ana Ficticia is a person here: the server's refusal brings back the step that has the name.
    await making.getByRole('button', { name: 'Voltar' }).click()
    await making.getByLabel('Nome').fill('Ana')
    await making.getByRole('button', { name: 'Continuar' }).click()
    await making.locator('textarea').waitFor()
    await making.getByRole('button', { name: 'Criar agente' }).click()
    await making.getByRole('alert').getByText('Esse nome ou identificador já está em uso.').waitFor()
    await expect(making.getByLabel('Nome').inputValue()).resolves.toBe('Ana')
    await owner.keyboard.press('Escape')
    await making.waitFor({ state: 'detached' })
    await expect(owner.locator('.agent-row', { hasText: 'Rascunho' }).count()).resolves.toBe(0)
    await owner.setViewportSize({ width: 1280, height: 800 })

    // A member's existing DM becomes read-only, even after a reload. The manager can restore the
    // same agent from Archived without opening a new DM or using a desktop-only settings method.
    await member.goto(`${url()}/${dm}`)
    await member.locator(FIELD).waitFor()
    await owner.locator('.agent-row', { hasText: 'Lia Nova' }).hover()
    await owner.locator('.agent-row__gear').click()
    await owner.getByRole('button', { name: 'Mais ações' }).click()
    await owner.locator('.menu').getByText('Arquivar', { exact: true }).click()
    await owner.getByRole('button', { name: 'Arquivar Lia Nova', exact: true }).click()
    await member.getByText('Agente arquivado. Você ainda pode ler a conversa com Lia Nova.').waitFor()
    await member.reload()
    await member.getByText('Agente arquivado. Você ainda pode ler a conversa com Lia Nova.').waitFor()
    expect(await member.locator(FIELD).count()).toBe(0)
    expect(await member.content()).not.toContain(SECRET)
    await member.getByText('Oi Lia, me responde devagar', { exact: true }).waitFor()
    await owner.reload()
    const archived = owner.locator('.agent-sector').getByRole('button', { name: 'Arquivados' })
    const fold = owner.waitForRequest(r => new URL(r.url()).pathname === '/rpc' && r.postDataJSON()?.method === 'setMyFold')
    await archived.click()
    expect((await fold).postDataJSON().params).toEqual({ key: '+sector:archived', marked: true })
    await owner.locator('.agent-row.is-archived').hover()
    await owner.locator('.agent-row__gear').click()
    await owner.getByRole('button', { name: 'Reativar', exact: true }).click()
    await member.locator(`${FIELD}[placeholder="Mensagem pra Lia Nova"]`).waitFor()
    expect(new URL(member.url()).hash).toBe(dm)
    expect(await fits(member)).toBe(true)

    expect(ownerWatch.methods.has('setMyFold')).toBe(true)
    expect(memberWatch.methods.has('setMyFold')).toBe(false)
    const served = ['snapshot', 'setMyFold', 'inbox', 'listRoutines', 'listSkills', 'olderMessages', 'threadMessages', 'searchMessages', 'setChannelPeople', 'sendMessage', 'typing', 'markRead', 'openDm', 'createAgent', 'draftAgent', 'updateAgent', 'releaseAgent', 'archiveAgent', 'agentReplies', 'setThreads', 'aiOptions']
    // The agent's page asks these, and only of the owner here, who is also the one the answer in the channel calls.
    const page = ['peopleAndRoles', 'connections', 'docs', 'readNotices', 'agentMemories', 'webSearch']
    // Came in with an invite: the card that receives them asks who answers them, and ends once they write.
    for (const [who, w, asks] of [['owner', ownerWatch, [...served, ...page]], ['member', memberWatch, [...served, 'arrival', 'endArrival']]] as const) {
      expect([...w.methods].filter((m) => !asks.includes(m)), who).toEqual([])
      expect(w.failed, who).toEqual([])
      expect(w.errors, who).toEqual([])
    }
    const stored = (await admin.query<{ status: string }>('SELECT status FROM agent_replies ORDER BY created_at')).rows.map((r) => r.status)
    expect(stored).toEqual(['done', 'done', 'done', 'done', 'done'])

    // Without an AI service: the page says so, people still talk, and no answer is promised or comes.
    // Both pages start over by themselves, and that would cut short a `goto` of the test at that moment.
    const startedOver = Promise.all([owner.waitForEvent('domcontentloaded'), member.waitForEvent('domcontentloaded')])
    await stop()
    await start(false)
    await startedOver
    await member.goto(`${url()}/${dm}`)
    await member.locator(FIELD).waitFor()
    await member.getByText('Agentes não respondem neste servidor agora. Suas mensagens para Lia Nova ficam salvas, mas não vai ter resposta.').waitFor()
    await say(member, 'Alguém aí?')
    await expect.poll(() => member.locator(FIELD).inputValue()).toBe('')
    await member.getByText('Alguém aí?', { exact: true }).waitFor()
    expect(await member.locator('.side-panel--thread').count()).toBe(0)
    expect(await fits(member)).toBe(true)
    await shot(member, 'member-dm-off-390')
    await owner.goto(`${url()}/`)
    await owner.locator(FIELD).waitFor()
    await owner.locator('.sidebar').getByText('geral', { exact: true }).click()
    await owner.locator(FIELD).fill('@li')
    await owner.locator('.mention-menu').getByText('Agentes não respondem neste servidor agora.').waitFor()
    await shot(owner, 'owner-mention-off-1280')
    await owner.locator(FIELD).fill('')
    await say(owner, 'Seguimos sem agentes hoje.')
    await member.goto(`${url()}/`)
    await drawer(member)
    await member.locator('.sidebar').getByText('geral', { exact: true }).click()
    await member.getByText('Seguimos sem agentes hoje.', { exact: true }).waitFor()
    await new Promise((r) => setTimeout(r, 500))
    expect((await admin.query('SELECT 1 FROM agent_replies')).rows).toHaveLength(stored.length)
    // Deletion remains available without an AI service. The member keeps
    // the same read-only history live and after reopening the page.
    await member.goto(`${url()}/${dm}`)
    await member.locator(FIELD).waitFor()
    await owner.locator('.agent-row', { hasText: 'Lia Nova' }).hover()
    await owner.locator('.agent-row__gear').click()
    await owner.getByRole('button', { name: 'Mais ações' }).click()
    await owner.locator('.menu').getByText('Arquivar', { exact: true }).click()
    await owner.getByRole('button', { name: 'Arquivar Lia Nova', exact: true }).click()
    await member.getByText('Agente arquivado. Você ainda pode ler a conversa com Lia Nova.').waitFor()
    await owner.reload()
    // The archived section stays open for this owner across a server restart.
    await expect.poll(() => archived.getAttribute('aria-expanded')).toBe('true')
    await owner.locator('.agent-row.is-archived').hover()
    await owner.locator('.agent-row__gear').click()
    await owner.getByRole('button', { name: 'Excluir para sempre', exact: true }).click()
    const remove = owner.getByRole('button', { name: 'Apagar de vez', exact: true })
    await owner.locator('.modal input').fill('Lia')
    expect(await remove.isDisabled()).toBe(true)
    await owner.locator('.modal input').fill('Lia Nova')
    await remove.click()
    const gone = member.getByText('Lia Nova foi excluído. A conversa fica aqui pra ler.')
    await gone.waitFor()
    expect(await member.locator(FIELD).count()).toBe(0)
    await member.reload()
    await gone.waitFor()
    await member.getByText('Oi Lia, me responde devagar', { exact: true }).waitFor()
    await member.getByText('Alguém aí?', { exact: true }).waitFor()
    expect(await member.locator(FIELD).count()).toBe(0)
    expect(await member.content()).not.toContain(SECRET)
    expect([...ownerWatch.methods]).toContain('deleteAgent')
    expect([...memberWatch.methods]).not.toContain('deleteAgent')
    expect(memberWatch.errors).toEqual([])
    expect(ownerWatch.errors).toEqual([])
    expect(output).not.toContain(SECRET)
  }, 300_000)
})
