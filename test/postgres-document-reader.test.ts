import { expect, it } from 'vitest'
import { Refusal } from '../src/core/postgres/refusal'
import { bodyOf } from '../src/core/postgres/documents-rules'
import { documentReader } from '../src/server/document-reader'

const worker = (code: string) => new URL('data:text/javascript,' + encodeURIComponent(code))
const bytes = Buffer.from('example')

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
