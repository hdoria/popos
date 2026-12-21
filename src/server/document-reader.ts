// Heavy document parsing must not occupy the chat event loop or a database transaction.
// Each reader handles one file and sees neither the server's environment nor its startup arguments.
import { join } from 'node:path'
import { Worker } from 'node:worker_threads'
import { Refusal } from '../core/postgres/refusal'
import { L } from '../shared/lang'

export function documentReader(entry: string | URL = join(import.meta.dirname, 'read-document.js'), timeout = 20_000) {
  let active = 0
  return async (name: string, data: Buffer): Promise<string> => {
    if (active >= 2) throw new Refusal(L('core.postgresDocuments.readersBusy'))
    const reader = new Worker(entry, {
      workerData: { name, data },
      execArgv: [],
      env: { TUCANO_LOCALE: process.env['TUCANO_LOCALE'] ?? 'pt' },
      resourceLimits: { maxOldGenerationSizeMb: 192 },
      stdout: true,
      stderr: true
    })
    active++
    // Libraries can print warnings containing text from the file. Never forward them to the log.
    reader.stdout.resume()
    reader.stderr.resume()
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      return await new Promise<string>((resolve) => {
        const failed = (): void => resolve('')
        timer = setTimeout(failed, timeout)
        reader.once('error', failed)
        reader.once('exit', failed)
        reader.once('message', (text: unknown) => resolve(typeof text === 'string' ? text : ''))
      })
    } finally {
      clearTimeout(timer)
      try {
        await reader.terminate()
      } finally {
        active--
      }
    }
  }
}
