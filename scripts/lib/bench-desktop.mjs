// A disposable server and profile per revision. Keep the server side of the comparison
// fixed. Only the app, its Electron binary and its out/renderer come from the build under test.
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { extname, join } from 'node:path'
import { _electron as electron } from 'playwright'
import { runnerImport } from 'vite'

const source = join(import.meta.dirname, '../../src/server')
const load = async name => (await runnerImport(join(source, name + '.ts'))).module
const { postgresSnapshot } = await load('postgres-chat')
const { appFile } = await load('app-files')
const { openEventStream } = await load('event-stream')

// Use the same HTTP bridge as the server, without running its entry point or opening
// a database. Build its template just as test/web-shim.test.ts does.
const { INSECURE_CONTEXT_SHIM, ACCESS_SHIM, RELOAD_SHIM } = await load('web-shim')
const { BOOT_SLOW_MS } = await load('../shared/boot-screen')
const { version } = JSON.parse(readFileSync(join(source, '../../package.json'), 'utf8'))
const template = readFileSync(join(source, 'index.ts'), 'utf8').match(/const WEB = (`[\s\S]+?\n`)/)
assert(template, 'Cannot find the server bridge')
const bridge = new Function('INSECURE_CONTEXT_SHIM', 'ACCESS_SHIM', 'RELOAD_SHIM', 'version', 'BOOT_SLOW_MS', 'return ' + template[1])(
  INSECURE_CONTEXT_SHIM, ACCESS_SHIM, RELOAD_SHIM, version, BOOT_SLOW_MS,
)
const types = { '.js': 'text/javascript', '.css': 'text/css', '.woff2': 'font/woff2', '.png': 'image/png', '.svg': 'image/svg+xml' }
export const person = { kind: 'person', id: 'reader' }
export const agent = { kind: 'agent', id: 'lia' }

// `opening` and `prefs` replace parts of the fixed opening, for a story that needs other people, agents or languages.
export async function desktop(cwd, { channels, messages = [], since = {}, calls, opening = {}, prefs = {} }) {
  assert(existsSync(join(cwd, 'out/preload/connect.cjs')), 'Build a server-client desktop with npm run build in ' + cwd)
  const executablePath = createRequire(join(cwd, 'package.json'))('electron')
  const renderer = join(cwd, 'out/renderer')
  const html = readFileSync(join(renderer, 'index.html'), 'utf8').replace('<title>', '<script src="./tucano-web.js"></script><title>')
  const snapshot = postgresSnapshot({
    you: person.id,
    people: [{ id: person.id, name: 'Sam', role: 'owner', about: '' }],
    agents: [{ id: agent.id, name: 'Lia', handle: 'lia', role: '', color: 'sky', modelId: 'sonnet', effort: 'low',
      instructions: '', limit: 0, grants: {}, memory: 'auto', archived: false, computer: false }],
    conversations: channels.map(id => ({ id, kind: 'channel', name: id, members: [agent.id], threads: !!calls.threadMessages })),
    messages, since, former: [], ...opening,
  }, { name: 'Sam', installation: 'Benchmark', prefs: { language: 'en', theme: 'light', ...prefs }, methods: ['snapshot', 'markRead', ...Object.keys(calls)] })
  snapshot.settings.holidayDecor = false
  const methods = { snapshot: () => snapshot, markRead: () => {}, ...calls }
  const token = randomBytes(24).toString('base64url')
  const lines = new Map()
  let client = 0
  const errors = []
  const respond = async (req, res) => {
    if (!req.headers.cookie?.split('; ').includes('tucano=' + token)) return res.writeHead(401).end()
    const { pathname, searchParams } = new URL(req.url, origin)
    if (pathname === '/') return res.writeHead(200, { 'content-type': 'text/html', 'cache-control': 'no-cache' }).end(html)
    if (pathname === '/tucano-web.js') return res.writeHead(200, { 'content-type': 'text/javascript' }).end(bridge)
    const acceptEncoding = req.headers['accept-encoding']
    if (/^\/(assets\/)?[\w.-]+$/.test(pathname) && types[extname(pathname)]) {
      const file = appFile(join(renderer, pathname), renderer, types[extname(pathname)], { acceptEncoding, ifNoneMatch: req.headers['if-none-match'] })
      return res.writeHead(file.status, file.headers).end(file.body)
    }
    if (pathname === '/events') {
      const id = String(++client)
      const stream = openEventStream(res, { acceptEncoding, userAgent: req.headers['user-agent'] }, { 'content-type': 'text/event-stream' })
      lines.set(id, data => stream.write('data: ' + JSON.stringify(data) + '\n\n'))
      res.on('close', () => lines.delete(id))
      return stream.write('event: hello\ndata: ' + id + '\n\n')
    }
    if (pathname === '/viewing') return res.writeHead(204).end()
    const send = lines.get(searchParams.get('c'))
    if (pathname !== '/rpc' || req.method !== 'POST' || !send) return res.writeHead(404).end()
    let body = ''
    for await (const chunk of req.setEncoding('utf8')) body += chunk
    const { id, method, params } = JSON.parse(body)
    res.writeHead(204).end()
    assert(Object.hasOwn(methods, method), 'Unexpected RPC ' + method)
    const result = methods[method](params, event => send({ event }))
    send({ id, result })
  }
  const server = createServer((req, res) => {
    respond(req, res).catch(error => {
      errors.push(error.message)
      res.destroy()
    })
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const origin = 'http://127.0.0.1:' + server.address().port
  const profile = mkdtempSync(join(tmpdir(), 'desktop-bench-'))
  const env = { ...process.env, TUCANO_DATA: profile, TUCANO_LOCALE: 'en-US' }
  delete env.ELECTRON_RUN_AS_NODE
  delete env.ELECTRON_RENDERER_URL
  delete env.TUCANO_UPDATE_URL
  let paired = false
  return {
    async run(measure) {
      const start = performance.now()
      const app = await electron.launch({ args: ['.', '--use-mock-keychain'], executablePath, cwd, env })
      try {
        app.context().on('weberror', error => errors.push(error.error().message))
        // Pair once, before the timed launches. The app restores the open server on each restart.
        if (!paired) {
          const connect = await app.firstWindow()
          await connect.waitForURL('popos://desktop/connect')
          await app.evaluate(({ dialog }) => { dialog.showMessageBox = async () => ({ response: 0 }) })
          const link = 'popos://connect?url=' + encodeURIComponent(origin) + '&token=' + token
          const { result } = await connect.evaluate(link => window.tucanoConnect.pair(link), link)
          assert.equal(result, 'paired', 'Pairing failed. On Linux start a disposable Secret Service keyring.')
          paired = true
        }
        const isServer = page => page.url().startsWith(origin + '/')
        const win = app.windows().find(isServer) ?? await app.waitForEvent('window', { predicate: isServer, timeout: 15_000 })
        win.setDefaultTimeout(15_000)
        const result = await measure(win, start)
        assert.equal(realpathSync(await app.evaluate(({ app }) => app.getAppPath())), realpathSync(cwd))
        assert.deepEqual(errors, [])
        return result
      } finally {
        await app.close()
      }
    },
    close() {
      server.close()
      server.closeAllConnections()
      rmSync(profile, { recursive: true, force: true, maxRetries: 5 })
    },
  }
}
