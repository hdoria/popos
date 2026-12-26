import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { MessageDraft } from '../src/renderer/src/components/Attachments'
import { PRODUCT } from '../src/shared/product'
import { ACCESS_SHIM, INSECURE_CONTEXT_SHIM, RELOAD_SHIM } from '../src/server/web-shim'

// Runs the page's shim against a stand-in browser that is not a secure context: no
// crypto.randomUUID, no navigator.clipboard.
function insecure(copied: { ok: boolean } = { ok: true }): { crypto: Record<string, unknown>; navigator: Record<string, unknown>; texts: string[] } {
  const texts: string[] = []
  const crypto = { getRandomValues: (a: Uint8Array) => (a.forEach((_, i) => (a[i] = (i * 37 + 11) & 255)), a) } as Record<string, unknown>
  const navigator: Record<string, unknown> = {}
  const document = {
    createElement: () => ({ setAttribute() {}, style: {}, value: '', select() {} }),
    body: { appendChild: (e: { value: string }) => texts.push(e.value), removeChild() {} },
    execCommand: () => copied.ok
  }
  new Function('crypto', 'navigator', 'document', 'Uint8Array', INSECURE_CONTEXT_SHIM)(crypto, navigator, document, Uint8Array)
  return { crypto, navigator, texts }
}

// Until the test ends, `crypto` is the page's, as the app finds it.
function onPage(crypto: Record<string, unknown>): void {
  vi.stubGlobal('crypto', crypto)
  onTestFinished(() => {
    vi.unstubAllGlobals()
  })
}

describe('the page shim for a browser outside a secure context', () => {
  it('can be followed by another script that starts with a parenthesis', () => {
    const ran: string[] = []
    const crypto = { randomUUID: () => 'x', getRandomValues: (a: Uint8Array) => a }
    new Function('crypto', 'navigator', 'document', 'Uint8Array', 'ran', `${INSECURE_CONTEXT_SHIM}(() => { ran.push('next') })()`)(crypto, { clipboard: {} }, {}, Uint8Array, ran)
    expect(ran).toEqual(['next'])
  })

  it('gives crypto.randomUUID, as a version 4 UUID', () => {
    const { crypto } = insecure()
    const id = (crypto['randomUUID'] as () => string)()
    expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
  })

  it('gives different ids when the random bytes differ', () => {
    let n = 0
    const crypto = { getRandomValues: (a: Uint8Array) => (a.forEach((_, i) => (a[i] = (i + ++n) & 255)), a) } as Record<string, unknown>
    new Function('crypto', 'navigator', 'document', 'Uint8Array', INSECURE_CONTEXT_SHIM)(crypto, {}, {}, Uint8Array)
    const f = crypto['randomUUID'] as () => string
    expect(f()).not.toBe(f())
  })

  it('gives the SHA-256 of any length of bytes, the same as a secure page', async () => {
    onPage(insecure().crypto)
    // Around every edge of a 64-byte block, and well past one.
    const all = [0, 1, 3, 55, 56, 57, 63, 64, 65, 119, 120, 128, 1000, 300_000].map((length) => Uint8Array.from({ length }, (_, i) => i * 131 + length))
    const got = await Promise.all(all.map(async (bytes) => Buffer.from(await crypto.subtle.digest('SHA-256', bytes)).toString('hex')))
    expect(got).toStrictEqual(all.map((bytes) => createHash('sha256').update(bytes).digest('hex')))
    await expect(crypto.subtle.digest('SHA-1', new Uint8Array(1))).rejects.toThrow('Only SHA-256')
  })

  it('lets a message with attachments go, and knows the same send asked again', async () => {
    const own = globalThis.crypto
    onPage(Object.assign(insecure().crypto, { getRandomValues: (a: Uint8Array<ArrayBuffer>) => own.getRandomValues(a) }))
    const draft = new MessageDraft()
    const ids: string[] = []
    const send = async (data: string): Promise<void> => {
      draft.setText('the plan')
      draft.setItems([{ name: 'a.txt', mime: '', data, url: '' }])
      await draft.send(async (_text, _uploads, id) => {
        ids.push(id)
        return await Promise.resolve(false)
      })
    }
    await send('b25l')
    await send('b25l')
    await send('dHdv')
    expect(ids).toStrictEqual([ids[0], ids[0], expect.any(String)])
    expect(ids[2]).not.toBe(ids[0])
  })

  it('leaves the browser’s own randomUUID, digest and clipboard alone', () => {
    const own = () => 'own'
    const clipboard = { writeText: () => Promise.resolve() }
    const subtle = { digest: own }
    const crypto = { randomUUID: own, subtle, getRandomValues: (a: Uint8Array) => a } as Record<string, unknown>
    const navigator: Record<string, unknown> = { clipboard }
    new Function('crypto', 'navigator', 'document', 'Uint8Array', INSECURE_CONTEXT_SHIM)(crypto, navigator, {}, Uint8Array)
    expect(crypto['randomUUID']).toBe(own)
    expect(crypto).toHaveProperty('subtle', subtle)
    expect(navigator['clipboard']).toBe(clipboard)
  })

  it('copies text through a textarea when there is no clipboard', async () => {
    const { navigator, texts } = insecure()
    await (navigator['clipboard'] as { writeText: (t: string) => Promise<void> }).writeText('hello')
    expect(texts).toEqual(['hello'])
  })

  it('says so when the browser refuses the copy', async () => {
    const { navigator } = insecure({ ok: false })
    await expect((navigator['clipboard'] as { writeText: (t: string) => Promise<void> }).writeText('x')).rejects.toThrow()
  })
})

// A page whose person was removed (or whose key stopped opening anything): the server answers 401.
// The page says so plainly and stops, instead of keeping what it showed and dropping what's sent.
type Node = { tag: string; textContent: string; style: { cssText: string }; children: Node[]; append: (...n: Node[]) => void }
// `brandData`: the text of the page's #brand-data, as the server writes it (src/server/brand.ts brandIndex).
function page(lang: string, answer: () => Promise<{ status: number }>, brandData?: string): { access: { gone: boolean; answer: (s: number) => boolean; check: () => Promise<boolean> }; body: Node[]; asked: string[]; heard: string[]; title: () => string } {
  const body: Node[] = []
  const asked: string[] = []
  const heard: string[] = []
  const el = (tag: string): Node => {
    const n: Node = { tag, textContent: '', style: { cssText: '' }, children: [], append: (...c) => void n.children.push(...c) }
    return n
  }
  const document = {
    documentElement: { lang },
    title: 'Before',
    createElement: el,
    getElementById: (id: string) => (id === 'brand-data' && brandData !== undefined ? { textContent: brandData } : null),
    body: { replaceChildren: (...n: Node[]) => void body.splice(0, body.length, ...n) }
  }
  const fetch = (url: string) => (asked.push(url), answer())
  const window = { dispatchEvent: (e: Event) => heard.push(e.type) }
  const access = new Function('document', 'fetch', 'window', `${ACCESS_SHIM}; return access`)(document, fetch, window)
  return { access, body, asked, heard, title: () => document.title }
}
const text = (n: Node): string => [n.textContent, ...n.children.map(text)].join(' ')

describe('the page when its access ends', () => {
  it('a 401 replaces the page with pairing instructions, in the app’s language', () => {
    const pt = page('pt-BR', async () => ({ status: 200 }))
    expect(pt.access.answer(200)).toBe(false)
    expect(pt.body).toEqual([])
    expect(pt.access.answer(401)).toBe(true)
    expect(pt.access.gone).toBe(true)
    expect(text(pt.body[0]!)).toContain(`Este aparelho foi desconectado de ${PRODUCT.displayName}.`)
    expect(pt.title()).toBe(PRODUCT.displayName)
    const en = page('en', async () => ({ status: 200 }))
    en.access.answer(401)
    expect(text(en.body[0]!)).toContain(`This device has been signed out of ${PRODUCT.displayName}.`)
  })

  it('tells the app once, which forgets what was written in it', () => {
    const p = page('en', async () => ({ status: 200 }))
    p.access.answer(200)
    expect(p.heard).toStrictEqual([])
    p.access.answer(401)
    p.access.answer(401)
    expect(p.heard).toStrictEqual(['tucano:signed-out'])
  })

  it.each([['pt-BR', 'Entrar de novo', 'desconectado'], ['tr', 'Yeniden giriş yap', 'oturumu kapatıldı'], ['en', 'Sign in again', 'signed out'], ['fr', 'Sign in again', 'signed out']])('in %s, offers the way back in the same language as the rest', (lang, back, title) => {
    const p = page(lang, async () => ({ status: 200 }))
    p.access.answer(401)
    const [main] = p.body
    expect(main!.children.map((c) => c.textContent)).toStrictEqual([expect.stringContaining(title), expect.any(String), back])
    expect(main!.children.at(-1)).toMatchObject({ tag: 'a', href: './' })
  })

  it("names the server's brand from the page, as text, and only a name that passes the server's check", () => {
    const acme = page('en', async () => ({ status: 200 }), JSON.stringify({ name: 'Acme Works', shortName: 'Acme' }))
    acme.access.answer(401)
    expect(text(acme.body[0]!)).toContain('This device has been signed out of Acme Works.')
    expect(acme.title()).toBe('Acme Works')
    for (const bad of [JSON.stringify({ name: '<img src=x onerror=alert(1)>' }), JSON.stringify({ name: 'Acme\u202eWorks' }), JSON.stringify({ name: 'x'.repeat(41) }), '{not json', JSON.stringify({ name: 42 })]) {
      const p = page('pt', async () => ({ status: 200 }), bad)
      p.access.answer(401)
      expect(text(p.body[0]!)).toContain(`Este aparelho foi desconectado de ${PRODUCT.displayName}.`)
      expect(text(p.body[0]!)).not.toContain('<img')
      expect(p.title()).toBe(PRODUCT.displayName)
    }
  })

  it('keeps the brand on an open page after a refusal and never loads an outside icon', () => {
    for (const icon of ['/brand/icon.png?v=abc_123', 'https://example.com/x.png', '/brand/icon.png?v=a/../x']) {
      const current = page('en', async () => ({ status: 401 }), JSON.stringify({ name: 'Acme', icon }))
      current.access.answer(401)
      const main = current.body[0]!
      const mark = main.children.find((child) => child.tag === 'img')
      if (icon === '/brand/icon.png?v=abc_123') expect(mark).toMatchObject({ src: icon, alt: '' })
      else expect(mark).toBeUndefined()
      expect(main.style.cssText).toContain('var(--accent')
    }
  })

  it('a dropped line asks the server whether it still gets in; a network error is not a refusal', async () => {
    const out = page('pt', async () => ({ status: 401 }))
    expect(await out.access.check()).toBe(true)
    expect(out.asked).toHaveLength(1)
    const down = page('pt', () => Promise.reject(new Error('offline')))
    expect(await down.access.check()).toBe(false)
    expect(down.body).toEqual([])
    const fine = page('pt', async () => ({ status: 200 }))
    expect(await fine.access.check()).toBe(false)
  })

  it('the bridge uses it: a refused send, a line closed for good, and no reload once access is gone', () => {
    const server = readFileSync(join(import.meta.dirname, '..', 'src', 'server', 'index.ts'), 'utf8')
    const web = server.slice(server.indexOf('const WEB = `'))
    expect(web).toContain('${ACCESS_SHIM}')
    expect(web).toMatch(/if \(access\.answer\(r\.status\)\) return/)
    expect(web).toMatch(/es\.onerror = /)
    expect(web).toMatch(/const restart = \(\) => \{\n\s+if \(access\.gone \|\| restarting\) return/)
  })
})

describe('the bridge script the server sends', () => {
  it('is JavaScript a browser can run, with the shims in it', () => {
    const server = readFileSync(join(import.meta.dirname, '..', 'src', 'server', 'index.ts'), 'utf8')
    const start = server.indexOf('const WEB = `') + 'const WEB = `'.length
    // The template as JS reads it (its escapes, its two shims and the server's version), then the script it makes.
    const web = new Function('INSECURE_CONTEXT_SHIM', 'ACCESS_SHIM', 'RELOAD_SHIM', 'version', 'BOOT_SLOW_MS', 'return `' + server.slice(start, server.indexOf('\n`\n', start)) + '`')(INSECURE_CONTEXT_SHIM, ACCESS_SHIM, RELOAD_SHIM, '0.0.0', 8000) as string
    expect(web).toContain('window.__TUCANO_ACCOUNT__ = false')
    expect(() => new Function(web)).not.toThrow()
  })

  it('recovers a permanently closed event stream unless access was revoked', async () => {
    const server = readFileSync(join(import.meta.dirname, '..', 'src', 'server', 'index.ts'), 'utf8')
    const start = server.indexOf('    es.onerror =')
    const handler = server.slice(start, server.indexOf('    es.onmessage =', start))
    const connect = new Function('es', 'access', 'loaded', 'restart', 'startOver', 'const opened = true, restarting = false;' + handler)
    for (const loaded of [true, false]) {
      for (const gone of [true, false]) {
        const es = { readyState: 0, close: vi.fn(), onerror: () => {} }
        const check = vi.fn(async () => gone)
        const restart = vi.fn()
        const startOver = vi.fn()
        connect(es, { check }, loaded, restart, startOver)
        es.onerror() // EventSource is already reconnecting.
        expect(check).not.toHaveBeenCalled()
        es.readyState = 2
        es.onerror()
        await Promise.resolve()
        expect(check).toHaveBeenCalledTimes(1)
        expect(es.close).toHaveBeenCalledTimes(gone ? 1 : 0)
        expect(restart).toHaveBeenCalledTimes(!gone && loaded ? 1 : 0)
        expect(startOver).toHaveBeenCalledTimes(!gone && !loaded ? 1 : 0)
      }
    }
  })

  it('spaces out initial event stream retries without ever reloading a blocked page', async () => {
    const server = readFileSync(join(import.meta.dirname, '..', 'src', 'server', 'index.ts'), 'utf8')
    const start = server.indexOf('    es.onerror =')
    const handler = server.slice(start, server.indexOf('    es.onmessage =', start))
    const es = { readyState: 2, onerror: () => {} }
    const delays: number[] = []
    const reload = vi.fn()
    const schedule = (_fn: () => void, delay: number) => delays.push(delay)
    new Function('es', 'access', 'restart', 'startOver', 'setTimeout', 'Math', 'const loaded = false, opened = false, restarting = false, retry = () => {}; let refusals = 0, waitingRetry = null;' + handler)(
      es, { check: async () => false }, reload, reload, schedule, { min: Math.min, random: () => 1 }
    )
    for (let attempt = 0; attempt < 8; attempt++) {
      es.onerror()
      await Promise.resolve()
    }
    expect(reload).not.toHaveBeenCalled()
    expect(delays).toEqual([1000, 2000, 4000, 8000, 16_000, 30_000, 30_000, 30_000])
  })

  it('answers the right RPC on 413 or network failure, without retry', async () => {
    const server = readFileSync(join(import.meta.dirname, '..', 'src', 'server', 'index.ts'), 'utf8')
    const start = server.indexOf('    ch.port2.onmessage =')
    const handler = server.slice(start, server.indexOf('\n  }\n  // A notification', start))
    for (const status of [413, 0]) {
      const fetch = vi.fn(async () => { if (!status) throw new Error('offline'); return { status, ok: false } })
      const postMessage = vi.fn()
      const port2 = { postMessage, onmessage: (_: unknown) => {} }
      const restart = vi.fn()
      new Function('ch', 'access', 'fetch', 'restart', 'let firstAsk = 1, client = "c", loaded = true, firstTaken = false, beatsSince = 0;' + handler)({ port2 }, { answer: () => false }, fetch, restart)
      port2.onmessage({ data: { id: 42, method: 'sendMessage' } })
      await Promise.resolve()
      expect(postMessage).toHaveBeenCalledWith({ id: 42, transport: status })
      expect(fetch).toHaveBeenCalledTimes(1)
      expect(restart).not.toHaveBeenCalled() // a page that has its state just says the send failed
    }
  })

  // The handler of the page's requests, with the first state not there yet.
  const firstState = (answer: (status: number) => boolean = () => false) => {
    const server = readFileSync(join(import.meta.dirname, '..', 'src', 'server', 'index.ts'), 'utf8')
    const start = server.indexOf('    ch.port2.onmessage =')
    const handler = server.slice(start, server.indexOf('\n  }\n  // A notification', start))
    return (fetch: (...a: unknown[]) => Promise<unknown>) => {
      const postMessage = vi.fn()
      const restart = vi.fn()
      const startOver = vi.fn()
      const port2 = { postMessage, onmessage: (_: unknown) => {} }
      const state = new Function('ch', 'access', 'fetch', 'restart', 'startOver', 'es', 'let firstAsk = null, client = "c", loaded = false, firstTaken = false, beatsSince = 0;' + handler + '; return () => ({ firstAsk, firstTaken, beatsSince })')({ port2 }, { answer }, fetch, restart, startOver, { close: () => {} }) as () => { firstAsk: unknown; firstTaken: boolean; beatsSince: number }
      return { port2, postMessage, restart, startOver, state }
    }
  }

  it('starts the page over when the request for the first state fails, instead of a blank page', async () => {
    for (const fails of [async () => { throw new Error('offline') }, async () => ({ status: 502, ok: false }), async () => ({ status: 429, ok: false })]) {
      const page = firstState()(vi.fn(fails))
      page.port2.onmessage({ data: { id: 1, method: 'snapshot' } })
      await new Promise((r) => setTimeout(r, 0))
      expect(page.startOver).toHaveBeenCalledTimes(1)
      expect(page.restart).not.toHaveBeenCalled() // never at once: startOver waits, longer each time
      // The state may still come (test/first-state.test.ts), so the app isn't told.
      expect(page.postMessage).not.toHaveBeenCalled()
    }
  })

  it('waits 20 s for the first state’s request (a dead line after a sleep), 120 s for the others', async () => {
    const timeouts = vi.spyOn(AbortSignal, 'timeout')
    const page = firstState()(vi.fn(async () => ({ status: 204, ok: true })))
    page.port2.onmessage({ data: { id: 1, method: 'snapshot' } })
    page.port2.onmessage({ data: { id: 2, method: 'listRuns' } })
    expect(timeouts.mock.calls.map((c) => c[0])).toEqual([20000, 120000])
    timeouts.mockRestore()
    await new Promise((r) => setTimeout(r, 0))
    expect(page.state().firstTaken).toBe(true)
    expect(page.restart).not.toHaveBeenCalled()
    expect(page.startOver).not.toHaveBeenCalled()
  })

  it('a refused access shows its page, and does not start over', async () => {
    const page = firstState((s) => s === 401)(vi.fn(async () => ({ status: 401, ok: false })))
    page.port2.onmessage({ data: { id: 1, method: 'snapshot' } })
    await new Promise((r) => setTimeout(r, 0))
    expect(page.restart).not.toHaveBeenCalled()
    expect(page.startOver).not.toHaveBeenCalled()
  })

  it('does not start over on a refusal reloading cannot change (a proxy blocking the request): no reload loop', async () => {
    for (const status of [400, 403]) {
      const page = firstState()(vi.fn(async () => ({ status, ok: false })))
      page.port2.onmessage({ data: { id: 1, method: 'snapshot' } })
      await new Promise((r) => setTimeout(r, 0))
      expect(page.restart).not.toHaveBeenCalled()
      expect(page.startOver).not.toHaveBeenCalled()
      expect(page.postMessage).toHaveBeenCalledWith({ id: 1, transport: status })
    }
  })

  it('starts over when three beats come after the first state was asked and it never did', () => {
    const server = readFileSync(join(import.meta.dirname, '..', 'src', 'server', 'index.ts'), 'utf8')
    const start = server.indexOf("    es.addEventListener('ping'")
    // The beat, and the one that says the first state waits its turn.
    const listener = server.slice(start, server.indexOf('\n    })', server.indexOf("    es.addEventListener('wait'", start)) + '\n    })'.length)
    const restart = vi.fn()
    const handlers: Record<string, () => void> = {}
    const es = { addEventListener: (name: string, fn: () => void) => (handlers[name] = fn) }
    // How many restarts after each beat.
    const run = (loaded: boolean, firstTaken: boolean, beats = ['ping', 'ping', 'ping']): number[] => {
      restart.mockClear()
      new Function('es', 'startOver', `let heard = 0, loaded = ${loaded}, firstTaken = ${firstTaken}, beatsSince = 0;` + listener)(es, restart)
      return beats.map((beat) => (beat === 'wait' ? handlers.wait?.() : handlers['ping']!(), restart.mock.calls.length))
    }
    expect(run(false, true)).toEqual([0, 0, 1]) // the first two can have left before it: only the third says it was lost
    expect(run(true, true)).toEqual([0, 0, 0]) // it came
    expect(run(false, false)).toEqual([0, 0, 0]) // not asked yet
    // In line for its turn, however long: nothing was lost. The count starts again once the turn comes.
    expect(run(false, true, ['ping', 'ping', 'wait', 'wait', 'wait', 'wait', 'ping', 'ping', 'ping'])).toStrictEqual([0, 0, 0, 0, 0, 0, 0, 0, 1])
  })

  it('starts over a little later each time in a row (1 s, 2 s, 4 s… up to 30 s), so a refusing proxy is no tight loop', () => {
    const server = readFileSync(join(import.meta.dirname, '..', 'src', 'server', 'index.ts'), 'utf8')
    const start = server.indexOf("  const TRIES = '")
    const def = server.slice(start, server.indexOf('\n  }\n', server.indexOf('const startOver', start)) + '\n  }\n'.length)
    const store = new Map<string, string>()
    const sessionStorage = { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v), removeItem: (k: string) => void store.delete(k) }
    const delays: number[] = []
    const setTimeout = (_fn: () => void, ms: number) => void delays.push(ms)
    // Each reload is a new page: the count lives in the session, not in the script.
    const page = () => new Function('sessionStorage', 'setTimeout', 'restart', 'let loaded = false;' + def + '; return startOver')(sessionStorage, setTimeout, () => {}) as () => void
    for (let i = 0; i < 7; i++) page()()
    expect(delays).toEqual([1000, 2000, 4000, 8000, 16000, 30000, 30000])
    // A page whose storage is blocked (a private window) still starts over.
    delays.length = 0
    new Function('sessionStorage', 'setTimeout', 'restart', 'let loaded = false;' + def + '; return startOver')({ getItem: () => { throw new Error('blocked') }, setItem: () => {} }, setTimeout, () => {})()
    expect(delays).toEqual([1000])
  })

  it('starts over once per page, and not at all when the state arrives during the wait', () => {
    const server = readFileSync(join(import.meta.dirname, '..', 'src', 'server', 'index.ts'), 'utf8')
    const start = server.indexOf("  const TRIES = '")
    const def = server.slice(start, server.indexOf('\n  }\n', server.indexOf('const startOver', start)) + '\n  }\n'.length)
    const timers: (() => void)[] = []
    const restart = vi.fn()
    const page = new Function('sessionStorage', 'setTimeout', 'restart', 'let loaded = false;' + def + '; return { startOver, arrive: () => (loaded = true) }')(
      { getItem: () => null, setItem: () => {}, removeItem: () => {} },
      (fn: () => void) => void timers.push(fn),
      restart
    ) as { startOver: () => void; arrive: () => void }
    page.startOver()
    page.startOver() // a fourth beat during the wait
    expect(timers).toHaveLength(1)
    page.arrive() // the state came while it waited
    timers[0]!()
    expect(restart).not.toHaveBeenCalled()
  })

  it('forgets the count once a state arrives', () => {
    const server = readFileSync(join(import.meta.dirname, '..', 'src', 'server', 'index.ts'), 'utf8')
    expect(server).toMatch(/loaded = true\n\s+try \{\n\s+sessionStorage\.removeItem\(TRIES\)/)
  })

  // The four update functions of the bridge, as the page gets them, with the desktop app's bridge
  // (window.tucanoDesktop) there or not.
  const updates = (desktop: unknown): { updateState: () => Promise<unknown>; onUpdate: (cb: (s: unknown) => void) => void; checkUpdates: () => void; installUpdate: () => void } => {
    const server = readFileSync(join(import.meta.dirname, '..', 'src', 'server', 'index.ts'), 'utf8')
    const start = server.indexOf('const WEB = `') + 'const WEB = `'.length
    const web = new Function('INSECURE_CONTEXT_SHIM', 'ACCESS_SHIM', 'RELOAD_SHIM', 'version', 'BOOT_SLOW_MS', 'return `' + server.slice(start, server.indexOf('\n`\n', start)) + '`')('', '', '', '0.0.0', 8000) as string
    const from = web.indexOf('    updateState:')
    const lines = web.slice(from, web.indexOf('\n', web.indexOf('    installUpdate:', from)))
    expect(from).toBeGreaterThan(0)
    return new Function('desktop', `return {\n${lines}\n}`)(desktop)
  }

  it("in a browser, says the server's version and that updates aren't its to do", async () => {
    const u = updates(undefined)
    expect(await u.updateState()).toEqual({ version: '0.0.0', status: 'off' })
    expect(() => (u.onUpdate(() => {}), u.checkUpdates(), u.installUpdate())).not.toThrow()
  })

  it("in the desktop app, shows the app's own updates, so a version that is ready is said with a server on screen", async () => {
    const asked: string[] = []
    let heard: ((s: unknown) => void) | undefined
    const ready = { version: '0.2.29', status: 'ready', next: '0.2.30' }
    const u = updates({
      updateState: async () => ready,
      onUpdate: (cb: (s: unknown) => void) => (heard = cb),
      checkUpdates: () => asked.push('check'),
      installUpdate: () => asked.push('install')
    })
    expect(await u.updateState()).toEqual(ready)
    const seen: unknown[] = []
    u.onUpdate((s) => seen.push(s))
    heard?.(ready)
    expect(seen).toEqual([ready])
    u.checkUpdates()
    u.installUpdate()
    expect(asked).toEqual(['check', 'install'])
  })

  it("with an older desktop app, whose bridge has no updates, or one that answers nothing, falls back to the server's", async () => {
    expect(await updates({ notify: () => {}, onOpen: () => {} }).updateState()).toEqual({ version: '0.0.0', status: 'off' })
    expect(await updates({ updateState: async () => null }).updateState()).toEqual({ version: '0.0.0', status: 'off' })
  })
})

// After the line dropped (the computer slept), the page starts again only once the server answers:
// reloaded while the network is still coming back, it would fail to load and leave a blank window.
describe('starting the page again after a drop', () => {
  afterEach(() => vi.useRealTimers())
  const browser = (answers: ((init?: { redirect?: string }) => Promise<{ ok: boolean; status: number; type?: string }>)[]): { reloader: { start: () => void; nudge: () => void }; asked: { url: string; method?: string }[]; reloads: () => number; heard: string[] } => {
    const asked: { url: string; method?: string }[] = []
    const heard: string[] = []
    let reloads = 0
    const fetch = (url: string, init?: { method?: string; redirect?: string }) => (asked.push({ url, method: init?.method }), (answers.shift() ?? (() => Promise.reject(new Error('offline'))))(init))
    const location = {
      reload: () => {
        heard.push('reload')
        reloads++
      }
    }
    const window = { dispatchEvent: (e: Event) => heard.push(e.type) }
    const reloader = new Function('fetch', 'location', 'AbortController', 'window', `${RELOAD_SHIM}; return reloader`)(fetch, location, AbortController, window)
    return { reloader, asked, reloads: () => reloads, heard }
  }
  const down = () => Promise.reject(new Error('offline'))
  const up = (status = 200) => () => Promise.resolve({ ok: status < 300, status })
  const flush = async (): Promise<void> => {
    for (let i = 0; i < 5; i++) await Promise.resolve()
  }

  it('reloads at once when the server answers', async () => {
    vi.useFakeTimers()
    const b = browser([up()])
    b.reloader.start()
    await flush()
    expect(b.asked).toEqual([{ url: './', method: 'HEAD' }])
    expect(b.reloads()).toBe(1)
  })

  it('while the network is back, asks again, waiting longer each time, and reloads only then', async () => {
    vi.useFakeTimers()
    const b = browser([down, down, up(502), up()])
    b.reloader.start()
    await flush()
    expect(b.reloads()).toBe(0)
    await vi.advanceTimersByTimeAsync(999)
    expect(b.asked).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(1)
    expect(b.asked).toHaveLength(2) // 1 s later
    await vi.advanceTimersByTimeAsync(2000)
    expect(b.asked).toHaveLength(3) // then 2 s: a proxy's 502 isn't the Tucano yet
    expect(b.reloads()).toBe(0)
    await vi.advanceTimersByTimeAsync(4000)
    expect(b.asked).toHaveLength(4) // then 4 s
    expect(b.reloads()).toBe(1)
  })

  it('the network coming back asks at once; starting twice asks once; a refusal still reloads (the page shows it)', async () => {
    vi.useFakeTimers()
    const b = browser([down, up(401)])
    b.reloader.start()
    b.reloader.start()
    await flush()
    expect(b.asked).toHaveLength(1)
    b.reloader.nudge()
    await flush()
    expect(b.asked).toHaveLength(2)
    expect(b.reloads()).toBe(1)
    const idle = browser([])
    idle.reloader.nudge() // nothing to start again: nothing asked
    expect(idle.asked).toHaveLength(0)
  })

  it('asked for many times, it has one request out at a time, and waits as if asked once', async () => {
    vi.useFakeTimers()
    const cut = new AbortController()
    const slow = async (): Promise<never> => {
      await new Promise((resolve) => { cut.signal.addEventListener('abort', resolve) })
      throw new Error('offline')
    }
    const b = browser([down, down, down, slow, down, up()])
    b.reloader.start()
    await vi.advanceTimersByTimeAsync(7000)
    // after 1, 2 and 4 s
    expect(b.asked).toHaveLength(4)
    for (let press = 0; press < 6; press += 1) { b.reloader.nudge() }
    expect(b.asked).toHaveLength(4)
    cut.abort()
    await vi.advanceTimersByTimeAsync(1000)
    // from the first wait again
    expect(b.asked).toHaveLength(5)
    await vi.advanceTimersByTimeAsync(2000)
    expect(b.asked).toHaveLength(6)
    expect(b.reloads()).toBe(1)
  })

  it('a device signed out while the line was down: the app hears it before the page goes', async () => {
    const out = browser([up(401)])
    out.reloader.start()
    await flush()
    expect(out.heard).toStrictEqual(['tucano:signed-out', 'reload'])
    const here = browser([up()])
    here.reloader.start()
    await flush()
    expect(here.heard).toStrictEqual(['reload'])
  })

  // The browser follows a redirect by itself, and one to another site fails like no network at all.
  it('a sign-in in front of the server, which sends elsewhere, is an answer: the page loads to reach it', async () => {
    vi.useFakeTimers()
    const b = browser([async (init) => (init?.redirect === 'manual' ? { ok: false, status: 0, type: 'opaqueredirect' } : await down())])
    b.reloader.start()
    await flush()
    expect(b.reloads()).toBe(1)
  })

  it('the bridge starts it instead of reloading, and the network coming back nudges it', () => {
    const server = readFileSync(join(import.meta.dirname, '..', 'src', 'server', 'index.ts'), 'utf8')
    const web = server.slice(server.indexOf('const WEB = `'))
    expect(web).toContain('${RELOAD_SHIM}')
    const restart = web.slice(web.indexOf('const restart = '), web.indexOf('\n  }\n', web.indexOf('const restart = ')))
    expect(restart).toContain('reloader.start()')
    expect(restart).not.toContain('location.reload()')
    expect(web).toMatch(/addEventListener\('online', \(\) => \(reloader\.nudge\(\)/)
    // Pressed again while it waits, "Reload" asks at once instead of doing nothing.
    expect(web).toContain('reload: () => (restarting ? reloader.nudge() : restart())')
  })
})
