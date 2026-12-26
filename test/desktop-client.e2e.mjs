// The desktop app as a client of a server (docs/desktop-client.md), end to end against a
// stand-in server on 127.0.0.1: no network beyond this machine, a fresh data folder, Chromium's mock
// keychain instead of the system's. Build first, then: node test/desktop-client.e2e.mjs
import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { _electron as electron } from 'playwright'

const data = mkdtempSync(join(tmpdir(), 'tucano-desktop-client-'))
const legacy = Buffer.from(`legacy local database ${randomBytes(8).toString('hex')}`)
writeFileSync(join(data, 'tucano.db'), legacy)
const legacyHash = createHash('sha256').update(legacy).digest('hex')

// The server: POST /pair spends a one-time code for a device key, as src/server/pair-http.ts does;
// its page answers only the key's cookie; POST /sign-out ends that key, as src/server/sign-out.ts does.
const codes = new Set()
const keys = new Set()
const ended = new Set()
const seen = []
let port = 0
/** @type {import('node:http').RequestListener} */
const handler = (req, res) => {
  const { method, url } = req
  let body = ''
  req.on('data', (c) => {
    body += c
  })
  req.on('end', () => {
    const cookie = /(?:^|;\s*)tucano=([^;]+)/.exec(req.headers.cookie ?? '')?.[1]
    seen.push({ method, path: url, cookie })
    if (method === 'POST' && url === '/pair') {
      const { code, name } = JSON.parse(body || '{}')
      if (!codes.delete(code)) return void res.writeHead(410).end()
      const key = randomBytes(24).toString('base64url')
      keys.add(key)
      seen.at(-1).device = name
      return void res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ key }))
    }
    if (method === 'GET' && url === '/') {
      if (!keys.has(cookie)) return void res.writeHead(401, { 'content-type': 'text/plain' }).end('signed out')
      return void res.writeHead(200, { 'content-type': 'text/html' }).end('<!doctype html><title>Stand-in</title><h1 id="ok">signed in</h1>')
    }
    const signsOut = method === 'POST' && url === '/sign-out' && keys.has(cookie)
    if (signsOut) {
      ended.add(cookie)
    }
    res.writeHead(signsOut ? 204 : 404, signsOut ? { 'x-key-ended': 'yes' } : {}).end()
  })
}
let server
const sockets = new Set()
const listen = () =>
  new Promise((done) => {
    server = createServer(handler)
    server.on('connection', (s) => (sockets.add(s), s.on('close', () => sockets.delete(s))))
    server.listen(port, '127.0.0.1', () => ((port = server.address().port), done()))
  })
const stop = () => new Promise((done) => (sockets.forEach((s) => s.destroy()), server.close(() => done())))
await listen()
const origin = `http://127.0.0.1:${port}`
const newCode = () => {
  const code = randomBytes(18).toString('base64url')
  codes.add(code)
  return code
}

const logs = []
const env = { ...process.env, TUCANO_DATA: data, TUCANO_LOCALE: 'en-US' }
delete env.ELECTRON_RUN_AS_NODE
delete env.ELECTRON_RENDERER_URL
async function launch() {
  const app = await electron.launch({ args: ['.', '--use-mock-keychain', '--background'], env })
  app.process().stdout.on('data', (d) => logs.push(String(d)))
  app.process().stderr.on('data', (d) => logs.push(String(d)))
  // The app's own dialogs (pairing, forgetting) answered yes here, and kept to check what they said.
  await app.evaluate(({ dialog }) => {
    globalThis.__asked = []
    dialog.showMessageBox = async (...a) => {
      const o = a.length > 1 ? a[1] : a[0]
      globalThis.__asked.push({ message: o.message, detail: o.detail })
      return { response: 0 }
    }
  })
  const page = await app.firstWindow()
  page.setDefaultTimeout(15_000)
  await page.waitForSelector('#go')
  return { app, page }
}
const until = async (what, check, ms = 15_000) => {
  const end = Date.now() + ms
  for (;;) {
    const v = await check()
    if (v) return v
    if (Date.now() > end) throw new Error(`timed out: ${what}`)
    await new Promise((r) => setTimeout(r, 100))
  }
}
const serverView = (app) => app.evaluate(({ webContents }, o) => webContents.getAllWebContents().find((w) => w.getURL().startsWith(o))?.id ?? null, origin)
const inView = (app, id, js) => app.evaluate(({ webContents }, [id, js]) => webContents.fromId(id).executeJavaScript(js), [id, js])
// The way in with a link sits folded under the email's.
/** @type {(page: import('playwright').Page, link: string) => Promise<void>} */
const pasteLink = async (page, link) => {
  await page.evaluate("document.querySelector('#with-link').open = true")
  await page.fill('#link', link)
}
const signedIn = () => seen.filter((r) => r.method === 'GET' && r.path === '/' && keys.has(r.cookie)).length
const checks = []
const ok = (name) => (checks.push(name), console.log(`ok ${checks.length} ${name}`))

let app
try {
  let page
  ;({ app, page } = await launch())
  assert.equal(page.url(), 'popos://desktop/connect')
  assert.equal(await page.textContent('h1'), 'Sign in to PopOS')
  assert.match(await page.textContent('body'), /stays in its folder, untouched/)
  assert.deepEqual(await page.evaluate(() => [typeof window.tucano, Object.keys(window.tucanoConnect).sort()]), ['undefined', ['back', 'door', 'forget', 'list', 'onChanged', 'open', 'pair']])
  ok('starts on the connection page, with only its own bridge')

  // The app's name is its keychain entry and its data folder: never Tucano's, which may be on the same computer.
  const own = await app.evaluate(({ app: self }) => self.getName())
  assert.deepEqual([own, await page.title()], ['PopOS', 'PopOS'])
  ok('goes by its own name')

  const metrics = await app.evaluate(({ app }) => app.getAppMetrics().map((m) => ({ type: m.type, name: m.serviceName ?? m.name ?? '' })))
  assert.ok(!metrics.some((m) => /tucano-core/.test(m.name)), JSON.stringify(metrics))
  ok('runs no local core')

  const code = newCode()
  const link = `popos://connect?url=${encodeURIComponent(origin)}&code=${code}`
  await pasteLink(page, link)
  await page.click('#connect')
  const view = await until('the server page', () => serverView(app))
  await until('signed in with the device key', () => signedIn() >= 1)
  const asked = await app.evaluate(() => globalThis.__asked)
  assert.equal(asked.length, 1)
  assert.match(asked[0].message, new RegExp(`127\\.0\\.0\\.1:${port}`))
  const pairPost = seen.find((r) => r.method === 'POST' && r.path === '/pair')
  assert.ok(pairPost.device, 'the server is told the device name')
  ok('pairs with a one-time code after a dialog that names the server, and signs in with the device key')

  await until('the bar', () => page.evaluate(() => document.body.classList.contains('on-server')))
  assert.equal(await page.textContent('#bar-name'), `127.0.0.1:${port}`)
  /** @type {import('playwright').ElectronApplication} */
  const shown = app
  const layout = async () => await shown.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().flatMap((w) => [w.contentView.children[0]?.getBounds().y, w.getWindowButtonPosition?.()?.y]))
  // On a Mac the page fills the window once it draws the way back itself, with the window's buttons in its header.
  // One that doesn't say how it shows is from an older server, without that way, and keeps the bar.
  const mac = process.platform === 'darwin'
  /** @type {(face: string) => Promise<unknown>} */
  const drawsWayBack = async (face) => {
    await inView(app, view, `{ const { face, own } = window.tucanoDesktop; ${face}; own(true) }`)
    await new Promise((r) => setTimeout(r, 200))
    return await layout()
  }
  assert.deepEqual(await drawsWayBack(''), mac ? [40, 12] : [40, undefined])
  assert.deepEqual(await drawsWayBack("face({ name: 'Stand-in' })"), mac ? [0, 23] : [40, undefined])
  await inView(app, view, 'window.tucanoDesktop.own(false)')
  await until('the bar again', async () => String(await layout()).startsWith('40'))
  ok("has the app's bar with the server's address, and on a Mac gives its place to a page that draws the way back")

  const exposed = JSON.parse(await inView(app, view, 'JSON.stringify({ app: typeof window.tucano, connect: typeof window.tucanoConnect, desktop: Object.keys(window.tucanoDesktop).sort() })'))
  assert.equal(exposed.app, 'undefined')
  assert.equal(exposed.connect, 'undefined')
  assert.deepEqual(exposed.desktop, ['camera', 'checkUpdates', 'face', 'go', 'installUpdate', 'notify', 'onOpen', 'onPlaces', 'onUpdate', 'onWindowClosed', 'openLending', 'os', 'own', 'places', 'screen', 'updateState', 'windowClosed'])
  const picture = 'data:image/png;base64,iVBORw0KGgo='
  /** @type {import('../src/shared/servers').DesktopPlaces[]} */
  const [places, remote] = JSON.parse(await inView(app, view, `(async () => {
    const { face, places } = window.tucanoDesktop
    face({ name: 'Popcode', picture: '${picture}' })
    const inline = await places()
    face({ name: 'Popcode', picture: 'https://127.0.0.1/pixel.png' })
    return JSON.stringify([inline, await places()])
  })()`))
  assert.deepEqual(places.workspaces, [])
  ok("gives the server's page only its notification bridge, with no workspace of this computer")
  assert.deepEqual(places.servers[0].face, { name: 'Popcode', picture })
  assert.deepEqual(remote.servers[0].face, { name: 'Popcode' })
  ok("shows a server by the name and inline picture its page gives, never by a picture's address")

  const saved = JSON.parse(readFileSync(join(data, 'servers.json'), 'utf8'))
  assert.equal(saved.length, 1)
  assert.equal(saved[0].origin, origin)
  for (const key of keys) assert.ok(!JSON.stringify(saved).includes(key), 'the key is sealed in servers.json')
  ok('keeps the key sealed')

  await stop()
  await app.evaluate(({ webContents }, id) => webContents.fromId(id).reload(), view)
  await until('the reconnecting page', () => app.evaluate(({ webContents }, id) => webContents.fromId(id).getURL().startsWith('data:'), view))
  const before = signedIn()
  await listen()
  await until('back on the server', async () => signedIn() > before && (await app.evaluate(({ webContents }, [id, o]) => webContents.fromId(id).getURL().startsWith(o), [view, origin])))
  ok('reconnects by itself when the server comes back')

  await page.click('#back')
  await until('the connection page', async () => !(await page.evaluate(() => document.body.classList.contains('on-server'))))
  assert.equal(await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].contentView.children.length), 0)
  ok('goes back to the connection page')

  await pasteLink(page, link)
  await page.click('#connect')
  await until('the spent code refused', async () => /already used/.test(await page.textContent('#status')))
  ok('refuses a code already spent')

  // A link from before the app had its own scheme, pasted by hand.
  const older = `tucano://connect?url=${encodeURIComponent(origin)}&code=${newCode()}`
  const paired = keys.size
  await pasteLink(page, older)
  await page.press('#link', 'Enter')
  await until('paired with the older link', () => keys.size > paired)
  await page.locator('body.on-server').waitFor()
  await page.click('#back')
  ok('still takes a pasted tucano:// link, for the same server')

  await app.close()
  const again = signedIn()
  ;({ app, page } = await launch())
  await page.waitForSelector('#servers li')
  await page.click('#servers li button:first-of-type')
  await until('on screen after a restart', () => page.evaluate(() => document.body.classList.contains('on-server')))
  const reopened = await until('the server page', () => serverView(app))
  await until('signed in after a restart', async () => signedIn() > again && (await inView(app, reopened, "document.getElementById('ok')?.textContent")) === 'signed in')
  ok('opens the saved server again after a restart')

  // Focus itself can't be read here: the app runs behind the others, and Playwright says every page has it.
  /** @type {import('playwright').ElectronApplication} */
  const restarted = app
  await restarted.evaluate(({ BrowserWindow }) => {
    const [win] = BrowserWindow.getAllWindows()
    win.webContents.focus = () => {
      win.setTitle('focused')
    }
  })
  await inView(app, reopened, "window.tucanoDesktop.go({ kind: 'connect' })")
  await page.waitForSelector('body:not(.on-server)')
  await until('the keyboard there', async () => await restarted.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].getTitle() === 'focused'))
  ok("goes to the connection page from the server's own page, with the keyboard")

  const id = JSON.parse(readFileSync(join(data, 'servers.json'), 'utf8'))[0].id
  await page.click('#servers li button:last-of-type')
  await until('forgotten', async () => (await page.locator('#servers li').count()) === 0)
  assert.deepEqual(JSON.parse(readFileSync(join(data, 'servers.json'), 'utf8')), [])
  const cookies = await app.evaluate(({ session }, id) => session.fromPartition(`persist:server-${id}`).cookies.get({}), id)
  assert.deepEqual(cookies, [])
  await until('signed out there', () => ended.size === 1)
  assert.match((await app.evaluate(() => globalThis.__asked)).at(-1).message, /Forget the PopOS at/)
  ok('forgets the server: its access, its cookie and its storage, after asking, and its key there')

  await app.close()
  app = undefined
  const text = logs.join('')
  for (const secret of [...keys, code]) assert.ok(!text.includes(secret), 'a secret reached the logs')
  ok('logs no key and no code')

  assert.equal(createHash('sha256').update(readFileSync(join(data, 'tucano.db'))).digest('hex'), legacyHash)
  const made = readdirSync(data)
  for (const file of ['tucano.db-wal', 'tucano.db-shm', 'tucano.db-journal', 'workspaces.json', 'workspaces', 'install.json']) assert.ok(!made.includes(file), `made ${file}`)
  assert.ok(!existsSync(join(data, 'workspaces')))
  ok('leaves the old local data as it was and makes no database or workspace')
  console.log(`\n${checks.length} checks passed`)
} finally {
  await app?.close().catch(() => {})
  await stop().catch(() => {})
  rmSync(data, { recursive: true, force: true })
}
