// Pictures and files in the chat on the built server (out/), on PostgreSQL, in Chromium: the owner attaches a picture
// and a text file with the clip, the member pastes a picture and drops a PDF and sends them without text, and each
// sees the other's live; the picture opens in the lightbox, the text in the side panel, and the file downloads under
// its own name. /artifact answers only a signed-in person who reads the message now, with its own name, never cached,
// under a sandbox, and nothing from another site; after a restart everything is there again.
// Needs `npm run build`, Chromium (Playwright) and Docker: runs only with POSTGRES_PROOF=1.
import { type ChildProcess, execFileSync, spawn } from 'node:child_process'
import { randomBytes, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { crc32, deflateSync } from 'node:zlib'
import pg from 'pg'
import { chromium, type Browser, type Page } from 'playwright'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { hashSecret } from '../src/core/people-rules'
import { PostgresPeople } from '../src/core/postgres/people'
import { skipFirstSetup } from './helpers/first-setup'
import { openPage } from './helpers/postgres-page'
import { cleanProof, connection, discardRevocations, ensureRoot, ensureServer, freePort, proofInstallation, type ProofInstallation } from './helpers/postgres-proof'

const PROOF = process.env['POSTGRES_PROOF'] === '1'
const REPO = join(import.meta.dirname, '..')
const BUILT = join(REPO, 'out', 'main', 'server.js')
const ready = PROOF && (process.env['GITHUB_ACTIONS'] === 'true' || (existsSync(BUILT) && existsSync(chromium.executablePath())))
const FIELD = '.composer__field textarea'
const SIDE = 48
const PNG = png(SIDE)
const PDF = Buffer.from('%PDF-1.4\n1 0 obj <<>> endobj\ntrailer <<>>\n%%EOF\n')
const NOTES = 'linha 1 das notas\nlinha 2\n'

// A real picture, `side` pixels square, in one color.
function png(side: number): Buffer {
  const chunk = (type: string, body: Buffer): Buffer => {
    const head = Buffer.alloc(8)
    head.writeUInt32BE(body.length)
    head.write(type, 4, 'latin1')
    const crc = Buffer.alloc(4)
    crc.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), body])))
    return Buffer.concat([head, body, crc])
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(side, 0)
  ihdr.writeUInt32BE(side, 4)
  ihdr.set([8, 2, 0, 0, 0], 8)
  const row = Buffer.concat([Buffer.from([0]), Buffer.alloc(side * 3, 0x2a)])
  const pixels = deflateSync(Buffer.concat(Array.from({ length: side }, () => row)))
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', pixels), chunk('IEND', Buffer.alloc(0))])
}

interface Watch {
  failed: string[]
  errors: string[]
}

// A server that is stopping refuses what its pages still ask (postgres-chat.ts), and they ask again of the next one.
let restarting = false

function watch(page: Page): Watch {
  const w: Watch = { failed: [], errors: [] }
  page.on('response', (r) => {
    const path = new URL(r.url()).pathname
    const refused = restarting && r.status() === 503 && path === '/rpc'
    if (r.status() >= 400 && path !== '/favicon.ico' && !refused) w.failed.push(`${r.status()} ${path}`)
  })
  page.on('pageerror', (e) => w.errors.push(e.message))
  return w
}

describe.skipIf(!ready)('pictures and files in the chat on PostgreSQL, in the browser', () => {
  let root = ''
  let db: ProofInstallation
  let admin: pg.Pool
  let browser: Browser
  let server: ChildProcess | undefined
  let data = ''
  let revocations = ''
  let files = ''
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
      TUCANO_INSTALLATION_ID: db.identity.id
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
  const stop = async (): Promise<number | null> => {
    if (!server || server.signalCode !== null) return null
    if (server.exitCode !== null) return server.exitCode
    const exited = new Promise<number | null>((resolve) => server!.once('exit', resolve))
    server.kill('SIGTERM')
    return exited
  }
  const keyFor = async (person: string): Promise<string> => {
    const key = `p_${randomBytes(32).toString('base64url')}`
    await admin.query('INSERT INTO person_keys (hash, person_id, label, created_at) VALUES ($1, $2, $3, $4)', [hashSecret(key), person, 'test', Date.now()])
    return key
  }
  const get = (path: string, key?: string, headers: Record<string, string> = {}): Promise<Response> => fetch(`${url()}${path}`, { headers: { ...(key ? { cookie: `tucano=${key}` } : {}), ...headers } })

  beforeAll(async () => {
    root = join(mkdtempSync(join(tmpdir(), 'pg-attach-ui-')), 'proof')
    mkdirSync(root)
    const { path, id } = ensureRoot(root)
    db = proofInstallation(path, id, 'empty', { id: randomUUID(), port: await freePort() }, { adminPassword: randomBytes(24).toString('hex'), appPassword: '', serverKey: randomBytes(32).toString('base64') })
    await ensureServer(db)
    admin = new pg.Pool(connection(db, 'admin'))
    admin.on('error', () => undefined)
    data = mkdtempSync(join(tmpdir(), 'pg-attach-ui-data-'))
    revocations = mkdtempSync(join(tmpdir(), 'pg-attach-ui-registry-'))
    files = mkdtempSync(join(tmpdir(), 'pg-attach-ui-files-'))
    writeFileSync(join(data, 'server.key'), db.secrets.serverKey, { mode: 0o600 })
    writeFileSync(join(files, 'quadro.png'), PNG)
    writeFileSync(join(files, 'notas.txt'), NOTES)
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

  it('sends, shows, opens and downloads pictures and files, only to whoever reads them, and keeps them across a restart', async () => {
    cli('owner', 'Ana Ficticia')
    await start()
    const context = async (): Promise<Page> => {
      const ctx = await browser.newContext({ locale: 'pt-BR', viewport: { width: 1280, height: 800 }, serviceWorkers: 'block', acceptDownloads: true })
      await ctx.route('**/*', (route) => (new URL(route.request().url()).origin === url() ? route.continue() : route.abort()))
      const page = await ctx.newPage()
      page.setDefaultTimeout(20_000)
      return page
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
    const invite = await people.createInvite(ownerPerson, { role: 'member' })
    const member = await context()
    const memberWatch = watch(member)
    await member.goto(`${url()}/?invite=${invite.code}`)
    await member.locator('#name').fill('Bruno Ficticio')
    await Promise.all([member.waitForURL(`${url()}/`), member.locator('form[action="./join"] button').click()])
    await member.locator(FIELD).waitFor()

    // The clip: a picture and a text file, with a few words.
    await owner.locator('.composer input[type="file"]').setInputFiles([join(files, 'quadro.png'), join(files, 'notas.txt')])
    await owner.locator('.composer__image img').waitFor()
    await owner.locator('.composer__file-name', { hasText: 'notas.txt' }).waitFor()
    await owner.locator(FIELD).fill('Segue o quadro e as notas.')
    await owner.locator(FIELD).press('Enter')
    await member.getByText('Segue o quadro e as notas.', { exact: true }).waitFor()
    const picture = member.locator('.artifact-image img').first()
    await picture.waitFor()
    await expect.poll(() => picture.evaluate((img: HTMLImageElement) => img.complete && img.naturalWidth)).toBe(SIDE)
    await member.locator('.artifact-card', { hasText: 'notas.txt' }).waitFor()

    // A private copy is created only after the recipient chooses a folder and confirms.
    const imageCard = member.locator('.artifact-image').first()
    const copy = async () => {
      await imageCard.getByRole('button', { name: 'Guardar em Documentos' }).click({ timeout: 7000 })
      await member.locator('.dc-picker .dc-pick').first().click({ timeout: 5000 })
      await member.locator('.dc-picker .btn--primary').click()
      const dialog = member.locator('.modal__card:not(.dc-picker)', { hasText: 'quadro.png' })
      await dialog.waitFor({ timeout: 5000 })
      expect(await dialog.innerText()).toContain('perder o acesso')
      return dialog
    }
    await (await copy()).getByRole('button', { name: 'Cancelar' }).click()
    expect((await admin.query('SELECT * FROM document_attachments')).rowCount).toBe(0)
    await (await copy()).locator('.btn--primary').click()
    const kept = imageCard.getByRole('button', { name: 'Abrir em Documentos' })
    await kept.waitFor({ timeout: 5000 })
    expect((await admin.query('SELECT name, data FROM documents WHERE name = $1', ['quadro.png'])).rows).toEqual([{ name: 'quadro.png', data: PNG }])
    expect(await owner.locator('.artifact-image .dc-saved').count()).toBe(0)

    // Pasted: a picture with no text. Dropped: a PDF with no text. Each goes alone.
    await member.locator(FIELD).evaluate((field, bytes) => {
      const dt = new DataTransfer()
      dt.items.add(new File([new Uint8Array(bytes)], 'colado.png', { type: 'image/png' }))
      field.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }))
    }, [...PNG])
    await member.locator('.composer__image img').waitFor()
    await member.locator(FIELD).press('Enter')
    await expect.poll(() => owner.locator('.artifact-image img').count()).toBe(2)
    await member.locator(FIELD).evaluate((field, bytes) => {
      const dt = new DataTransfer()
      dt.items.add(new File([new Uint8Array(bytes)], 'contrato.pdf', { type: 'application/pdf' }))
      field.dispatchEvent(new DragEvent('drop', { dataTransfer: dt, bubbles: true, cancelable: true }))
    }, [...PDF])
    await member.locator('.composer__file-name', { hasText: 'contrato.pdf' }).waitFor()
    await member.locator(FIELD).press('Enter')
    await owner.locator('.artifact-card', { hasText: 'contrato.pdf' }).waitFor()
    const rows = (await admin.query<{ text: string; names: string[] }>(`SELECT m.text, array_agg(a.name ORDER BY a.ordinal) AS names FROM messages m JOIN message_attachments a ON a.message_id = m.id GROUP BY m.id, m.text, m.seq ORDER BY m.seq`)).rows
    expect(rows).toEqual([
      { text: 'Segue o quadro e as notas.', names: ['quadro.png', 'notas.txt'] },
      { text: '', names: ['colado.png'] },
      { text: '', names: ['contrato.pdf'] }
    ])

    // The picture opens in the lightbox; the text in the side panel; the file downloads under its own name.
    await picture.click()
    await member.locator('.lightbox').waitFor()
    await member.keyboard.press('Escape')
    await member.locator('.artifact-card', { hasText: 'notas.txt' }).getByRole('button', { name: 'Abrir' }).click()
    await expect.poll(() => member.locator('.side-panel__text').innerText()).toContain('linha 1 das notas')
    const [download] = await Promise.all([member.waitForEvent('download'), member.locator('.artifact-card', { hasText: 'notas.txt' }).getByRole('button', { name: 'Baixar' }).click()])
    expect(download.suggestedFilename()).toBe('notas.txt')
    expect(readFileSync((await download.path())!, 'utf8')).toBe(NOTES)

    // /artifact, asked directly.
    const { rows: found } = await admin.query<{ id: string; name: string; conversation_id: string }>(`SELECT a.id, a.name, m.conversation_id FROM message_attachments a JOIN messages m ON m.id = a.message_id WHERE a.name = 'quadro.png'`)
    const shown = found[0]!
    const path = `/artifact/${shown.id}/${encodeURIComponent(shown.name)}`
    const memberId = (await people.people()).find((p) => p.name === 'Bruno Ficticio')!.id
    const memberKey = await keyFor(memberId)
    const inline = await get(path, memberKey)
    expect(inline.status).toBe(200)
    expect(Buffer.from(await inline.arrayBuffer()).equals(PNG)).toBe(true)
    expect(Object.fromEntries(['content-type', 'x-content-type-options', 'cache-control', 'content-disposition', 'content-security-policy'].map((h) => [h, inline.headers.get(h)]))).toEqual({
      'content-type': 'image/png',
      'x-content-type-options': 'nosniff',
      'cache-control': 'private, no-store',
      'content-disposition': `inline; filename="quadro.png"; filename*=UTF-8''quadro.png`,
      'content-security-policy': "sandbox; default-src 'none'; img-src 'self'; style-src 'unsafe-inline'; frame-ancestors 'self'"
    })
    const downloadUrl = `${path}?download=1`
    const saved = await get(downloadUrl, memberKey)
    expect((await get(downloadUrl)).status).toBe(401)
    expect((await get(downloadUrl, memberKey, { 'sec-fetch-site': 'cross-site' })).status).toBe(404)
    expect((await get(`/artifact/${shown.id}/outro.png?download=1`, memberKey)).status).toBe(404)
    expect([saved.status, saved.headers.get('content-type'), saved.headers.get('content-disposition')]).toEqual([200, 'application/octet-stream', `attachment; filename="quadro.png"; filename*=UTF-8''quadro.png`])
    expect((await get(path)).status).toBe(401)
    expect((await get(`/artifact/${shown.id}/outro.png`, memberKey)).status).toBe(404)
    expect((await get(`/artifact/${randomUUID()}/quadro.png`, memberKey)).status).toBe(404)
    expect((await get(path, memberKey, { 'sec-fetch-site': 'cross-site' })).status).toBe(404)

    // Someone who doesn't read the conversation gets the same 404; taken out of it, so does the member, at once.
    const third = await people.createInvite(ownerPerson, { role: 'member' })
    const joined = await people.join(third.code, 'Carla Ficticia')
    if ('error' in joined) throw new Error(joined.error)
    const outsiderKey = await keyFor(joined.person.id)
    expect((await get(path, outsiderKey)).status).toBe(200) // the general channel is everyone's
    const ownerKey = await keyFor(ownerPerson.id)
    const line = await openPage(url(), { cookie: `tucano=${ownerKey}` })
    const room = await line.call<string>('createChannel', { name: 'sala' })
    await line.call('sendMessage', { conversationId: room, text: '', images: [{ name: 'quadro.png', mime: 'image/png', data: PNG.toString('base64') }] })
    const { rows: [drawing] } = await admin.query<{ id: string }>('SELECT a.id FROM message_attachments a JOIN messages m ON m.id = a.message_id WHERE m.conversation_id = $1', [room])
    const roomPath = `/artifact/${drawing?.id}/quadro.png`
    const statuses = async (key: string): Promise<number[]> => [(await get(roomPath, key)).status, (await get(`${roomPath}?download=1`, key)).status]
    await expect(statuses(outsiderKey)).resolves.toStrictEqual([200, 200])
    // Open to everyone until here.
    await line.call('setChannelPeople', { id: room, people: [memberId] })
    await expect(statuses(outsiderKey)).resolves.toStrictEqual([404, 404])
    await expect(statuses(memberKey)).resolves.toStrictEqual([200, 200])
    await line.call('setChannelPeople', { id: room, people: [joined.person.id] })
    await expect(statuses(memberKey)).resolves.toStrictEqual([404, 404])
    await expect(statuses(outsiderKey)).resolves.toStrictEqual([200, 200])
    await expect(statuses(ownerKey)).resolves.toStrictEqual([200, 200])
    line.close()

    // Keep both tabs open. They must reconnect to the replacement without
    // manual navigation, then show the same pictures and files.
    const restart = async () => {
      restarting = true
      expect(await stop()).toBe(0)
      await start()
      restarting = false
    }
    await Promise.all([
      owner.waitForEvent('load', { timeout: 30_000 }),
      member.waitForEvent('load', { timeout: 30_000 }),
      restart()
    ])
    for (const page of [owner, member]) {
      await page.locator(FIELD).waitFor()
      await page.getByText('Segue o quadro e as notas.', { exact: true }).waitFor()
      await expect.poll(() => page.locator('.artifact-image img').evaluateAll((imgs: HTMLImageElement[], side) => imgs.filter((i) => i.complete && i.naturalWidth === side).length, SIDE)).toBe(2)
      await page.locator('.artifact-card', { hasText: 'contrato.pdf' }).waitFor()
    }
    expect((await get(path, memberKey)).status).toBe(200)

    await kept.waitFor({ timeout: 5000 })
    expect(await owner.locator('.artifact-image .dc-saved').count()).toBe(0)

    // Six attachments share a single allowance, whether picked together or in batches.
    const picker = owner.locator('.composer input[type="file"]')
    const chips = owner.locator('.composer__file, .composer__image')
    for (const pictures of [3, 0, 6]) {
      const label = `Lote com ${pictures} imagens`
      const batch = Array.from({ length: 6 }, (_, i) => i < pictures
        ? { name: `foto-${i}.png`, mimeType: 'image/png', buffer: PNG }
        : { name: `nota-${i}.txt`, mimeType: 'text/plain', buffer: Buffer.from(NOTES) })
      if (pictures === 3) {
        await picker.setInputFiles(batch.slice(0, 5))
        await expect.poll(() => chips.count()).toBe(5)
        await picker.setInputFiles(batch.slice(5))
      } else await picker.setInputFiles(batch)
      await expect.poll(() => chips.count()).toBe(6)
      if (pictures === 3) {
        await owner.locator('.artifact-image__show').first().click({ button: 'right' })
        await owner.getByRole('menuitem', { name: 'Enviar para o campo de mensagem' }).click()
      } else await picker.setInputFiles({ name: 'extra.txt', mimeType: 'text/plain', buffer: Buffer.from(NOTES) })
      await expect.poll(() => owner.locator('.composer__hint').textContent()).toContain('Até 6 arquivos por mensagem.')
      expect(await chips.count()).toBe(6)
      await owner.locator(FIELD).fill(label)
      await owner.locator(FIELD).press('Enter')
      await member.getByText(label, { exact: true }).waitFor()
      await expect.poll(() => chips.count()).toBe(0)
      const stored = await admin.query('SELECT a.name FROM message_attachments a JOIN messages m ON m.id = a.message_id WHERE m.text = $1 ORDER BY a.ordinal', [label])
      expect(stored.rows.map((r) => r.name)).toEqual(batch.map((f) => f.name))
    }

    for (const [who, w] of [['owner', ownerWatch], ['member', memberWatch]] as const) {
      expect(w.failed, who).toEqual([])
      expect(w.errors, who).toEqual([])
    }
  }, 300_000)
})
