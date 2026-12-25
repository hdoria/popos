import { randomBytes } from 'node:crypto'
import { request, createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { setTimeout as wait } from 'node:timers/promises'
import { Writable } from 'node:stream'
import { constants, createGunzip, gunzipSync } from 'node:zlib'
import { afterEach, describe, expect, it } from 'vitest'
import { isPage, openEventStream, type EventStream } from '../src/server/event-stream'

const BROWSER = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36'
const DESKTOP = 'Mozilla/5.0 (Macintosh) AppleWebKit/537.36 (KHTML, like Gecko) Tucano/0.6.0 Chrome/138.0 Electron/37.2.0 Safari/537.36'

// What stands in for a response where no real connection is wanted.
const response = (made: object): import('node:http').ServerResponse => made as unknown as import('node:http').ServerResponse

let server: Server | undefined
afterEach(() => new Promise<void>((done) => (server ? (server.closeAllConnections(), server.close(() => done())) : done())))

// A server whose one stream the test writes to, and a client reading it as a page would: chunk by chunk,
// decompressing as it goes. `text()` is what has come so far.
// `reads`: false for a page that takes nothing of what it is sent. `leave` closes the page's side.
async function line(headers: Record<string, string>, reads = true): Promise<{ stream: EventStream; encoding: string | undefined; text: () => string; until: (s: string) => Promise<void>; leave: () => void }> {
  let stream!: EventStream
  const opened = new Promise<void>((ready) => {
    server = createServer((req, res) => {
      stream = openEventStream(res, { acceptEncoding: req.headers['accept-encoding'], userAgent: req.headers['user-agent'] }, { 'content-type': 'text/event-stream' })
      ready()
    })
  })
  await new Promise<void>((r) => server!.listen(0, '127.0.0.1', r))
  const { port } = server!.address() as AddressInfo
  let got = ''
  const waiters: (() => void)[] = []
  const res = await new Promise<import('node:http').IncomingMessage>((r) => request({ port, host: '127.0.0.1', path: '/events', headers }, r).end())
  if (reads) {
    const body = res.headers['content-encoding'] === 'gzip' ? res.pipe(createGunzip()) : res
    body.setEncoding('utf8')
    body.on('data', (c: string) => {
      got += c
      waiters.splice(0).forEach((w) => w())
    })
  }
  await opened
  const until = async (s: string): Promise<void> => {
    const by = Date.now() + 2000
    while (!got.includes(s)) {
      if (Date.now() > by) throw new Error(`never came: ${s}`)
      await new Promise<void>((r) => (waiters.push(r), setTimeout(r, 50)))
    }
  }
  const leave = (): void => {
    res.destroy()
  }
  return { stream, encoding: res.headers['content-encoding'], text: () => got, until, leave }
}

describe("a page's event stream", () => {
  it('tells a page (a browser, the desktop app) from the phone apps by the user agent', () => {
    expect(isPage(BROWSER)).toBe(true)
    expect(isPage(DESKTOP)).toBe(true)
    expect(isPage('Tucano/1 CFNetwork/1568.100.1 Darwin/24.0.0')).toBe(false)
    expect(isPage('okhttp/4.12.0')).toBe(false)
    expect(isPage(undefined)).toBe(false)
  })

  it('goes compressed to a page, and each event arrives at once, whole, while the line stays open', async () => {
    const l = await line({ 'user-agent': DESKTOP, 'accept-encoding': 'gzip, deflate, br' })
    expect(l.stream.compressed).toBe(true)
    expect(l.encoding).toBe('gzip')
    l.stream.write('event: hello\ndata: abc\n\n')
    await l.until('data: abc\n\n')
    const big = JSON.stringify({ id: 1, result: { messages: Array.from({ length: 3000 }, (_, i) => ({ id: i, text: 'mensagem '.repeat(20) })) } })
    l.stream.write(`data: ${big}\n\n`)
    await l.until(`${big}\n\n`)
    l.stream.write('event: ping\ndata: \n\n')
    await l.until('event: ping')
    expect(l.text()).toBe(`event: hello\ndata: abc\n\ndata: ${big}\n\nevent: ping\ndata: \n\n`)
    l.stream.end()
  })

  it('goes as before to the phone apps and to a client that takes no gzip', async () => {
    for (const headers of [{ 'user-agent': 'Tucano/1 CFNetwork/1568 Darwin/24.0.0', 'accept-encoding': 'gzip, deflate, br' }, { 'user-agent': BROWSER, 'accept-encoding': 'identity' }]) {
      const l = await line(headers)
      expect(l.stream.compressed).toBe(false)
      expect(l.encoding).toBeUndefined()
      l.stream.write('event: hello\ndata: x\n\n')
      await l.until('data: x\n\n')
      l.stream.end()
      server!.closeAllConnections()
      await new Promise<void>((r) => server!.close(() => r()))
      server = undefined
    }
  })

  it('writes nothing after it ended, and ending twice is fine', async () => {
    for (const headers of [{ 'user-agent': BROWSER, 'accept-encoding': 'gzip' }, { 'user-agent': 'okhttp/4.12.0', 'accept-encoding': 'gzip' }]) {
      const l = await line(headers)
      l.stream.write('data: 1\n\n')
      await l.until('data: 1')
      l.stream.end()
      l.stream.end()
      expect(() => l.stream.write('data: 2\n\n')).not.toThrow()
      await new Promise((r) => setTimeout(r, 100))
      expect(l.text()).toBe('data: 1\n\n')
      server!.closeAllConnections()
      await new Promise<void>((r) => server!.close(() => r()))
      server = undefined
    }
  })

  // Whoever wrote something large waits for this before writing the next (an opening's turn, postgres-chat.ts).
  it.each([
    ['a page', { 'user-agent': BROWSER, 'accept-encoding': 'gzip' }],
    ['a phone app', { 'user-agent': 'Tucano/12 CFNetwork/1568.100.1 Darwin/24.0.0' }]
  ])('tells %s’s writer once what it wrote left, and at once after the line ended', async (_who, headers) => {
    const { stream, until } = await line(headers)
    let left = 0
    const count = (): void => {
      left += 1
    }
    stream.write('data: one\n\n', count)
    await until('data: one')
    expect(left).toBe(1)

    stream.end()
    stream.write('data: two\n\n', count)
    expect(left).toBe(2)
  })

  // Whoever wrote a large answer waits only for it to be compressed, never for the page: here the socket takes one
  // piece and no more, whatever the system's own buffers would hold.
  it.each([
    ['a page', { userAgent: BROWSER, acceptEncoding: 'gzip' }],
    ['a phone app', { userAgent: 'Tucano/12 CFNetwork/1568.100.1 Darwin/24.0.0' }]
  ])('tells %s’s writer its text is ready though the page takes none of it, and keeps what follows in order', async (_who, req) => {
    const held: (() => void)[] = []
    const got: Buffer[] = []
    const socket = new Writable({
      write: (chunk: Buffer, _encoding, done) => {
        got.push(chunk)
        held.push(done)
      }
    })
    const stream = openEventStream(response(Object.assign(socket, { writeHead: () => socket, flushHeaders: () => {} })), req, {})
    const large = `data: ${randomBytes(2 * 1024 * 1024).toString('base64')}\n\n`
    let ready = 0
    stream.write(large, () => {
      ready += 1
    })
    stream.write('data: after\n\n')
    await expect.poll(() => ready, { timeout: 10_000 }).toBe(1)
    // One piece is with the socket, and no more than one.
    await expect.poll(() => held.length, { timeout: 10_000 }).toBe(1)
    await wait(100)
    expect(held).toHaveLength(1)
    expect(stream.unsent()).toBeGreaterThan(1024 * 1024)

    // The page takes it at last: everything arrives, the large answer first.
    await expect
      .poll(
        () => {
          held.shift()?.()
          return stream.unsent()
        },
        { timeout: 10_000, interval: 0 }
      )
      .toBe(0)
    const sent = Buffer.concat(got)
    const text = stream.compressed ? gunzipSync(sent, { finishFlush: constants.Z_SYNC_FLUSH }).toString() : sent.toString()
    expect(text).toBe(`${large}data: after\n\n`)
    expect(ready).toBe(1)
  }, 30_000)

  // A page that leaves while a large answer is still being compressed: whoever waits on that write hears of it.
  // The phone apps read their stream as it is, so a large answer cannot go compressed: it waits compressed instead.
  it('keeps a phone app’s large answer compressed while it waits, and a small one as it is', async () => {
    const socket = new Writable({ write: () => {} })
    const stream = openEventStream(response(Object.assign(socket, { writeHead: () => socket, flushHeaders: () => {} })), { userAgent: 'Tucano/12 CFNetwork/1568.100.1 Darwin/24.0.0' }, {})
    const small = `data: ${'said '.repeat(1000)}\n\n`
    stream.write(small)
    expect(stream.unsent()).toBe(small.length)

    const large = `data: ${'said '.repeat(400_000)}\n\n`
    let ready = 0
    stream.write(large, () => {
      ready += 1
    })
    await expect.poll(() => ready, { timeout: 10_000 }).toBe(1)
    expect(stream.unsent()).toBeLessThan(large.length / 10)
  }, 15_000)

  it.each([
    ['a page', { userAgent: BROWSER, acceptEncoding: 'gzip' }],
    ['a phone app', { userAgent: 'Tucano/12 CFNetwork/1568.100.1 Darwin/24.0.0' }]
  ])('tells each of %s’s writers, once, when the line closes before their texts are ready', async (_who, req) => {
    const socket = new Writable({ write: () => {} })
    socket.on('error', () => {})
    const stream = openEventStream(response(Object.assign(socket, { writeHead: () => socket, flushHeaders: () => {} })), req, {})
    const told = [0, 0, 0]
    // One is being compressed when the line closes, and two more wait behind it.
    for (const nth of [0, 1, 2]) {
      stream.write(`data: ${randomBytes(4 * 1024 * 1024).toString('base64')}\n\n`, () => {
        told[nth] = (told[nth] ?? 0) + 1
      })
    }
    socket.destroy()
    await expect.poll(() => told, { timeout: 5000 }).toStrictEqual([1, 1, 1])
    await wait(300)
    expect(told).toStrictEqual([1, 1, 1])
    expect(stream.unsent()).toBe(0)
  }, 15_000)

  it('opens nothing for a page that left while it was being signed in', () => {
    const res = response({ destroyed: true, closed: true, writeHead: () => { throw new Error('no headers for a closed line') } })
    const s = openEventStream(res, { userAgent: BROWSER, acceptEncoding: 'gzip' }, {})
    expect(s.compressed).toBe(false)
    expect(() => (s.write('data: x\n\n'), s.end())).not.toThrow()
  })
})
