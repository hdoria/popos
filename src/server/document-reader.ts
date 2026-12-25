// Each worker reads one file or link outside the chat event loop. It inherits neither
// the server's environment nor its startup arguments.
import { join } from 'node:path'
import { Worker } from 'node:worker_threads'
import { Refusal } from '../core/postgres/refusal'
import type { LinkRead } from '../core/postgres/wiki-sources'
import type { DestinationRules } from '../shared/destinations'
import { L } from '../shared/lang'

export type ReadRequest = { name: string; data: Uint8Array } | { url: string; destinations: DestinationRules }

export function documentReader(entry?: string | URL, timeout?: number) {
  const read = isolatedReader(entry, timeout)
  return async (name: string, data: Buffer): Promise<string> => {
    const text = await read({ name, data })
    return typeof text === 'string' ? text : ''
  }
}

export function linkReader(entry?: string | URL, timeout?: number) {
  const read = isolatedReader(entry, timeout)
  return async (url: string, destinations: DestinationRules, signal?: AbortSignal): Promise<LinkRead | undefined> => {
    const page = await read({ url, destinations }, signal)
    if (typeof page === 'object' && page !== null && 'blocked' in page && typeof page.blocked === 'string') {
      return { blocked: page.blocked }
    }
    if (!page || typeof page !== 'object' || !('title' in page) || !('text' in page)) return undefined
    const { title, text } = page
    return typeof title === 'string' && typeof text === 'string' ? { title, text } : undefined
  }
}

function isolatedReader(entry: string | URL = join(import.meta.dirname, 'read-document.js'), timeout = 20_000) {
  let active = 0
  return async (request: ReadRequest, signal?: AbortSignal): Promise<unknown> => {
    if (active >= 2) throw new Refusal(L('url' in request ? 'core.postgresWiki.linksBusy' : 'core.postgresDocuments.readersBusy'))
    active++
    try {
      return await readOnce(entry, request, timeout, signal)
    } catch {
      // Starting or stopping the worker can also fail. Keep those details inside the server.
      return undefined
    } finally {
      active--
    }
  }
}

// `signal`: nobody waits for it any more, so its worker stops there.
async function readOnce(entry: string | URL, workerData: ReadRequest, timeout: number, signal?: AbortSignal): Promise<unknown> {
  if (signal?.aborted === true) {
    return undefined
  }
  const reader = new Worker(entry, {
    workerData,
    execArgv: [],
    env: { TUCANO_LOCALE: process.env['TUCANO_LOCALE'] ?? 'pt' },
    resourceLimits: { maxOldGenerationSizeMb: 192 },
    stdout: true,
    stderr: true
  })
  let timer: ReturnType<typeof setTimeout> | undefined
  let stop: (() => void) | undefined
  try {
    // Library warnings can contain document text or a private URL.
    reader.stdout.resume()
    reader.stderr.resume()
    return await new Promise<unknown>((resolve) => {
      const failed = (): void => resolve(undefined)
      timer = setTimeout(failed, timeout)
      stop = failed
      signal?.addEventListener('abort', failed, { once: true })
      reader.once('error', failed)
      reader.once('messageerror', failed)
      reader.once('exit', failed)
      reader.once('message', resolve)
    })
  } finally {
    clearTimeout(timer)
    if (stop) {
      signal?.removeEventListener('abort', stop)
    }
    await reader.terminate()
  }
}
