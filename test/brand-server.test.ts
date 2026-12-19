// The built server (out/main/server.js, after `npm run build`) on one data folder, started three
// times: with one company's brand, with another's, and as a build whose product manifest says
// another name and nothing else changed. The same signed-in browser opens it each time, each page
// shows only its own brand, and the install's identity (token, key, cookie) stays. A brand with a
// problem stops the server before it listens. Every name, brand and secret here is made up; the
// server, its data and its home are temporary folders of this test.
import { type ChildProcess, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { deflateSync } from 'node:zlib'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { events } from '../src/core/node-link'

const REPO = join(import.meta.dirname, '..')
const BUILT = join(REPO, 'out', 'main', 'server.js')

function png(side: number, shade: number): Buffer {
  const table = Array.from({ length: 256 }, (_, n) => {
    let c = n
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    return c >>> 0
  })
  const crc = (b: Buffer): number => {
    let c = 0xffffffff
    for (const x of b) c = table[(c ^ x) & 0xff]! ^ (c >>> 8)
    return (c ^ 0xffffffff) >>> 0
  }
  const chunk = (type: string, data: Buffer): Buffer => {
    const len = Buffer.alloc(4)
    len.writeUInt32BE(data.length)
    const body = Buffer.concat([Buffer.from(type, 'latin1'), data])
    const sum = Buffer.alloc(4)
    sum.writeUInt32BE(crc(body))
    return Buffer.concat([len, body, sum])
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(side, 0)
  ihdr.writeUInt32BE(side, 4)
  ihdr[8] = 8
  ihdr[9] = 2
  const row = Buffer.concat([Buffer.from([0]), Buffer.alloc(side * 3, shade)])
  return Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(Buffer.concat(Array.from({ length: side }, () => row)))), chunk('IEND', Buffer.alloc(0))])
}

const freePort = (): Promise<number> =>
  new Promise((resolve, reject) => {
    const s = createServer()
    s.once('error', reject)
    s.listen(0, '127.0.0.1', () => {
      const port = (s.address() as { port: number }).port
      s.close(() => resolve(port))
    })
  })

interface Running {
  base: string
  output: () => string
  exited: Promise<number | null>
  stop: () => Promise<void>
}

describe.skipIf(!existsSync(BUILT))('the built server under two brands and a renamed product', () => {
  const root = mkdtempSync(join(tmpdir(), 'brand-server-'))
  const data = join(root, 'data')
  const home = join(root, 'home')
  const running: Running[] = []
  let cookie = ''
  let identity = ''

  // A copy of the build whose product manifest is `product` (config/product.json beside it), the rest
  // of the build as it is.
  const build = (name: string, product: Record<string, unknown>): string => {
    const dir = join(root, name)
    mkdirSync(join(dir, 'config'), { recursive: true })
    cpSync(join(REPO, 'out'), join(dir, 'out'), { recursive: true })
    cpSync(join(REPO, 'package.json'), join(dir, 'package.json'))
    symlinkSync(join(REPO, 'node_modules'), join(dir, 'node_modules'), 'dir')
    writeFileSync(join(dir, 'config', 'product.json'), JSON.stringify(product))
    return dir
  }
  const product = JSON.parse(readFileSync(join(REPO, 'config', 'product.json'), 'utf8')) as Record<string, unknown>
  let shipped = ''
  let renamed = ''

  const brand = (name: string, brandJson: unknown, files: Record<string, Buffer | string> = {}): string => {
    const dir = join(root, name)
    mkdirSync(join(dir, 'art'), { recursive: true })
    mkdirSync(join(dir, 'legal'), { recursive: true })
    writeFileSync(join(dir, 'brand.json'), JSON.stringify(brandJson))
    for (const [file, body] of Object.entries(files)) writeFileSync(join(dir, file), body)
    return dir
  }

  async function start(buildDir: string, brandDir?: string): Promise<Running> {
    const port = await freePort()
    const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('TUCANO_') && k !== 'BRAND_DIR'))
    const child: ChildProcess = spawn(process.execPath, [join(buildDir, 'out', 'main', 'server.js')], {
      cwd: buildDir,
      env: { ...env, HOME: home, TUCANO_DATA: data, TUCANO_HOST: '127.0.0.1', TUCANO_PORT: String(port), ...(brandDir ? { BRAND_DIR: brandDir } : {}) },
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe']
    })
    let out = ''
    child.stdout!.on('data', (d: Buffer) => (out += d.toString()))
    child.stderr!.on('data', (d: Buffer) => (out += d.toString()))
    const exited = new Promise<number | null>((resolve) => child.once('exit', (code) => resolve(code)))
    const stop = async (): Promise<void> => {
      if (child.exitCode !== null || child.signalCode !== null) return
      process.kill(-child.pid!, 'SIGTERM')
      await exited
    }
    const server = { base: `http://127.0.0.1:${port}`, output: () => out, exited, stop }
    running.push(server)
    return server
  }

  async function listening(server: Running): Promise<void> {
    const until = Date.now() + 60_000
    let code: number | null | undefined
    void server.exited.then((c) => (code = c))
    while (!/Tucano server: http/.test(server.output())) {
      if (code !== undefined) throw new Error(`The server stopped (${code}):\n${server.output()}`)
      if (Date.now() > until) throw new Error(`The server never listened:\n${server.output()}`)
      await new Promise((r) => setTimeout(r, 100))
    }
    // The core comes up after the port opens: the page answers once it has the workspace.
    for (;;) {
      const r = await fetch(`${server.base}/brand.json`).catch(() => undefined)
      if (r?.ok) return
      if (Date.now() > until) throw new Error(`The server never answered:\n${server.output()}`)
      await new Promise((r) => setTimeout(r, 100))
    }
  }

  const page = async (server: Running, path: string, withCookie = true): Promise<{ status: number; text: string; headers: Headers }> => {
    const r = await fetch(`${server.base}${path}`, { redirect: 'manual', headers: withCookie && cookie ? { cookie } : {} })
    return { status: r.status, text: await r.text(), headers: r.headers }
  }

  const fingerprint = (): string => ['server-token', 'server.key'].map((f) => createHash('sha256').update(readFileSync(join(data, f))).digest('hex')).join(':')

  beforeAll(() => {
    mkdirSync(home)
    shipped = build('shipped', product)
    renamed = build('renamed', { ...product, displayName: 'Orbit Desk', shortName: 'Orbit' })
  }, 60_000)

  afterAll(async () => {
    for (const s of running) await s.stop()
    rmSync(root, { recursive: true, force: true })
  }, 60_000)

  it("serves one company's brand on every page, before and after signing in", async () => {
    const acme = brand('acme', {
      name: 'Acme Works',
      shortName: 'Acme',
      theme: { light: { accent: '#1f5fbf', accentText: '#ffffff', button: '#0b1f3a', buttonText: '#ffffff' }, dark: { accent: '#7fb2ff', accentText: '#0b1320' } },
      icon: 'art/icon.png',
      support: { url: 'https://help.acme.example/' },
      legal: { terms: 'legal/terms.md' }
    }, { 'art/icon.png': png(192, 0x22), 'legal/terms.md': 'Acme terms, a placeholder.' })
    const server = await start(shipped, acme)
    await listening(server)

    // Signing in with the owner's link, as `server.js link` prints it.
    const token = readFileSync(join(data, 'server-token'), 'utf8').trim()
    const link = await page(server, `/?token=${token}`, false)
    expect(link.status).toBe(302)
    cookie = /^(tucano=[^;]+)/.exec(link.headers.get('set-cookie') ?? '')![1]!
    identity = fingerprint()

    const app = await page(server, '/')
    expect(app.status).toBe(200)
    expect(app.text).toContain('<title>Acme Works</title>')
    expect(app.text).toContain('<link rel="manifest" href="/manifest.webmanifest" />')
    expect(app.text).toContain('--accent:#1f5fbf')
    expect(app.text).toMatch(/"name":"Acme Works"/)
    expect(app.text).toMatch(/Carregando Acme Works|Loading Acme Works/)
    // The theme reaches links, toasts and the question card too, light and dark.
    expect(app.text).toContain(".conversation .ask{--accent:#1f5fbf;")
    expect(app.text).toMatch(/--lv-link:#[0-9a-f]{6}/)
    expect(app.text).toMatch(/--toast-ink:#[0-9a-f]{6}/)

    // The owner's refusal comes from the separate core process, via the same stream the browser uses.
    const headers = { cookie, origin: server.base }
    const signal = AbortSignal.timeout(10_000)
    const stream = await fetch(`${server.base}/events`, { headers, signal })
    expect(stream.status).toBe(200)
    let refusal = ''
    try {
      for await (const { event, data } of events(stream.body!)) {
        if (event === 'hello') {
          const sent = await fetch(`${server.base}/rpc?c=${encodeURIComponent(data)}`, {
            method: 'POST', headers: { ...headers, 'content-type': 'application/json' }, signal,
            body: JSON.stringify({ id: 1, method: 'leave' })
          })
          expect(sent.status).toBe(204)
        } else if (event === 'message') {
          const answer = JSON.parse(data)
          if (answer.id !== 1) continue
          refusal = answer.error
          break
        }
      }
    } finally {
      await stream.body!.cancel()
    }
    expect(refusal).toMatch(/owner can't leave their own Acme Works|dono não sai do próprio Acme Works/)

    const pub = JSON.parse((await page(server, '/brand.json', false)).text)
    expect(pub).toMatchObject({ name: 'Acme Works', custom: true, support: { url: 'https://help.acme.example/' }, legal: { terms: '/brand/legal/terms' } })
    expect(JSON.parse((await page(server, '/manifest.webmanifest', false)).text)).toMatchObject({ name: 'Acme Works', short_name: 'Acme', theme_color: '#1f5fbf' })
    const icon = await fetch(`${server.base}${pub.icon}`)
    expect([icon.status, icon.headers.get('content-type')]).toEqual([200, 'image/png'])
    expect((await page(server, '/brand/legal/terms', false)).text).toBe('Acme terms, a placeholder.')

    const signedOut = await page(server, '/', false)
    expect(signedOut.status).toBe(401)
    expect(signedOut.text).toMatch(/^Acme Works: open the link/)
    expect(signedOut.text).toContain('server.js link')
    expect(signedOut.text).not.toContain('server.js pair')
    const pairing = await page(server, '/?code=AAAAAAAAAAAAAAAAAAAAAAAA', false)
    expect(pairing.status).toBe(410)
    expect(pairing.text).toContain('<title>Acme Works</title>')
    expect(pairing.text).toContain('<img class="brand-mark" src="data:image/png;base64,')
    const invite = await page(server, '/?invite=nothing&lang=en', false)
    expect(invite.status).toBe(410)
    expect(invite.text).toContain('You were invited to Acme Works')
    expect(invite.text).toContain('I already have access: open Acme Works')
    expect(invite.text).toMatch(/--go-ink:#[0-9a-f]{6};--panel-glow:#[0-9a-f]{6}/)
    await server.stop()
  }, 120_000)

  it("switched to another company's brand, keeps the sign-in and shows nothing of the first", async () => {
    const server = await start(shipped, brand('globex', { name: 'Globex Lab', theme: { light: { accent: '#0f7b4f', accentText: '#ffffff' } } }))
    await listening(server)
    const app = await page(server, '/')
    expect(app.status).toBe(200)
    expect(app.text).toContain('<title>Globex Lab</title>')
    expect(app.text).toContain('--accent:#0f7b4f')
    for (const path of ['/', '/brand.json', '/manifest.webmanifest', '/?invite=nothing&lang=en']) {
      const text = (await page(server, path)).text
      for (const word of ['Acme', '#1f5fbf', 'help.acme']) expect(text, `${path} still says ${word}`).not.toContain(word)
    }
    expect((await page(server, '/brand/legal/terms', false)).status).toBe(404)
    expect(fingerprint()).toBe(identity)
    await server.stop()
  }, 120_000)

  it('built with only another name in the product manifest, opens the same install with the same sign-in, translations untouched', async () => {
    const server = await start(renamed)
    await listening(server)
    const app = await page(server, '/')
    expect(app.status).toBe(200)
    expect(app.text).toContain('<title>Orbit Desk</title>')
    expect(app.text).toMatch(/Carregando Orbit Desk|Loading Orbit Desk/)
    expect(app.text).not.toContain('PopOS')
    expect(JSON.parse((await page(server, '/brand.json', false)).text)).toMatchObject({ name: 'Orbit Desk', shortName: 'Orbit', custom: false, product: { name: 'Orbit Desk', basedOn: { name: 'Tucano' } } })
    const invite = await page(server, '/?invite=nothing', false)
    expect(invite.text).toMatch(/Te chamaram pra Orbit Desk|You were invited to Orbit Desk/)
    expect((await page(server, '/', false)).text).toMatch(/^Orbit Desk: open the link/)
    // The same install: the same token, key and cookie name, and the browser still signed in.
    expect(fingerprint()).toBe(identity)
    expect(cookie.startsWith('tucano=')).toBe(true)
    await server.stop()
  }, 120_000)

  it('refuses to start with a brand that has a problem, and says which', async () => {
    const server = await start(shipped, brand('broken', { name: 'Acme Works', support: { url: 'javascript:alert(1)' }, theme: { light: { accent: 'red', accentText: '#fff' } } }))
    expect(await server.exited).toBe(1)
    expect(server.output()).toContain('support.url must be an https address')
    expect(server.output()).toContain('theme.light.accent must be a #rrggbb color')
    expect(server.output()).not.toMatch(/Tucano server: http/)
  }, 60_000)
})
