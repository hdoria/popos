// The app's real page on the built server (out/), on PostgreSQL, in Chromium (#21): the owner pairs a browser, a
// member joins with an invite in another, and the two talk in the general channel live, by name. The page calls only
// what the server answers (Snapshot.postgres), shows no screen that needs anything else, and has no error, failed
// request or blank screen; after a restart both come back to the same conversation.
// Needs `npm run build`, Chromium (Playwright) and Docker: runs only with POSTGRES_PROOF=1.
import { type ChildProcess, execFileSync, spawn } from 'node:child_process'
import { randomBytes, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import pg from 'pg'
import { chromium, type Browser, type Page } from 'playwright'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { PostgresPeople } from '../src/core/postgres/people'
import { skipFirstSetup } from './helpers/first-setup'
import { cleanProof, connection, discardRevocations, ensureRoot, ensureServer, freePort, proofInstallation, type ProofInstallation } from './helpers/postgres-proof'

const PROOF = process.env['POSTGRES_PROOF'] === '1'
const REPO = join(import.meta.dirname, '..')
const BUILT = join(REPO, 'out', 'main', 'server.js')
// In CI a missing browser or build must fail the proof. Local database-only runs can omit them.
const ready = PROOF && (process.env['GITHUB_ACTIONS'] === 'true' || (existsSync(BUILT) && existsSync(chromium.executablePath())))
const FIELD = '.composer__field textarea'

// What a page did: the methods it called, what failed over HTTP, and the errors it threw.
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

describe.skipIf(!ready)('the chat in the browser on PostgreSQL', () => {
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
      BRAND_DIR: join(data, 'brand')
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
    root = join(mkdtempSync(join(tmpdir(), 'pg-chat-ui-')), 'proof')
    mkdirSync(root)
    const { path, id } = ensureRoot(root)
    db = proofInstallation(path, id, 'empty', { id: randomUUID(), port: await freePort() }, { adminPassword: randomBytes(24).toString('hex'), appPassword: '', serverKey: randomBytes(32).toString('base64') })
    await ensureServer(db)
    admin = new pg.Pool(connection(db, 'admin'))
    admin.on('error', () => undefined)
    data = mkdtempSync(join(tmpdir(), 'pg-chat-ui-data-'))
    revocations = mkdtempSync(join(tmpdir(), 'pg-chat-ui-registry-'))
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

  it('keeps chat and skills across restart and revokes a shared folder during a search', async () => {
    // No explicit installation name. The sidebar follows the brand across a restart with the same registry.
    const brandDir = join(data, 'brand')
    mkdirSync(brandDir)
    const setBrand = (name: string) => writeFileSync(join(brandDir, 'brand.json'), JSON.stringify({ name }))
    setBrand('Pomar')
    cli('owner', 'Ana Ficticia')
    await start()
    const context = async (): Promise<Page> => {
      const ctx = await browser.newContext({ locale: 'pt-BR', viewport: { width: 1280, height: 800 }, serviceWorkers: 'block' })
      // Nothing leaves for another site.
      await ctx.route('**/*', (route) => (new URL(route.request().url()).origin === url() ? route.continue() : route.abort()))
      const page = await ctx.newPage()
      page.setDefaultTimeout(20_000)
      return page
    }

    // The owner pairs this browser with the code `pair` prints.
    const owner = await context()
    const ownerWatch = watch(owner)
    const code = /\?code=([\w-]+)/.exec(cli('pair'))![1]!
    await owner.goto(`${url()}/?code=${code}`)
    await Promise.all([owner.waitForURL(`${url()}/`), owner.locator('form[action="./pair"] button').click()])
    await skipFirstSetup(owner)
    await owner.locator(FIELD).waitFor()
    await expect.poll(() => owner.locator('.sidebar').innerText()).toContain('geral')
    expect(await owner.locator('.workspace__name').first().innerText()).toBe('Pomar')

    // A proxy may refuse /events while serving the page. Retry the stream,
    // never the whole page. When the proxy recovers, the first state arrives.
    const first = await owner.context().newPage()
    try {
      let attempts = 0
      let loads = 0
      first.on('load', () => loads++)
      await first.route('**/events', (route) => ++attempts === 1 ? route.fulfill({ status: 403 }) : route.continue())
      await first.goto(url())
      await first.locator(FIELD).waitFor()
      expect(attempts).toBe(2)
      expect(loads).toBe(1)
    } finally {
      await first.close()
    }

    // A member joins with an invite, in another browser, while the owner's page is open.
    const people = new PostgresPeople(admin)
    const ownerPerson = (await people.people()).find((p) => p.role === 'owner')!
    const joinTeam = async (role: 'member' | 'admin', name: string) => {
      const invite = await people.createInvite(ownerPerson, { role })
      const page = await context()
      const seen = watch(page)
      await page.goto(`${url()}/?invite=${invite.code}`)
      await page.locator('#name').fill(name)
      await Promise.all([page.waitForURL(`${url()}/`), page.locator('form[action="./join"] button').click()])
      await page.locator(FIELD).waitFor()
      return { page, seen }
    }
    const { page: member, seen: memberWatch } = await joinTeam('member', 'Bruno Ficticio')

    const say = async (page: Page, text: string): Promise<void> => {
      const field = page.locator(FIELD)
      await field.fill(text)
      await field.press('Enter')
    }
    await say(owner, 'Bom dia, equipe.')
    await member.getByText('Bom dia, equipe.', { exact: true }).waitFor()
    await say(member, 'Bom dia! Chegando agora.')
    await owner.getByText('Bom dia! Chegando agora.', { exact: true }).waitFor()
    // The owner's page, open before the member came, names them.
    await expect.poll(() => owner.locator('.conversation').innerText()).toContain('Bruno Ficticio')
    // Keyboard commands must offer the same actions as the sidebar.
    const mod = await owner.evaluate(() => /Mac/.test(navigator.platform) ? 'Meta' : 'Control')
    await owner.keyboard.press(mod + '+k')
    await owner.locator('.search input').waitFor()
    const choices = await owner.locator('.search__hit .grow').allTextContents()
    expect(choices.some((label) => /Tuca|Vault|Cofre|Settings|Configurações|Connectors|Conectores/.test(label))).toBe(false)
    // Making a channel answers on PostgreSQL: the command and the shortcut open its dialog, and Escape closes it.
    expect(choices.some((label) => /Novo canal/.test(label))).toBe(true)
    await owner.keyboard.press('Escape')
    await owner.keyboard.press(mod + '+n')
    await owner.locator('.modal').getByText('Novo canal').first().waitFor()
    await owner.keyboard.press('Escape')
    await expect.poll(() => owner.locator('.modal').count()).toBe(0)
    await owner.keyboard.press(mod + '+,')
    await owner.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))))
    expect(await owner.locator('.modal').count()).toBe(0)
    expect(await owner.locator(FIELD).isVisible()).toBe(true)
    for (const path of ['settings', 'connectors', 'vault']) {
      await owner.evaluate((name) => {
        location.hash = '#/' + name
        return new Promise<void>((done) => window.addEventListener('hashchange', () => requestAnimationFrame(() => done()), { once: true }))
      }, path)
      expect(await owner.locator(FIELD).isVisible(), path).toBe(true)
    }
    await expect.poll(() => member.locator('.conversation').innerText()).toContain('Ana Ficticia')
    const rows = (await admin.query<{ text: string; author_id: string }>('SELECT text, author_id FROM messages ORDER BY seq')).rows
    expect(rows.map((r) => r.text)).toEqual(['Bom dia, equipe.', 'Bom dia! Chegando agora.'])

    // Only what the server answers, nothing that leads where it doesn't, and no error.
    const served = ['snapshot', 'firstSetup', 'putOffFirstSetup', 'arrival', 'endArrival', 'inbox', 'olderMessages', 'threadMessages', 'searchMessages', 'setChannelPeople', 'sendMessage', 'typing', 'markRead', 'createChannel', 'openPair', 'openDm', 'createAgent', 'updateAgent', 'agentReplies', 'listRoutines', 'listSkills']
    for (const [who, page, w] of [['owner', owner, ownerWatch], ['member', member, memberWatch]] as const) {
      expect([...w.methods].filter((m) => !served.includes(m)), who).toEqual([])
      expect(w.failed, who).toEqual([])
      expect(w.errors, who).toEqual([])
      const sidebar = await page.locator('.sidebar').innerText()
      // The agents' section only for whoever may make one (the owner): a member sees it once there are agents.
      const absent = ['Loja', 'Missões', 'Conectores', 'Cofre', 'Enviar feedback', 'Tuca', ...(who === 'member' ? ['Agentes', 'AGENTES'] : [])]
      expect(sidebar, who).toContain('Conhecimento')
      expect(sidebar, who).toContain('Operação')
      expect(await page.locator('.in-room__add, .messages--empty button').count(), who).toBe(0)
      for (const word of absent) expect(sidebar, `${who}: ${word}`).not.toContain(word)
      expect(await page.locator('.modal').count(), `${who}: no dialog over the chat`).toBe(0)
      // Pictures and files go with messages on PostgreSQL (test/postgres-message-attachments-web.test.ts).
      expect(await page.locator('.composer button[title^="Anexar"]').count(), `${who}: the clip`).toBe(1)
    }

    const manager = await joinTeam('admin', 'Clara Ficticia')
    await checkSkills(owner, member, manager.page)
    expect(manager.seen.failed).toEqual([])
    expect(manager.seen.errors).toEqual([])
    await manager.page.context().close()

    // Restarted: both come back to the conversation as it was. Both pages start over by themselves, and that
    // would cut short a `goto` of the test at that moment.
    const startedOver = Promise.all([owner.waitForEvent('domcontentloaded'), member.waitForEvent('domcontentloaded')])
    await stop()
    setBrand('Lume')
    await start()
    await startedOver
    for (const page of [owner, member]) {
      await page.goto(`${url()}/`)
      await page.locator(FIELD).waitFor()
      await page.getByText('Bom dia! Chegando agora.', { exact: true }).waitFor()
      expect(await page.locator('.workspace__name').first().innerText()).toBe('Lume')
    }
    // Drop just the first successful send acknowledgement at the browser bridge. The real server
    // committed the message, and the other browser saw it, before the sender presses Enter again.
    await owner.evaluate(() => {
      const post = MessagePort.prototype.postMessage
      let next: number | undefined
      MessagePort.prototype.postMessage = function (message, options?: StructuredSerializeOptions | Transferable[]) {
        if (message?.method === 'sendMessage') next = message.id
        else if (next !== undefined && message?.id === next) {
          MessagePort.prototype.postMessage = post
          document.body.dataset.lostAck = '1'
          return post.call(this, { id: next, transport: 0 })
        }
        return Reflect.apply(post, this, [message, options])
      }
    })
    const retry = 'Confirmação perdida.'
    const file = { name: 'nota.txt', mimeType: 'text/plain', buffer: Buffer.from('anexo') }
    const pick = async (): Promise<void> => {
      await owner.locator('.composer input[type="file"]').setInputFiles(file)
      await owner.locator('.composer__file').waitFor()
    }
    await pick()
    await say(owner, retry)
    await member.getByText(retry, { exact: true }).waitFor()
    await owner.locator('body[data-lost-ack]').waitFor()
    expect(await owner.locator(FIELD).inputValue()).toBe(retry)
    await owner.reload()
    await owner.locator(FIELD).waitFor()
    expect(await owner.locator(FIELD).inputValue()).toBe(retry)
    expect(await owner.locator('.composer__file').count()).toBe(0)
    await pick()
    await owner.locator(FIELD).press('Enter')
    await expect.poll(() => owner.locator(FIELD).inputValue()).toBe('')
    const copies = async () => (await admin.query('SELECT id FROM messages WHERE text = $1', [retry])).rowCount
    expect(await copies()).toBe(1)
    expect((await admin.query('SELECT id FROM message_attachments WHERE name = $1', [file.name])).rowCount).toBe(1)
    await pick()
    await say(owner, retry)
    await expect.poll(() => member.getByText(retry, { exact: true }).count()).toBe(2)
    expect(await copies()).toBe(2)
    await checkSharing(owner, member)
    await checkSkillRestore(owner, member)
    expect([...memberWatch.methods].filter((m) => /skill/i.test(m))).toEqual(['listSkills'])

    expect(ownerWatch.errors).toEqual([])
    expect(memberWatch.errors).toEqual([])
    expect(readdirSync(data).filter((f) => /\.db(-wal|-shm)?$/.test(f))).toEqual([])
  }, 300_000)
})

const SKILL = 'revisar-pedido'
const ORIGINAL = 'Confira a quantidade.'
const EDITED = 'Confira a quantidade e o prazo.'

async function openSkills(page: Page): Promise<void> {
  await page.locator('.sidebar .rail__item', { hasText: 'Conhecimento' }).click()
  await page.locator('[data-tab=skills]').click()
  await page.getByRole('tabpanel', { name: 'Skills' }).waitFor()
}

// Leave the member on the recipe while the admin changes and then withdraws it.
async function checkSkills(owner: Page, member: Page, manager: Page): Promise<void> {
  await Promise.all([owner, member, manager].map(openSkills))
  await owner.getByRole('button', { name: 'Nova skill' }).click()
  const form = owner.locator('.modal')
  await form.getByLabel('Nome').fill('Revisar pedido')
  await form.getByLabel('Quando usar').fill('Antes de confirmar o pedido.')
  await form.getByLabel('Receita').fill(ORIGINAL)
  await form.getByRole('button', { name: 'Criar skill' }).click()
  await owner.locator('.skill-line', { hasText: SKILL }).waitFor()

  const panel = member.getByRole('tabpanel', { name: 'Skills' })
  await panel.locator('.skill-line', { hasText: SKILL }).click()
  await panel.locator('.recipe').getByText(ORIGINAL, { exact: true }).waitFor()
  expect(await panel.getByRole('button', { name: /^(Editar|Arquivar|mudar)$/ }).count()).toBe(0)
  expect(await panel.getByText('Histórico', { exact: true }).count()).toBe(0)

  await manager.locator('.skill-line', { hasText: SKILL }).click()
  await manager.getByRole('button', { name: 'Editar', exact: true }).click()
  await manager.locator('.modal').getByLabel('Receita').fill(EDITED)
  await manager.locator('.modal').getByRole('button', { name: 'Salvar' }).click()
  await manager.locator('.recipe').getByText(EDITED, { exact: true }).waitFor()
  await panel.locator('.recipe').getByText(EDITED, { exact: true }).waitFor()
  await manager.getByRole('button', { name: 'Arquivar', exact: true }).click()
  await manager.getByRole('button', { name: /^Arquivadas/ }).waitFor()
  await panel.getByText('Nenhuma skill em uso ainda.').waitFor()
  expect(await panel.locator('.skill-line, .recipe').count()).toBe(0)
  expect(await panel.getByRole('button', { name: /Arquivadas|Nova skill|Importar/ }).count()).toBe(0)
}

async function checkSkillRestore(owner: Page, member: Page): Promise<void> {
  await Promise.all([owner, member].map(openSkills))
  await member.getByText('Nenhuma skill em uso ainda.').waitFor()
  await owner.getByRole('button', { name: /^Arquivadas/ }).click()
  await owner.locator('.skill-line--off', { hasText: SKILL }).getByRole('button', { name: 'Reativar' }).click()
  for (const page of [owner, member]) {
    await page.locator('button.skill-line', { hasText: SKILL }).click()
    await page.locator('.recipe').getByText(EDITED, { exact: true }).waitFor()
  }
  const history = owner.locator('.skill__history', { hasText: 'Clara Ficticia' })
  await history.getByRole('button', { name: 'Voltar a esta' }).click()
  for (const page of [owner, member]) await page.locator('.recipe').getByText(ORIGINAL, { exact: true }).waitFor()
}

// Revoke a grant while the recipient is looking at a search result. No reload or second search.
async function checkSharing(owner: Page, member: Page): Promise<void> {
  for (const page of [owner, member]) {
    await page.locator('.sidebar .rail__item', { hasText: 'Conhecimento' }).click()
    await page.locator('[data-tab=documents]').click()
    await page.locator('.dc-toolbar').waitFor()
  }
  await owner.locator('.dc-toolbar .btn--primary').click()
  await owner.getByText('Nova pasta', { exact: true }).first().click()
  await owner.locator('.modal form input').fill('Propostas compartilhadas')
  await owner.locator('.modal form button[type=submit]').click()
  await owner.locator('.dc-crumbs b', { hasText: 'Propostas compartilhadas' }).waitFor()
  await owner.locator('.dc-dropzone input[type=file]').setInputFiles({
    name: 'contrato.txt', mimeType: 'text/plain', buffer: Buffer.from('palavraficticia de teste')
  })
  await owner.locator('.dc-row', { hasText: 'contrato.txt' }).waitFor()
  const folder = member.locator('.dc-folder', { hasText: 'Propostas compartilhadas' })
  expect(await folder.count()).toBe(0)
  const access = async (level: string): Promise<void> => {
    await owner.locator('.dc-fhead .btn--ghost').first().click()
    await owner.locator('.dc-acc', { hasText: 'Bruno Ficticio' }).locator('.pill-pick__btn').click()
    await owner.getByRole('radio', { name: level, exact: true }).click()
    await owner.locator('.modal__foot .btn--primary').click()
    await owner.locator('.dc-access__body').waitFor({ state: 'detached' })
  }
  await access('Vê')
  await folder.waitFor()
  await member.locator('.dc-toolbar input').first().fill('palavraficticia')
  const hit = member.locator('.dc-row', { hasText: 'contrato.txt' })
  await hit.waitFor()
  await access('Não vê')
  await hit.waitFor({ state: 'detached' })
  await member.locator('.dc-state__title', { hasText: 'palavraficticia' }).waitFor()
  await member.locator('.dc-toolbar input').first().fill('')
  await member.locator('.dc-folder').first().waitFor()
  expect(await folder.count()).toBe(0)
}
