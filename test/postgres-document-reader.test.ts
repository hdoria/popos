import { existsSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { expect, it, test, vi } from 'vitest'
import { Refusal } from '../src/core/postgres/refusal'
import { checkZip, extractFile } from '../src/core/wiki-extract'
import { bodyOf, fileKind } from '../src/core/postgres/documents-rules'
import { documentReader, linkReader } from '../src/server/document-reader'
import type { DestinationRules } from '../src/shared/destinations'
import { ANY_DESTINATION } from '../src/shared/destinations'
import { testDir } from './helpers/temp'
import { oversizedWordFile, wordArchive, wordFile } from './helpers/word-file'

// A reader of the test's own, in place of src/server/read-document.ts.
const reader = (code: string): URL => {
  const file = path.join(testDir('reader'), 'reader.mjs')
  writeFileSync(file, code)
  return pathToFileURL(file)
}
// One that answers with `said`, where `request` is what it was asked.
const answering = (said: string): URL => reader(`process.once('message', (request) => process.send(${said}))`)
const bytes = Buffer.from('example')

it('extracts the words of a Word document for search and keeps no text from a damaged copy', async () => {
  const name = 'contrato.docx'
  const data = await wordFile()
  const { kind } = fileKind(name, data)
  expect(kind).toBe('docx')
  expect(await bodyOf(kind, name, data, extractFile)).toBe('Cláusula sobre o pangolim')

  // Remove the ZIP end record, leaving the signature and the paragraph intact.
  const damaged = data.subarray(0, -22)
  expect(fileKind(name, damaged).kind).toBe('docx')
  expect(await bodyOf(kind, name, damaged, extractFile)).toBeNull()
})

it('recognizes a Word file but extracts no text when its ZIP declares 300 MiB unpacked', async () => {
  const data = await oversizedWordFile()
  const name = 'contrato.docx'
  const { kind } = fileKind(name, data)
  expect(kind).toBe('docx')
  expect(() => checkZip(data)).toThrow()
  await expect(extractFile(name, data)).rejects.toThrow()
  expect(await bodyOf(kind, name, data, extractFile)).toBeNull()
})

it('allows 5000 ZIP entries and rejects 5001', () => {
  // The size check inspects only the central directory and its end record.
  const directory = (entries: number) => {
    const end = entries * 46
    const data = Buffer.alloc(end + 22)
    for (let at = 0; at < end; at += 46) data.writeUInt32LE(0x02014b50, at)
    data.writeUInt32LE(0x06054b50, end)
    data.writeUInt16LE(entries, end + 10)
    return data
  }
  expect(() => checkZip(directory(5000))).not.toThrow()
  expect(() => checkZip(directory(5001))).toThrow()
})

it('accepts a small ZIP and rejects an unknown unpacked size', async () => {
  const { data, firstSize } = await wordArchive()
  expect(() => checkZip(data)).not.toThrow()
  data.writeUInt32LE(0xffffffff, firstSize)
  expect(() => checkZip(data)).toThrow()
})

it('bounds concurrent readers, stops a stalled parser and admits more work afterwards', async () => {
  const read = documentReader(reader('setInterval(() => {}, 1000)'), 100)
  const upload = () => bodyOf('pdf', 'example.pdf', bytes, read)
  const pending = [upload(), upload()]
  await expect(upload()).rejects.toBeInstanceOf(Refusal)
  expect(await Promise.all(pending)).toEqual([null, null])
  expect(await upload()).toBeNull()
})

it('keeps the file without text if a parser fails and never forwards the server environment', async () => {
  const failed = documentReader(reader("throw Error('unreadable')"))
  expect(await bodyOf('pdf', 'example.pdf', bytes, failed)).toBeNull()
  const authorities = path.join(testDir('authorities'), 'none.pem')
  vi.stubEnv('TUCANO_LOCALE', 'en')
  vi.stubEnv('POPOS_TEST_SECRET', 'private')
  vi.stubEnv('NODE_EXTRA_CA_CERTS', authorities)
  // The system adds names of its own to what a process starts with: where Windows is, or how macOS writes text.
  const ours = "Object.entries(process.env).filter(([name]) => /^(?:NODE|POPOS|TUCANO)_/u.test(name)).toSorted()"
  const inspect = documentReader(answering(`JSON.stringify([${ours}, process.execArgv, Buffer.from(request.data).toString()])`))
  const told = await inspect('example.pdf', bytes)
  vi.unstubAllEnvs()
  expect(told).toBe(JSON.stringify([[['NODE_EXTRA_CA_CERTS', authorities], ['TUCANO_LOCALE', 'en']], ['--max-old-space-size=192', '--max-semi-space-size=4'], 'example']))
})

it('gives the isolated reader only the URL and where it may go, and returns only the page title and text', async () => {
  const read = linkReader(answering("{ title: 'Example', text: JSON.stringify(request), details: 'internal' }"))
  const url = 'https://example.com/page?q=1'
  expect(await read(url, ANY_DESTINATION)).toEqual({ title: 'Example', text: JSON.stringify({ url, destinations: ANY_DESTINATION }) })
})

it('discards failed or malformed link results without forwarding reader errors', async () => {
  const url = 'https://example.com/'
  const reply = (value: unknown) => answering(JSON.stringify(value))
  for (const entry of [
    'invalid-reader-path', reader("throw Error('internal')"), reader('process.exit(1)'),
    reply('file text'), reply({ title: 'Example' }), reply({ title: 42, text: 'body' }), reply({ title: 'Example', text: 42 })
  ]) {
    expect(await linkReader(entry)(url, ANY_DESTINATION)).toBeUndefined()
  }
  expect(await documentReader(reply({ title: 'Example', text: 'body' }))('example.pdf', bytes)).toBe('')
})

const replying = (value: unknown) => linkReader(answering(JSON.stringify(value)))

test('says where the page reader was stopped, and nothing else of it', async () => {
  const url = 'https://example.com/'
  const stopped = replying({ blocked: 'other.example', details: 'internal' })
  await expect(stopped(url, ANY_DESTINATION)).resolves.toStrictEqual({ blocked: 'other.example' })
  await expect(replying({ blocked: 42 })(url, ANY_DESTINATION)).resolves.toBeUndefined()
})

test('says where a page came from, and has no page when that makes no sense', async () => {
  const url = 'https://example.com/'
  const page = { title: 'Example', text: 'Body', led: ['https://example.com', 'https://other.example'] }
  await expect(replying({ ...page, details: 'internal' })(url, ANY_DESTINATION)).resolves.toStrictEqual(page)
  const odd = ['https://other.example', 42, ['other'], [42], null]
  const read = await Promise.all(odd.map(async (led) => await replying({ ...page, led })(url, ANY_DESTINATION)))
  expect(read.filter((one) => one !== undefined)).toStrictEqual([])
})

test('stops reading a page nobody waits for any more, and makes room for the next', async () => {
  const stalled = linkReader(reader('setInterval(() => {}, 1000)'), 60_000)
  const url = 'https://example.com/'
  const ended = new AbortController()
  const pending = [stalled(url, ANY_DESTINATION, ended.signal), stalled(url, ANY_DESTINATION, ended.signal)]
  await expect(stalled(url, ANY_DESTINATION)).rejects.toBeInstanceOf(Refusal)
  ended.abort()
  await expect(Promise.all(pending)).resolves.toStrictEqual([undefined, undefined])
  await expect(stalled(url, ANY_DESTINATION, ended.signal)).resolves.toBeUndefined()
})

test('leaves the line when nobody waits for a reading that has not begun', async () => {
  const stalled = documentReader(reader('setInterval(() => {}, 1000)'), 2000)
  const read = linkReader(answering("{ title: 'Example', text: 'Body' }"))
  const url = 'https://example.com/'
  const busy = [stalled('a.pdf', bytes), stalled('b.pdf', bytes)]
  const ended = new AbortController()
  const [gone, kept] = [read(url, ANY_DESTINATION, ended.signal), read(url, ANY_DESTINATION, new AbortController().signal)]
  const first = Promise.race([gone.then(() => 'gone'), ...busy.map(async (one) => await one.then(() => 'busy'))])
  ended.abort()
  await expect(first).resolves.toBe('gone')
  await expect(gone).resolves.toBeUndefined()
  // And whoever still waits is called when there is room.
  await expect(kept).resolves.toStrictEqual({ title: 'Example', text: 'Body' })
  await expect(Promise.all(busy)).resolves.toStrictEqual(['', ''])
})

test('asks whether a page may still be read when its turn comes, and starts no reader if not', async () => {
  const stalled = documentReader(reader('setInterval(() => {}, 1000)'), 500)
  const begun = path.join(testDir('begun'), 'reader')
  const code = `import { writeFileSync } from 'node:fs'; writeFileSync(${JSON.stringify(begun)}, ''); process.once('message', (request) => process.send({ title: 'Example', text: JSON.stringify(request.destinations) }))`
  const read = linkReader(reader(code))
  const busy = [stalled('a.pdf', bytes), stalled('b.pdf', bytes)]
  let list: DestinationRules | undefined = ANY_DESTINATION
  const asked: unknown[] = []
  const reach = async () => {
    asked.push(list)
    return await Promise.resolve(list)
  }
  const waiting = read('https://example.com/', reach)
  list = undefined
  await expect(waiting).resolves.toBeUndefined()
  expect(asked).toHaveLength(1)
  expect(existsSync(begun)).toBeFalsy()
  await Promise.all(busy)
  // And it follows the list it is given then.
  list = { restricted: true, domains: ['example.com'], revision: 2 }
  await expect(read('https://example.com/', reach)).resolves.toStrictEqual({ title: 'Example', text: JSON.stringify(list) })
})

// Answers with when it began and when it ended.
const times = 'JSON.stringify([start, Date.now()])'
const timed = (said: string): URL =>
  reader(`const start = Date.now(); process.once('message', () => setTimeout(() => process.send(${said}), 200))`)

test('reads two at a time in the whole server, and the others wait for their turn', async () => {
  const link = linkReader(timed(`{ title: 'Times', text: ${times} }`))
  const page = async (): Promise<string> => {
    const read = await link('https://example.com/', ANY_DESTINATION)
    return read && 'text' in read ? read.text : ''
  }
  const wiki = documentReader(timed(times))
  const documents = documentReader(timed(times))
  const said = await Promise.all([
    page(),
    page(),
    wiki('a.pdf', bytes),
    wiki('b.pdf', bytes),
    documents('a.pdf', bytes),
    documents('b.pdf', bytes)
  ])
  const spans = said.map((one) => one.match(/\d+/gu)?.map(Number) ?? [])
  expect(spans.map((span) => span.length)).toStrictEqual([2, 2, 2, 2, 2, 2])
  const together = spans.map(([start = 0]) => spans.filter(([from = 0, to = 0]) => from <= start && start < to).length)
  expect(Math.max(...together)).toBe(2)
})

it('limits each link reader to two processes and frees their slots after a timeout', async () => {
  const stalled = linkReader(reader('setInterval(() => {}, 1000)'), 100)
  const other = linkReader(answering("{ title: 'Example', text: 'Body' }"))
  const url = 'https://example.com/'
  const pending = [stalled(url, ANY_DESTINATION), stalled(url, ANY_DESTINATION)]
  await expect(stalled(url, ANY_DESTINATION)).rejects.toBeInstanceOf(Refusal)
  expect(await other(url, ANY_DESTINATION)).toEqual({ title: 'Example', text: 'Body' })
  expect(await Promise.all(pending)).toEqual([undefined, undefined])
  expect(await stalled(url, ANY_DESTINATION)).toBeUndefined()
})

test('keeps no more of an answer than a reading may have', async () => {
  const said = "{ title: 'a'.repeat(2_000), text: 'b'.repeat(2_000_000) }"
  const page = await linkReader(answering(said))('https://example.com/', ANY_DESTINATION)
  expect(page).toStrictEqual({ title: 'a'.repeat(1000), text: 'b'.repeat(500_000) })
  const text = await documentReader(answering("'b'.repeat(2_000_000)"))('example.pdf', bytes)
  expect(text).toHaveLength(500_000)
})
