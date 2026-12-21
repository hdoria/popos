// One file or link. The server always uses extractLink's default safeFetch.
import { parentPort, workerData } from 'node:worker_threads'
import { extractFile, extractLink } from '../core/wiki-extract'
import type { ReadRequest } from './document-reader'

async function read(request: ReadRequest) {
  if ('url' in request) return extractLink(request.url)
  const { name, data } = request
  return extractFile(name, Buffer.from(data.buffer, data.byteOffset, data.byteLength))
}

void read(workerData).then(
  (result) => parentPort!.postMessage(result),
  () => parentPort!.postMessage(undefined)
)
