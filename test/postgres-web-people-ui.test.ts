// The people page on PostgreSQL in Chromium (#34), on the built server (out/): the owner invites a member and an
// admin from the page and copies each link, makes a custom role and gives it, takes it back and changes what every
// member holds, and the member's open page gains and loses the action without reloading. Each person picks their own
// theme, language and folded sections. The owner and admin can change the picture everyone sees. Removing the member
// closes both of their pages at once. The page calls only what the server answers, fits a 390 px phone and a wide
// screen, and shows no error.
// Needs `npm run build`, Chromium (Playwright) and Docker: runs only with POSTGRES_PROOF=1.
import { type ChildProcess, execFileSync, spawn } from 'node:child_process'
import { randomBytes, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import pg from 'pg'
import { type Browser, type BrowserContext, chromium, type Page } from 'playwright'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { PostgresAdministration } from '../src/core/postgres/administration'
import { PostgresPeople } from '../src/core/postgres/people'
import { skipFirstSetup } from './helpers/first-setup'
import { cleanProof, connection, discardRevocations, ensureRoot, ensureServer, freePort, proofInstallation, type ProofInstallation } from './helpers/postgres-proof'

const PROOF = process.env['POSTGRES_PROOF'] === '1'
const REPO = join(import.meta.dirname, '..')
const BUILT = join(REPO, 'out', 'main', 'server.js')
const ready = PROOF && (process.env['GITHUB_ACTIONS'] === 'true' || (existsSync(BUILT) && existsSync(chromium.executablePath())))
const FIELD = '.composer__field textarea'
// Where the pictures of the page go, when asked (a run's evidence); nothing is written otherwise.
const SHOTS = process.env['PEOPLE_UI_SHOTS'] ?? ''
const SERVED = ['snapshot', 'firstSetup', 'putOffFirstSetup', 'arrival', 'endArrival', 'listRoutines', 'listSkills', 'leave', 'purgePerson', 'activity', 'removedPeople', 'inbox', 'myDevices', 'olderMessages', 'threadMessages', 'searchMessages', 'setChannelPeople', 'sendMessage', 'markRead', 'peopleAndRoles', 'openInvites', 'invitePerson', 'joinedNoticeSeen', 'revokeInvite', 'renewInvite', 'saveRole', 'deleteRole', 'setPersonRoles', 'setPersonAccess', 'setRole', 'removePerson', 'suspendPerson', 'reactivatePerson', 'setMemberPermissions', 'setMyTheme', 'setMyLanguage', 'setMyFold', 'setMyName', 'setMyPicture', 'setWorkspacePicture', 'teams', 'teamLosses', 'effectiveAccess', 'saveTeam', 'deleteTeam', 'setTeamPeople', 'setTeamManagers', 'setTeamGrants', 'aiSettings', 'aiOptions', 'agentComputers', 'connections', 'companySignIn', 'myCompanyAccount', 'webPush']
// The one call only a member's page makes: the subscriptions they connected while they ran the installation. It
// answers with the caller's own alone (test/postgres-ai-audience.test.ts, test/postgres-web-ai-accounts-ui.test.ts).
const MEMBER_ONLY = ['myAiAccounts']

interface Watch {
  methods: Set<string>
  failed: string[]
  errors: string[]
  // While this page's line goes away: the person's access changes and the server retires it at the commit, or the
  // server restarts. A call on the old line is answered 410 (postgres-chat.ts): the page starts again and asks for
  // everything anew. At any other moment a 410 is a failure.
  lineChanging: boolean
}

function watch(page: Page): Watch {
  const w: Watch = { methods: new Set(), failed: [], errors: [], lineChanging: false }
  page.on('request', (r) => {
    if (new URL(r.url()).pathname !== '/rpc') return
    const method = (r.postDataJSON() as { method?: string } | null)?.method
    if (method) w.methods.add(method)
  })
  page.on('response', (r) => {
    const path = new URL(r.url()).pathname
    const retired = r.status() === 410 && path === '/rpc' && w.lineChanging
    if (r.status() >= 400 && path !== '/favicon.ico' && !retired) w.failed.push(`${r.status()} ${path}`)
  })
  page.on('pageerror', (e) => w.errors.push(e.message))
  return w
}

// `change` ends once every one of these pages has started again.
async function whileLinesChange(watches: Watch[], change: () => Promise<void>): Promise<void> {
  for (const w of watches) {
    w.lineChanging = true
  }
  await change()
  for (const w of watches) {
    w.lineChanging = false
  }
}

// What a page shows once it hears of a change and reads its lists again. A read the network lost comes 1, 3 or 9 seconds
// later (read-again.ts), and on a busy machine the news alone took over the second `expect.poll` gives. As long as the
// page's own waits.
const NEWS = { timeout: 20_000 }

describe.skipIf(!ready)('the people page in the browser on PostgreSQL', () => {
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
    const kept = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('TUCANO_') && !/OPENAI|GEMINI/.test(name)))
    return {
      ...kept,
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
    for (const name of ['OPENAI_API_KEY', 'TUCANO_OPENAI_API_KEY', 'GEMINI_API_KEY']) delete process.env[name]
    root = join(mkdtempSync(join(tmpdir(), 'pg-people-ui-')), 'proof')
    mkdirSync(root)
    const { path, id } = ensureRoot(root)
    db = proofInstallation(path, id, 'empty', { id: randomUUID(), port: await freePort() }, { adminPassword: randomBytes(24).toString('hex'), appPassword: '', serverKey: randomBytes(32).toString('base64') })
    await ensureServer(db)
    admin = new pg.Pool(connection(db, 'admin'))
    admin.on('error', () => undefined)
    data = mkdtempSync(join(tmpdir(), 'pg-people-ui-data-'))
    revocations = mkdtempSync(join(tmpdir(), 'pg-people-ui-registry-'))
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

  it('administers people, roles and invites from the page, live, by permission, with each person’s own display preferences', async () => {
    cli('owner', 'Ana Ficticia')
    await start()
    const contexts: BrowserContext[] = []
    const context = async (width = 1280): Promise<Page> => {
      const ctx = await browser.newContext({ locale: 'pt-BR', viewport: { width, height: 860 }, serviceWorkers: 'block', colorScheme: 'light' })
      await ctx.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: url() })
      // Nothing leaves for another site.
      await ctx.route('**/*', (route) => (new URL(route.request().url()).origin === url() ? route.continue() : route.abort()))
      contexts.push(ctx)
      const page = await ctx.newPage()
      page.setDefaultTimeout(20_000)
      return page
    }
    const theme = (page: Page): Promise<string> => page.evaluate(() => document.documentElement.dataset['theme'] ?? 'system')
    const card = (page: Page, title: string) => page.locator('.card').filter({ has: page.getByRole('heading', { name: title, exact: true }) })
    const openPeople = async (page: Page): Promise<void> => {
      await page.getByRole('button', { name: 'Pessoas e papéis' }).click()
      await card(page, 'Seu acesso').waitFor()
    }
    const permissionsOf = (page: Page): Promise<string[]> => page.locator('[data-testid="my-access"] li').allTextContents()
    const shoot = async (page: Page, name: string): Promise<void> => {
      // The sidebar's slide after a resize ends first (the season's lights keep going, so only transitions count).
      await page.evaluate(() => Promise.all(document.getAnimations().filter((a) => a instanceof CSSTransition).map((a) => a.finished)))
      // Nothing pushes the page sideways, at any width.
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1), name).toBe(true)
      expect(await page.evaluate(() => [...document.querySelectorAll('.people-roles .table__row')].every((row) => row.getBoundingClientRect().right <= window.innerWidth + 1)), name).toBe(true)
      if (!SHOTS) return
      await page.screenshot({ path: join(SHOTS, `${name}.png`) })
      // The page scrolls inside itself: its people and roles too.
      await page.locator('.people-roles__people').scrollIntoViewIfNeeded()
      await page.screenshot({ path: join(SHOTS, `${name}-people.png`) })
    }
    // Takes the link the page copied: the invite is made from the page, its link only ever on the clipboard.
    const copiedInvite = async (page: Page): Promise<string> => {
      const dialog = page.locator('.invite-ready')
      await dialog.waitFor()
      await dialog.getByRole('button', { name: 'copiar só o link' }).click()
      const link = await page.evaluate(() => navigator.clipboard.readText())
      expect(link).toMatch(new RegExp(`^${url()}/\\?invite=[\\w-]+$`))
      await dialog.getByRole('button', { name: 'Pronto' }).click()
      return link
    }
    const invite = async (page: Page, name: string, role: 'Membro' | 'Admin'): Promise<string> => {
      await card(page, 'Convites').getByRole('button', { name: 'Convidar' }).click()
      const form = page.locator('.modal')
      await form.getByLabel('Nome').fill(name)
      if (role === 'Admin') await form.getByRole('radio', { name: /^Admin/ }).click()
      else await form.locator('select').selectOption('all')
      await form.getByRole('button', { name: 'Criar convite' }).click()
      return copiedInvite(page)
    }
    const joinAs = async (link: string, name: string, width = 1280): Promise<Page> => {
      const page = await context(width)
      await page.goto(link)
      await page.locator('#name').fill(name)
      await Promise.all([page.waitForURL(`${url()}/`), page.locator('form[action="./join"] button').click()])
      await page.locator(FIELD).waitFor()
      return page
    }

    // The owner pairs a browser, opens the page from the sidebar and picks the dark theme.
    const owner = await context()
    const ownerWatch = watch(owner)
    const code = /\?code=([\w-]+)/.exec(cli('pair'))![1]!
    await owner.goto(`${url()}/?code=${code}`)
    await Promise.all([owner.waitForURL(`${url()}/`), owner.locator('form[action="./pair"] button').click()])
    await skipFirstSetup(owner)
    await owner.locator(FIELD).waitFor()
    await openPeople(owner)
    expect(await card(owner, 'Seu acesso').innerText()).toContain('Dono')
    await card(owner, 'Aparência').getByRole('radio', { name: 'Escuro' }).click()
    await expect.poll(() => theme(owner)).toBe('dark')

    // A member and an admin come in with the links the owner copied.
    const memberLink = await invite(owner, 'Bruno Ficticio', 'Membro')
    const adminLink = await invite(owner, 'Carla Ficticia', 'Admin')
    const ownerTab = await owner.context().newPage()
    const tabWatch = watch(ownerTab)
    await ownerTab.goto(url() + '/')
    await ownerTab.locator(FIELD).waitFor()
    const notice = (page: Page) => page.locator('.joined-card[role="status"]')
    const joined = async (name: string): Promise<void> => {
      for (const page of [owner, ownerTab]) await notice(page).getByText(`${name} entrou no time`, { exact: true }).waitFor()
    }
    const dismissed = async (): Promise<void> => {
      for (const page of [owner, ownerTab]) await notice(page).waitFor({ state: 'detached' })
    }
    const member = await joinAs(memberLink, 'Bruno Ficticio')
    const memberWatch = watch(member)
    await joined('Bruno Ficticio')
    // The notice reserves space below the conversation, also on a phone.
    for (const width of [390, 1280]) {
      await ownerTab.setViewportSize({ width, height: 860 })
      await expect.poll(() => notice(ownerTab).evaluate((card, field) => {
        const composer = document.querySelector(field)?.getBoundingClientRect()
        const bounds = card.getBoundingClientRect()
        return !!composer && composer.bottom <= bounds.top && bounds.bottom <= window.innerHeight &&
          bounds.left >= 0 && bounds.right <= window.innerWidth && card.scrollWidth <= card.clientWidth
      }, FIELD)).toBe(true)
    }
    expect(await notice(member).count()).toBe(0)
    // Reviewing the member's access acknowledges the notice on both of the inviter's tabs.
    await notice(owner).getByRole('button', { name: 'Ver o acesso', exact: true }).click()
    const access = owner.getByRole('dialog', { name: 'O que Bruno Ficticio vê', exact: true })
    expect(await access.locator('select').inputValue()).toBe('all')
    await access.getByRole('button', { name: 'Cancelar' }).click()
    await dismissed()
    expect(ownerWatch.methods.has('joinedNoticeSeen')).toBe(true)

    const adminPage = await joinAs(adminLink, 'Carla Ficticia')
    const adminWatch = watch(adminPage)
    await joined('Carla Ficticia')
    for (const page of [member, adminPage]) expect(await notice(page).count()).toBe(0)
    expect(await notice(ownerTab).getByRole('button', { name: 'Ver o acesso' }).count()).toBe(0)
    // An unread notice survives a reload. Closing it in that tab clears it in the other and on the next opening.
    await ownerTab.reload()
    await joined('Carla Ficticia')
    await notice(ownerTab).getByRole('button', { name: 'Fechar', exact: true }).click()
    await dismissed()
    expect(tabWatch.methods.has('joinedNoticeSeen')).toBe(true)
    await ownerTab.reload()
    await ownerTab.locator(FIELD).waitFor()
    expect(await notice(ownerTab).count()).toBe(0)
    await ownerTab.close()
    await expect.poll(() => card(owner, 'Pessoas').innerText(), NEWS).toContain('Carla Ficticia')
    await expect.poll(() => card(owner, 'Convites').innerText(), NEWS).toContain('Nenhum convite pendente')

    // An invite renewed and then taken back, from its row.
    await invite(owner, 'Davi Ficticio', 'Membro')
    const row = card(owner, 'Convites').locator('.table__row').filter({ hasText: 'Davi Ficticio' })
    // The list with the new invite is in before the next one is held.
    await row.waitFor()
    // The renewed link has a new id. Even if the list is slow, the old row must not cancel the spent id.
    let releaseInvites!: () => void
    const refresh = new Promise<void>((resolve) => { releaseInvites = resolve })
    await owner.context().route('**/rpc?*', async (route) => {
      if (route.request().postDataJSON()?.method === 'openInvites') await refresh
      await route.fallback()
    })
    try {
      await row.getByRole('button', { name: 'Gerar outro link' }).click()
      await copiedInvite(owner)
      expect(await row.getByRole('button', { name: 'Cancelar convite' }).isEnabled()).toBe(false)
    } finally {
      releaseInvites()
      await owner.context().unroute('**/rpc?*')
    }
    await row.getByRole('button', { name: 'Cancelar convite' }).click()
    await owner.locator('.modal').getByRole('button', { name: 'Cancelar convite' }).click()
    await expect.poll(() => card(owner, 'Convites').innerText(), NEWS).not.toContain('Davi Ficticio')

    // Cancelling leaves all channels available. Save a selection, inspect it
    // in a fresh editor, then return to all before assigning a custom role.
    const editAccess = card(owner, 'Pessoas').locator('[data-person="Bruno Ficticio"]').getByRole('button', { name: 'Editar acesso' })
    const editor = owner.locator('.access-dialog')
    await editAccess.click()
    await editor.locator('select').selectOption('picked')
    await editor.getByRole('button', { name: 'Cancelar' }).click()
    await editAccess.click()
    expect(await editor.locator('select').inputValue()).toBe('all')
    await editor.locator('select').selectOption('picked')
    await editor.getByRole('group', { name: 'Canais', exact: true }).getByRole('checkbox', { name: /^#/ }).check()
    const saveSelection = async (): Promise<void> => {
      await whileLinesChange([memberWatch], async () => {
        const refreshed = member.waitForEvent('domcontentloaded')
        await editor.getByRole('button', { name: 'Salvar' }).click()
        await editor.waitFor({ state: 'hidden' })
        await refreshed
      })
      await member.locator(FIELD).waitFor()
    }
    await saveSelection()
    await editAccess.click()
    expect(await editor.locator('select').inputValue()).toBe('picked')
    expect(await editor.getByRole('group', { name: 'Canais', exact: true }).getByRole('checkbox', { name: /^#/ }).isChecked()).toBe(true)
    await editor.getByRole('button', { name: 'Cancelar' }).click()

    // A team that gives the same channel, with the member as its manager: the access says both origins.
    const inTeam = owner.locator('.team-dialog')
    await card(owner, 'Equipes').getByRole('button', { name: 'Nova equipe' }).click()
    await owner.getByLabel('Nome da equipe').fill('Vendas')
    await owner.getByRole('button', { name: 'Criar equipe' }).click()
    await inTeam.getByRole('button', { name: 'Adicionar pessoas' }).click()
    await inTeam.getByRole('checkbox', { name: /Bruno Ficticio/ }).check()
    await inTeam.getByRole('button', { name: 'Adicionar 1 pessoa' }).click()
    const focused = (): Promise<string> => owner.evaluate(() => (document.activeElement as HTMLElement).innerText.split('\n')[0]!.trim())
    await expect.poll(focused).toBe('Adicionar pessoas')
    await inTeam.getByRole('button', { name: 'Tornar gestor' }).click()
    await inTeam.getByRole('button', { name: 'Tirar da gestão' }).waitFor()
    await expect.poll(focused).toBe('Tirar da gestão')
    for (const [open, back] of [['Renomear', 'Cancelar'], ['Excluir equipe', 'Cancelar'], ['Tirar', 'Cancelar']] as const) {
      await inTeam.getByRole('button', { name: open === 'Tirar' ? /^Tirar Bruno/ : open }).first().click()
      await owner.locator('.modal').last().getByRole('button', { name: back }).click()
      await expect.poll(focused, { message: open }).toBe(open)
    }
    await inTeam.getByRole('tab', { name: /O que a equipe dá/ }).click()
    await inTeam.getByRole('checkbox', { name: '#geral' }).check()
    // The server away, as a browser meets it: the window stays, with what was ticked, and says so.
    await owner.route('**/rpc?*', (route) => (['setTeamGrants', 'teams'].includes(route.request().postDataJSON()?.method) ? route.abort() : route.fallback()))
    await inTeam.getByRole('button', { name: 'Salvar' }).click()
    await inTeam.getByText('O servidor não confirmou a mudança.').waitFor()
    await inTeam.getByText('O servidor não está respondendo.').waitFor()
    expect(await inTeam.getByRole('checkbox', { name: '#geral' }).isChecked()).toBe(true)
    expect(await inTeam.getByRole('button', { name: 'Salvar' }).isEnabled()).toBe(false)
    // Asked while the server is still away: once it is back, the page may read the list by itself before the click.
    await inTeam.getByRole('button', { name: 'Tentar de novo' }).click()
    await expect(inTeam.getByText('O servidor não está respondendo.').isVisible()).resolves.toBeTruthy()
    await owner.unroute('**/rpc?*')
    await inTeam.getByText('O servidor não está respondendo.').waitFor({ state: 'detached' })
    await inTeam.getByRole('button', { name: 'Salvar' }).click()
    await inTeam.getByRole('tab', { name: 'O que a equipe dá (1)' }).waitFor()
    await expect.poll(() => owner.evaluate(() => document.activeElement?.id)).toBe('team-panel')
    await inTeam.getByRole('button', { name: 'Fechar' }).click()
    await card(owner, 'Pessoas').locator('[data-person="Bruno Ficticio"] .teams__link').click()
    await expect.poll(() => editor.getByRole('listitem').filter({ hasText: '#geral' }).locator('.tag').allInnerTexts()).toEqual(['Direto', 'Vendas'])
    await owner.keyboard.press('Escape')

    await editAccess.click()
    await editor.locator('select').selectOption('all')
    await saveSelection()

    // The member's page: their own access, the people, and nothing to administer.
    await openPeople(member)
    // The team they manage, without the owner's controls, until the owner deletes it.
    await card(member, 'Equipes').getByRole('button', { name: 'Gerenciar' }).click()
    await member.locator('.team-dialog').getByRole('button', { name: 'Sair desta equipe' }).waitFor()
    expect(await member.locator('.team-dialog').getByRole('button', { name: /Renomear|Excluir|gestor|gestão/ }).count()).toBe(0)
    await card(owner, 'Equipes').getByRole('button', { name: 'Gerenciar' }).click()
    await inTeam.getByRole('button', { name: 'Excluir equipe' }).click()
    await owner.locator('.team-delete').getByRole('button', { name: 'Excluir equipe' }).click()
    await member.locator('.team-dialog').waitFor({ state: 'detached' })
    await expect.poll(() => card(member, 'Equipes').count(), NEWS).toBe(0)
    await expect.poll(() => card(owner, 'Atividade').innerText(), NEWS).toContain('excluiu uma equipe')
    expect(await permissionsOf(member)).toEqual(['Escrever nas conversas', 'Chamar agentes nos canais', 'Conversar com agentes em DM', 'Criar canais'])
    await card(owner, 'Atividade').getByRole('listitem').first().waitFor()
    await card(owner, 'Quem saiu').waitFor()
    for (const title of ['Atividade', 'Quem saiu', 'Convites', 'Computador dos agentes']) expect(await card(member, title).count()).toBe(0)
    for (const method of ['activity', 'removedPeople', 'agentComputers']) {
      expect(ownerWatch.methods.has(method)).toBe(true)
      expect(memberWatch.methods.has(method)).toBe(false)
    }
    expect(await member.getByRole('button', { name: 'Remover' }).count()).toBe(0)
    expect(await card(member, 'Pessoas').innerText()).not.toContain('Gerenciar')

    // A custom role, given to the member: their open page gains the invites at once, and loses them when it goes.
    await card(owner, 'Papéis personalizados').getByRole('button', { name: 'Novo papel' }).click()
    await owner.locator('.modal').getByLabel('Nome do papel').fill('Recrutamento')
    await owner.locator('.modal').getByLabel('Convidar membros').check()
    await owner.locator('.modal').getByRole('button', { name: 'Salvar' }).click()
    await card(owner, 'Papéis personalizados').locator('[data-role="Recrutamento"]').waitFor()
    const bruno = card(owner, 'Pessoas').locator('[data-person="Bruno Ficticio"]')
    await bruno.getByRole('button', { name: 'Papéis' }).click()
    await owner.locator('.modal').getByLabel(/Recrutamento/).check()
    await owner.locator('.modal').getByRole('button', { name: 'Salvar' }).click()
    await card(member, 'Convites').getByRole('button', { name: 'Convidar' }).waitFor()
    expect(await card(member, 'Seu acesso').innerText()).toContain('Recrutamento')
    // Only member invites for them.
    await card(member, 'Convites').getByRole('button', { name: 'Convidar' }).click()
    expect(await member.locator('.modal').getByRole('radio').count()).toBe(1)
    await member.locator('.modal').getByRole('button', { name: 'Cancelar' }).click()
    await shoot(member, 'member-with-role-1280')

    await bruno.getByRole('button', { name: 'Papéis' }).click()
    await owner.locator('.modal').getByLabel(/Recrutamento/).uncheck()
    await owner.locator('.modal').getByRole('button', { name: 'Salvar' }).click()
    await expect.poll(() => card(member, 'Convites').count(), NEWS).toBe(0)
    expect(await permissionsOf(member)).not.toContain('Convidar membros')

    // What every member holds, the owner's to change: the member's page follows.
    await card(owner, 'Padrão dos membros').getByLabel('Criar canais').uncheck()
    await expect.poll(() => permissionsOf(member), NEWS).not.toContain('Criar canais')
    await card(owner, 'Padrão dos membros').getByLabel('Criar canais').check()
    await expect.poll(() => permissionsOf(member), NEWS).toContain('Criar canais')

    // The base role, the owner's alone; the member's page says it at once.
    const pictureRow = (page: Page) => page.locator('.people-roles .server-picture')
    expect(await pictureRow(member).count()).toBe(0)
    await bruno.getByLabel('Papel de Bruno Ficticio').selectOption('admin')
    await expect.poll(() => card(member, 'Seu acesso').innerText(), NEWS).toContain('Admin')
    await pictureRow(member).waitFor()
    await bruno.getByLabel('Papel de Bruno Ficticio').selectOption('member')
    await expect.poll(() => card(member, 'Seu acesso').innerText(), NEWS).toContain('Membro')
    await pictureRow(member).waitFor({ state: 'detached' })

    // The admin: invites for members only, no base roles to change, what every member holds to read only.
    await openPeople(adminPage)
    await card(adminPage, 'Convites').getByRole('button', { name: 'Convidar' }).click()
    expect(await adminPage.locator('.modal').getByRole('radio').count()).toBe(1)
    await adminPage.locator('.modal').getByRole('button', { name: 'Cancelar' }).click()
    expect(await adminPage.locator('select.person-row__role').count()).toBe(0)
    expect(await card(adminPage, 'Padrão dos membros').getByLabel('Criar canais').isDisabled()).toBe(true)
    expect(await card(adminPage, 'Pessoas').locator('[data-person="Bruno Ficticio"]').getByRole('button', { name: 'Remover' }).count()).toBe(1)
    expect(await card(adminPage, 'Pessoas').locator('[data-person="Ana Ficticia"] .people-roles__actions').getByRole('button').count()).toBe(0)

    // Each person's own theme: the member picks light, the owner stays dark, after a reload too.
    await card(member, 'Aparência').getByRole('radio', { name: 'Claro' }).click()
    await expect.poll(() => theme(member)).toBe('light')
    expect(await theme(owner)).toBe('dark')
    // Kept in the member's own preferences, with the rest of them; the owner's stay theirs.
    const prefsOf = async (name: string): Promise<Record<string, unknown>> => (await admin.query<{ prefs: Record<string, unknown> }>('SELECT prefs FROM people WHERE name = $1', [name])).rows[0]!.prefs
    await expect.poll(async () => (await prefsOf('Bruno Ficticio'))['theme']).toBe('light')
    expect(await prefsOf('Bruno Ficticio')).toMatchObject({ language: 'pt', onboarding: { done: true } })
    expect((await prefsOf('Ana Ficticia'))['theme']).toBe('dark')
    // The address keeps the page: a reload opens on it again.
    await member.reload()
    await card(member, 'Seu acesso').waitFor()
    expect(await theme(member)).toBe('light')

    // The page on a phone and on a wide screen.
    await shoot(owner, 'owner-1280')
    const phone = await context(390)
    const phoneWatch = watch(phone)
    const phoneCode = /\?code=([\w-]+)/.exec(cli('pair'))![1]!
    await phone.goto(`${url()}/?code=${phoneCode}`)
    await Promise.all([phone.waitForURL(`${url()}/`), phone.locator('form[action="./pair"] button').click()])
    await phone.locator(FIELD).waitFor()
    await phone.locator('.mobile-nav').click()
    await openPeople(phone)
    expect(await theme(phone)).toBe('dark')
    await shoot(phone, 'owner-390')
    await openPeople(member)
    await member.setViewportSize({ width: 390, height: 860 })
    await shoot(member, 'member-390')
    await member.setViewportSize({ width: 1280, height: 860 })

    // The owner's second page and another person hear the edit without a reload.
    const profile = card(owner, 'Você')
    const nameField = (page: Page) => card(page, 'Você').getByLabel('Como os agentes te chamam')
    await nameField(owner).fill('Ana Lopes')
    await profile.getByPlaceholder('Ex.: cuida do financeiro').fill('Projetos')
    await profile.getByRole('button', { name: 'Salvar' }).click()
    await expect.poll(() => nameField(phone).inputValue(), NEWS).toBe('Ana Lopes')
    await expect.poll(() => card(member, 'Pessoas').innerText(), NEWS).toContain('Ana Lopes')

    // Pick a synthetic image on the wide screen and clear it on the phone. The member sees both changes live.
    const memberPhoto = card(member, 'Pessoas').locator('[data-person="Ana Lopes"] img.avatar__photo')
    const phonePhoto = card(phone, 'Você').locator('img.avatar__photo')
    const image = await owner.evaluate(() => document.createElement('canvas').toDataURL().split(',')[1]!)
    await profile.locator('input[type=file]').setInputFiles({ name: 'avatar.png', mimeType: 'image/png', buffer: Buffer.from(image, 'base64') })
    await memberPhoto.waitFor()
    await phonePhoto.waitFor()
    await card(phone, 'Você').getByRole('button', { name: 'Tirar', exact: true }).click()
    await memberPhoto.waitFor({ state: 'detached' })
    await profile.getByRole('button', { name: 'Escolher uma foto' }).waitFor()

    // The admin picks a local square. The owner and member see it in their headers without a reload.
    const logo = (page: Page) => page.locator('.workspace-picker__button .workspace__logo')
    const workspaceImage = await adminPage.evaluate(() => {
      const canvas = document.createElement('canvas')
      canvas.width = canvas.height = 8
      const ctx = canvas.getContext('2d')!
      ctx.fillStyle = '#16785d'
      ctx.fillRect(0, 0, 8, 8)
      return canvas.toDataURL().split(',')[1]!
    })
    for (const page of [owner, member]) expect(await logo(page).textContent()).toBe('P')
    await pictureRow(adminPage).locator('input[type=file]').setInputFiles({ name: 'pomar.png', mimeType: 'image/png', buffer: Buffer.from(workspaceImage, 'base64') })
    const picture = await pictureRow(adminPage).locator('.server-picture__mark img').getAttribute('src')
    expect(picture).toMatch(/^data:image\//)
    expect(adminWatch.methods).toContain('setWorkspacePicture')
    const showsPicture = async (page: Page): Promise<void> => {
      const img = logo(page).locator('img')
      await img.waitFor()
      await expect.poll(() => img.evaluate(el => el instanceof HTMLImageElement && el.complete && el.naturalWidth > 0)).toBe(true)
      expect(await img.getAttribute('src')).toBe(picture)
    }
    for (const page of [owner, member]) await showsPicture(page)
    expect(await pictureRow(member).count()).toBe(0)

    // After a restart, both come back with their own theme and the shared picture. Every page starts over by
    // itself, and that would break a `reload` of the test at that moment. Until then a page can still ask on its
    // old line, for example to read again an inbox that the restart cut short, and the new server answers 410.
    await whileLinesChange([ownerWatch, memberWatch, adminWatch, phoneWatch], async () => {
      const startedOver = Promise.all([owner, member, adminPage, phone].map(async (page) => { await page.waitForEvent('domcontentloaded') }))
      await stop()
      await start()
      await startedOver
      for (const page of [owner, member]) {
        await page.reload()
        await card(page, 'Seu acesso').waitFor()
        await showsPicture(page)
      }
      // The other two open by themselves too. One that doesn't is said here, not at the next look at it.
      await Promise.all([adminPage, phone].map(async (page) => { await card(page, 'Seu acesso').waitFor() }))
    })
    expect(await theme(owner)).toBe('dark')
    expect(await theme(member)).toBe('light')

    expect(await card(owner, 'Você').getByPlaceholder('Ex.: cuida do financeiro').inputValue()).toBe('Projetos')
    expect(await nameField(owner).inputValue()).toBe('Ana Lopes')

    // Both tabs follow the member's choices. The other account keeps its language and open channels.
    const second = await member.context().newPage()
    const secondWatch = watch(second)
    await second.goto(`${url()}/`)
    await second.locator(FIELD).waitFor()
    const language = (page: Page, name: string) => page.getByRole('radiogroup', { name: 'Idioma · Language' }).getByRole('radio', { name, exact: true })
    const channels = (page: Page, name: string) => page.locator('.sidebar .fold-toggle').filter({ hasText: name })
    const general = (page: Page) => page.locator('.sidebar .channel-row').getByText('geral', { exact: true })
    const english = async (): Promise<void> => {
      await card(member, 'Your access').waitFor()
      expect(await permissionsOf(member)).toContain('Create channels')
      await card(member, 'Appearance').getByRole('radio', { name: 'Light', checked: true }).waitFor()
      expect(await language(member, 'English').getAttribute('aria-checked')).toBe('true')
      await expect.poll(() => member.locator('html').getAttribute('lang')).toBe('en-US')
    }
    expect(await language(member, 'Português').getAttribute('aria-checked')).toBe('true')
    await general(member).waitFor()
    await language(member, 'English').click()
    await english()
    for (const page of [owner, member, second]) await showsPicture(page)
    for (const page of [member, second]) expect(await channels(page, 'Channels').getAttribute('aria-expanded')).toBe('true')
    await channels(member, 'Channels').click()
    for (const page of [member, second]) await expect.poll(() => channels(page, 'Channels').getAttribute('aria-expanded')).toBe('false')
    await general(member).waitFor({ state: 'hidden' })
    await expect.poll(() => prefsOf('Bruno Ficticio')).toMatchObject({
      language: 'en', folded: expect.arrayContaining(['section:channels']), theme: 'light', onboarding: { done: true }
    })
    expect(memberWatch.methods).toContain('setMyLanguage')
    expect(memberWatch.methods).toContain('setMyFold')
    await member.reload()
    await english()
    await showsPicture(member)
    expect(await channels(member, 'Channels').getAttribute('aria-expanded')).toBe('false')
    expect(await general(member).isVisible()).toBe(false)
    expect(await language(owner, 'Português').getAttribute('aria-checked')).toBe('true')
    expect(await channels(owner, 'Canais').getAttribute('aria-expanded')).toBe('true')
    await general(owner).waitFor()

    // Unfold in the other tab, then return to Portuguese before the removal notices.
    await channels(second, 'Channels').click()
    await general(member).waitFor()
    expect(secondWatch.methods).toContain('setMyFold')
    await language(member, 'Português').click()
    await card(member, 'Seu acesso').waitFor()
    for (const page of [member, second]) expect(await channels(page, 'Canais').getAttribute('aria-expanded')).toBe('true')
    expect(await prefsOf('Bruno Ficticio')).toMatchObject({ language: 'pt', folded: [], theme: 'light' })

    // Clearing the shared image restores Pomar's initial on every open page.
    await pictureRow(owner).getByRole('button', { name: 'Tirar', exact: true }).click()
    for (const page of [owner, member, second]) {
      await logo(page).locator('img').waitFor({ state: 'detached' })
      expect(await logo(page).textContent()).toBe('P')
    }
    expect(ownerWatch.methods).toContain('setWorkspacePicture')
    expect(memberWatch.methods.has('setWorkspacePicture')).toBe(false)

    // Only what the server answers, and no error, before anyone is removed.
    for (const [who, w, more] of [['owner', ownerWatch, []], ['owner tab', tabWatch, []], ['member', memberWatch, MEMBER_ONLY], ['member tab', secondWatch, []], ['admin', adminWatch, []], ['phone', phoneWatch, []]] as const) {
      expect([...w.methods].filter((m) => !SERVED.includes(m)), who).toEqual(more)
      expect(w.errors, who).toEqual([])
      expect(w.failed.filter((f) => !/^(502|503) /.test(f)), who).toEqual([])
    }

    // The member removed with two pages open: both say their access ended, at once, without a reload.
    await openPeople(owner)
    await card(owner, 'Pessoas').locator('[data-person="Bruno Ficticio"]').getByRole('button', { name: 'Remover' }).click()
    await owner.locator('.modal').getByRole('button', { name: 'Remover Bruno Ficticio' }).click()
    for (const page of [member, second]) await page.getByText(/^Este aparelho foi desconectado de /).waitFor()
    await expect.poll(() => card(owner, 'Pessoas').innerText(), NEWS).not.toContain('Bruno Ficticio')
    for (const title of ['Quem saiu', 'Atividade']) {
      await card(owner, title).getByRole('listitem').filter({ hasText: 'Bruno Ficticio' }).first().waitFor()
    }
    const gone = await member.context().request.get(`${url()}/session`)
    expect(gone.status()).toBe(401)
    // Only the owner can purge a former member. Leaving closes a second page too.
    const departed = (name: string) => card(owner, 'Quem saiu').getByRole('listitem').filter({ hasText: name })
    const purge = { name: 'Apagar dados privados' }
    expect(await card(owner, 'Seu acesso').getByRole('button', { name: 'Sair da equipe' }).count()).toBe(0)
    await departed('Bruno Ficticio').getByRole('button', purge).click()
    await owner.locator('.modal').getByRole('button', { name: 'Apagar agora' }).click()
    await departed('Bruno Ficticio').getByText('Dados privados apagados').waitFor()
    expect(ownerWatch.methods.has('purgePerson')).toBe(true)
    await card(adminPage, 'Quem saiu').waitFor()
    expect(await card(adminPage, 'Quem saiu').getByRole('button', purge).count()).toBe(0)
    const otherTab = await adminPage.context().newPage()
    await otherTab.goto(url() + '/')
    await otherTab.locator(FIELD).waitFor()
    await card(adminPage, 'Seu acesso').getByRole('button', { name: 'Sair da equipe' }).click()
    await adminPage.locator('.modal').getByRole('button', { name: 'Sair e apagar meus dados' }).click()
    for (const page of [adminPage, otherTab]) await page.getByText(/^Este aparelho foi desconectado de /).waitFor()
    await departed('Carla Ficticia').getByText('Dados privados apagados').waitFor()
    expect(adminWatch.methods.has('leave')).toBe(true)
    expect((await adminPage.context().request.get(url() + '/session')).status()).toBe(401)
    // Only the phone loses its key. The same person can still work on the wide screen.
    await phone.reload()
    const current = card(phone, 'Seus aparelhos').locator('.table__row', { hasText: '(este)' })
    await current.getByRole('button', { name: 'Desconectar' }).click()
    await phone.locator('.modal').getByRole('button', { name: 'Desconectar', exact: true }).click()
    await phone.getByText(/gere um código em outro aparelho/).waitFor()
    expect((await phone.context().request.get(url() + '/session')).status()).toBe(401)
    expect((await owner.context().request.get(url() + '/session')).status()).toBe(200)
    expect(phoneWatch.methods.has('removeDevice')).toBe(true)
    expect(phoneWatch.errors).toEqual([])
    for (const ctx of contexts) await ctx.close()
  }, 300_000)

  it('keeps a change made elsewhere while a dialog stayed open and the page never heard of it', async () => {
    const ctx = await browser.newContext({ locale: 'pt-BR', viewport: { width: 1280, height: 860 }, serviceWorkers: 'block' })
    await ctx.route('**/*', (route) => (new URL(route.request().url()).origin === url() ? route.continue() : route.abort()))
    const owner = await ctx.newPage()
    owner.setDefaultTimeout(20_000)
    const ownerWatch = watch(owner)
    const code = /\?code=([\w-]+)/.exec(cli('pair'))![1]!
    await owner.goto(`${url()}/?code=${code}`)
    await Promise.all([owner.waitForURL(`${url()}/`), owner.locator('form[action="./pair"] button').click()])
    await owner.locator(FIELD).waitFor()

    // Made in the database by another server: this page hears nothing of these.
    const elsewhere = new PostgresAdministration(admin)
    const store = new PostgresPeople(admin)
    const ownerId = (await admin.query<{ id: string }>("SELECT id FROM people WHERE role = 'owner'")).rows[0]!.id
    const joined = await store.join((await store.createInvite({ id: ownerId }, { role: 'member' })).code, 'Lia Ficticia')
    if ('error' in joined) throw new Error(joined.error)
    const lia = joined.person.id
    const sales = (await elsewhere.createRole(ownerId, { name: 'Vendas', permissions: ['invite_members'] })).role
    const bots = (await elsewhere.createRole(ownerId, { name: 'Robôs', permissions: ['manage_agents'] })).role
    await elsewhere.setPersonRoles(ownerId, lia, [sales.id])
    await elsewhere.setMemberPermissions(ownerId, ['post', 'talk_to_agents', 'dm_agents', 'create_channels'])

    await owner.getByRole('button', { name: 'Pessoas e papéis' }).click()
    const card = (title: string) => owner.locator('.card').filter({ has: owner.getByRole('heading', { name: title, exact: true }) })
    await card('Pessoas').locator('[data-person="Lia Ficticia"]').waitFor()

    // Her roles: the dialog opens with Vendas; Vendas is taken from her elsewhere; adding Robôs gives Vendas back to no one.
    await card('Pessoas').locator('[data-person="Lia Ficticia"]').getByRole('button', { name: 'Papéis' }).click()
    await elsewhere.setPersonRoles(ownerId, lia, [])
    await owner.locator('.modal').getByLabel(/Robôs/).check()
    await owner.locator('.modal').getByRole('button', { name: 'Salvar' }).click()
    await owner.locator('.modal').waitFor({ state: 'detached' })
    const liaRoles = async (): Promise<string[]> => (await admin.query<{ role_id: string }>('SELECT role_id FROM person_roles WHERE person_id = $1', [lia])).rows.map((r) => r.role_id)
    await expect.poll(liaRoles).toEqual([bots.id])

    // A role: its dialog opens; the role changes elsewhere; saving the name from the old one is refused, said so,
    // and what changed elsewhere stays.
    await card('Papéis personalizados').locator('[data-role="Robôs"]').getByRole('button', { name: 'Editar' }).click()
    await elsewhere.updateRole(ownerId, bots.id, { permissions: ['manage_agents', 'invite_members'] })
    await owner.locator('.modal').getByLabel('Nome do papel').fill('Robôs e agentes')
    await owner.locator('.modal').getByRole('button', { name: 'Salvar' }).click()
    await owner.locator('.modal .note--error').getByText(/mudou/).waitFor()
    await owner.locator('.modal').getByRole('button', { name: 'Cancelar' }).click()
    expect((await admin.query<{ name: string; permissions: string[] }>('SELECT name, permissions FROM roles WHERE id = $1', [bots.id])).rows[0]).toEqual({ name: 'Robôs', permissions: ['invite_members', 'manage_agents'] })

    // What every member holds: creating channels is taken away elsewhere; turning off DMs here leaves it off.
    await elsewhere.setMemberPermissions(ownerId, ['post', 'talk_to_agents', 'dm_agents'])
    await card('Padrão dos membros').getByLabel('Conversar com agentes em DM').uncheck()
    const members = async (): Promise<string[]> => (await admin.query<{ permissions: string[] }>('SELECT permissions FROM member_permissions')).rows[0]!.permissions
    await expect.poll(members).toEqual(['post', 'talk_to_agents'])

    expect(ownerWatch.errors).toEqual([])
    expect(ownerWatch.failed).toEqual([])
    await ctx.close()
  }, 120_000)

  it('opens again by itself, with no error, when the network loses its first state', async () => {
    const ctx = await browser.newContext({ locale: 'pt-BR', viewport: { width: 1280, height: 860 }, serviceWorkers: 'block' })
    const owner = await ctx.newPage()
    owner.setDefaultTimeout(20_000)
    const code = /\?code=(?<code>[\w-]+)/u.exec(cli('pair'))?.groups?.code ?? ''
    await owner.goto(`${url()}/?code=${code}`)
    await Promise.all([owner.waitForURL(`${url()}/`), owner.locator('form[action="./pair"] button').click()])
    await owner.locator(FIELD).waitFor()

    const ownerWatch = watch(owner)
    let asked = 0
    await ctx.route('**/rpc?*', async (route) => {
      const first = route.request().postData()?.includes('"method":"snapshot"') === true
      if (first) {
        asked += 1
      }
      await (first && asked === 1 ? route.abort('connectionreset') : route.fallback())
    })
    await owner.reload()
    await owner.locator(FIELD).waitFor()
    expect(asked).toBe(2)
    expect(ownerWatch.errors).toStrictEqual([])
    expect(ownerWatch.failed).toStrictEqual([])
    await ctx.close()
  }, 60_000)
})
