import { expect, it, test } from 'vitest'
import { Refusal } from '../src/core/postgres/refusal'
import { checkZip, extractFile } from '../src/core/wiki-extract'
import { bodyOf, fileKind } from '../src/core/postgres/documents-rules'
import { documentReader, linkReader } from '../src/server/document-reader'
import { ANY_DESTINATION } from '../src/shared/destinations'
import { oversizedWordFile, wordArchive, wordFile } from './helpers/word-file'

const worker = (code: string) => new URL('data:text/javascript,' + encodeURIComponent(code))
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
  const read = documentReader(worker('setInterval(() => {}, 1000)'), 100)
  const upload = () => bodyOf('pdf', 'example.pdf', bytes, read)
  const pending = [upload(), upload()]
  await expect(upload()).rejects.toBeInstanceOf(Refusal)
  expect(await Promise.all(pending)).toEqual([null, null])
  expect(await upload()).toBeNull()
})

it('keeps the file without text if a parser fails and never forwards the server environment', async () => {
  const failed = documentReader(worker("throw Error('unreadable')"))
  expect(await bodyOf('pdf', 'example.pdf', bytes, failed)).toBeNull()
  const inspect = documentReader(worker(`
    import { parentPort, workerData } from 'node:worker_threads'
    parentPort.postMessage(JSON.stringify([Object.keys(process.env), process.execArgv, Buffer.from(workerData.data).toString()]))
  `))
  expect(JSON.parse(await inspect('example.pdf', bytes))).toEqual([['TUCANO_LOCALE'], [], 'example'])
})

it('gives the isolated worker only the URL and where it may go, and returns only the page title and text', async () => {
  const read = linkReader(worker(`
    import { parentPort, workerData } from 'node:worker_threads'
    const text = JSON.stringify([workerData, Object.keys(process.env), process.execArgv])
    parentPort.postMessage({ title: 'Example', text, details: 'internal' })
  `))
  const url = 'https://example.com/page?q=1'
  expect(await read(url, ANY_DESTINATION)).toEqual({ title: 'Example', text: JSON.stringify([{ url, destinations: ANY_DESTINATION }, ['TUCANO_LOCALE'], []]) })
})

it('discards failed or malformed link results without forwarding worker errors', async () => {
  const url = 'https://example.com/'
  const reply = (value: unknown) => worker(`
    import { parentPort } from 'node:worker_threads'
    parentPort.postMessage(${JSON.stringify(value)})
  `)
  for (const entry of [
    'invalid-worker-path', worker("throw Error('internal')"), worker('process.exit(1)'),
    reply('file text'), reply({ title: 'Example' }), reply({ title: 42, text: 'body' }), reply({ title: 'Example', text: 42 })
  ]) {
    expect(await linkReader(entry)(url, ANY_DESTINATION)).toBeUndefined()
  }
  expect(await documentReader(reply({ title: 'Example', text: 'body' }))('example.pdf', bytes)).toBe('')
})

const replying = (value: unknown) => linkReader(worker(`
  import { parentPort } from 'node:worker_threads'
  parentPort.postMessage(${JSON.stringify(value)})
`))

test('says where the page reader was stopped, and nothing else of it', async () => {
  const url = 'https://example.com/'
  const stopped = replying({ blocked: 'other.example', details: 'internal' })
  await expect(stopped(url, ANY_DESTINATION)).resolves.toStrictEqual({ blocked: 'other.example' })
  await expect(replying({ blocked: 42 })(url, ANY_DESTINATION)).resolves.toBeUndefined()
})

test('stops reading a page nobody waits for any more, and makes room for the next', async () => {
  const stalled = linkReader(worker('setInterval(() => {}, 1000)'), 60_000)
  const url = 'https://example.com/'
  const ended = new AbortController()
  const pending = [stalled(url, ANY_DESTINATION, ended.signal), stalled(url, ANY_DESTINATION, ended.signal)]
  await expect(stalled(url, ANY_DESTINATION)).rejects.toBeInstanceOf(Refusal)
  ended.abort()
  await expect(Promise.all(pending)).resolves.toStrictEqual([undefined, undefined])
  await expect(stalled(url, ANY_DESTINATION, ended.signal)).resolves.toBeUndefined()
})

it('limits each link reader to two workers and frees their slots after a timeout', async () => {
  const stalled = linkReader(worker('setInterval(() => {}, 1000)'), 100)
  const other = linkReader(worker(`
    import { parentPort } from 'node:worker_threads'
    parentPort.postMessage({ title: 'Example', text: 'Body' })
  `))
  const url = 'https://example.com/'
  const pending = [stalled(url, ANY_DESTINATION), stalled(url, ANY_DESTINATION)]
  await expect(stalled(url, ANY_DESTINATION)).rejects.toBeInstanceOf(Refusal)
  expect(await other(url, ANY_DESTINATION)).toEqual({ title: 'Example', text: 'Body' })
  expect(await Promise.all(pending)).toEqual([undefined, undefined])
  expect(await stalled(url, ANY_DESTINATION)).toBeUndefined()
})
