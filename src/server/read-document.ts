// One file or link. The server uses the public page reader's guarded fetch.
import { parentPort, workerData } from 'node:worker_threads'
import { DestinationError, safeFetch } from '../core/safe-fetch'
import { extractFile, extractPublicPage } from '../core/wiki-extract'
import type { ReadRequest } from './document-reader'

async function read(request: ReadRequest) {
  if ('url' in request) {
    const { url, destinations } = request
    try {
      return await extractPublicPage(url, safeFetch({ standardPortsOnly: true, destinations }))
    } catch (error) {
      if (error instanceof DestinationError) {
        return { blocked: error.place }
      }
      throw error
    }
  }
  const { name, data } = request
  return extractFile(name, Buffer.from(data.buffer, data.byteOffset, data.byteLength))
}

void read(workerData).then(
  (result) => parentPort!.postMessage(result),
  () => parentPort!.postMessage(undefined)
)
