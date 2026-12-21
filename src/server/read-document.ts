// One PDF, Word document or spreadsheet. A file without readable text remains available for download.
import { parentPort, workerData } from 'node:worker_threads'
import { extractFile } from '../core/wiki-extract'

const { name, data } = workerData as { name: string; data: Uint8Array }
void extractFile(name, Buffer.from(data.buffer, data.byteOffset, data.byteLength)).then(
  (text) => parentPort!.postMessage(text),
  () => parentPort!.postMessage('')
)
