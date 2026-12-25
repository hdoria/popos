// Each file or link is read in a process of its own (reader-process.ts), outside the chat event loop: what it holds may
// take all the memory a reader has, and only the reader ends with that. It inherits neither the server's environment nor
// its startup arguments.
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { ReadersBusy } from '../core/postgres/readers-busy'
import { Refusal } from '../core/postgres/refusal'
import type { LinkRead } from '../core/postgres/wiki-sources'
import type { DestinationRules } from '../shared/destinations'
import { L } from '../shared/lang'
import type { Give, Turns } from './opening-turns'
import { READER_LIMITS } from './reader-process'

// Of all the readers here, links and files alike: what these may hold together, the server's container can spare.
const AT_ONCE = 2
// Characters kept of an answer. The reader already cuts the text shorter than this (wiki-extract.ts), but what it read
// may have been made to take it over.
const MOST = { title: 1000, text: 500_000 }
let reading = 0
const waiting: (() => void)[] = []

// What a reading waits on besides the other readers: a turn of the server's heavy work, which is the same turn an
// opening takes, and room in the server's memory (opening-room.ts). `waitMs`: how long it waits for both before
// its person is told that the readers are busy.
export interface ReaderLeave {
  room: () => boolean
  turn: () => Promise<Give>
  waitMs: number
}
let leave: ReaderLeave | undefined
// The server that runs here says what its readers wait on. Without one they wait only on each other. Returns
// what takes it back, when the server stops.
export const readersWaitOn = (asked: ReaderLeave): (() => void) => {
  leave = asked
  return () => {
    if (leave === asked) {
      leave = undefined
    }
  }
}

// Every reading on a server takes its turn under this one name. The turns go one at a time for each name, so one
// reading at a time for the whole server. No person's id has this form.
const READING = '(reading)'

// What a server's readers wait on: `room`, and one of the turns its openings take.
export const serverReadings = (openings: Turns, o: { room: () => boolean; turnMs: number; waitMs: number }): ReaderLeave => ({
  room: o.room,
  turn: async () => await openings.take(READING, o.turnMs),
  waitMs: o.waitMs
})

const LOOK_MS = 250
const pause = async (ms: number): Promise<void> => {
  // oxlint-disable-next-line promise/avoid-new -- a timer is all it waits for
  await new Promise<void>((resolve) => {
    setTimeout(resolve, ms)
  })
}

// Nobody waits for this turn any more: given back unused, it goes to the next reading in line.
const givenBack = async (turn: Promise<Give>): Promise<void> => {
  const give = await turn
  give(true)
}

// Whether whoever asked for a reading left. Asked again after each wait.
const leftBy = (signal?: AbortSignal): boolean => signal?.aborted === true

// A turn, unless it takes longer than until `end`: then it is given back as soon as it comes.
async function turnBy(asked: ReaderLeave, end: number, signal?: AbortSignal): Promise<Give | undefined> {
  const turn = asked.turn()
  const late = Symbol('late')
  let left: (() => void) | undefined
  // oxlint-disable-next-line promise/avoid-new -- settled by an event: whoever asked for the reading left
  const gone = new Promise<symbol>((resolve) => {
    left = () => {
      resolve(late)
    }
    signal?.addEventListener('abort', left, { once: true })
  })
  try {
    const first = await Promise.race([turn, gone, pause(Math.max(0, end - Date.now())).then(() => late)])
    if (typeof first === 'function') {
      return first
    }
  } finally {
    if (left) {
      signal?.removeEventListener('abort', left)
    }
  }
  void givenBack(turn)
  return undefined
}

// The server's leave to read now: what gives its turn back. Undefined: nobody waits any more. Refused with `busy`
// when there was no turn or no room until `end`.
async function admitted(busy: () => Refusal, end: number, signal?: AbortSignal): Promise<Give | undefined> {
  const asked = leave
  if (asked === undefined) {
    return () => {
      // No server here: no turn to give back.
    }
  }
  for (;;) {
    if (signal?.aborted === true) {
      return undefined
    }
    if (asked.room()) {
      // oxlint-disable-next-line no-await-in-loop -- one try after another, until there is room when its turn comes
      const give = await turnBy(asked, end, signal)
      if (give === undefined) {
        // Whoever left is told nothing: busy is for someone who still waits.
        if (leftBy(signal)) {
          return undefined
        }
        throw busy()
      }
      // Its turn may have come after the room went.
      if (asked.room()) {
        return give
      }
      give()
    }
    if (Date.now() >= end) {
      throw busy()
    }
    // oxlint-disable-next-line no-await-in-loop -- as above
    await pause(LOOK_MS)
  }
}

// False: nobody waits for this reading any more, so it leaves the line.
async function called(signal?: AbortSignal): Promise<boolean> {
  if (signal?.aborted === true) {
    return false
  }
  // oxlint-disable-next-line promise/avoid-new -- whoever ends calls the one who waits
  return await new Promise<boolean>((resolve) => {
    const next = (): void => {
      signal?.removeEventListener('abort', left)
      resolve(true)
    }
    const left = (): void => {
      waiting.splice(waiting.indexOf(next), 1)
      resolve(false)
    }
    waiting.push(next)
    signal?.addEventListener('abort', left, { once: true })
  })
}

async function inTurn<T>(read: () => Promise<T>, signal?: AbortSignal): Promise<T | undefined> {
  if (reading < AT_ONCE) {
    reading += 1
  } else if (!(await called(signal))) {
    return undefined
  }
  try {
    return await read()
  } finally {
    // Whoever waits first takes this place.
    const first = waiting.shift()
    if (first === undefined) {
      reading -= 1
    } else {
      first()
    }
  }
}

export type ReadRequest = { name: string; data: Uint8Array } | { url: string; destinations: DestinationRules }

export function documentReader(entry?: string | URL, timeout?: number) {
  const read = isolatedReader(entry, timeout)
  return async (name: string, data: Buffer): Promise<string> => {
    const text = await read({ name, data })
    return typeof text === 'string' ? text.slice(0, MOST.text) : ''
  }
}

export function linkReader(entry?: string | URL, timeout?: number) {
  const read = isolatedReader(entry, timeout)
  return async (url: string, destinations: DestinationRules, signal?: AbortSignal, stands?: () => Promise<boolean>): Promise<LinkRead | undefined> => {
    const page = await read({ url, destinations }, signal, stands)
    if (typeof page === 'object' && page !== null && 'blocked' in page && typeof page.blocked === 'string') {
      return { blocked: page.blocked }
    }
    if (!page || typeof page !== 'object' || !('title' in page) || !('text' in page)) return undefined
    const { title, text } = page
    return typeof title === 'string' && typeof text === 'string' ? { title: title.slice(0, MOST.title), text: text.slice(0, MOST.text) } : undefined
  }
}

function isolatedReader(entry: string | URL = join(import.meta.dirname, 'read-document.js'), timeout = 20_000) {
  let active = 0
  // `stands`: whether it may still be read, asked when its turn comes.
  return async (request: ReadRequest, signal?: AbortSignal, stands?: () => Promise<boolean>): Promise<unknown> => {
    const busy = (): Refusal => new ReadersBusy(L('url' in request ? 'core.postgresWiki.linksBusy' : 'core.postgresDocuments.readersBusy'))
    if (active >= 2) throw busy()
    active++
    // Counted from when it was asked for, so the wait for the other readers is in it.
    const end = Date.now() + (leave?.waitMs ?? 0)
    try {
      return await inTurn(async () => {
        const give = await admitted(busy, end, signal)
        try {
          return give !== undefined && (stands === undefined || (await stands())) ? await readOnce(entry, request, timeout, signal) : undefined
        } finally {
          give?.()
        }
      }, signal)
    } catch (error) {
      // Busy is said to whoever asked, like the other time it is.
      if (error instanceof Refusal) {
        throw error
      }
      // Starting or stopping the reader can also fail. Keep those details inside the server.
      return undefined
    } finally {
      active--
    }
  }
}

// Its language, and the certificates the operator told Node to trust: a thread had the server's.
const HANDED = ['NODE_EXTRA_CA_CERTS', 'NODE_USE_SYSTEM_CA']
const readerEnv = (): NodeJS.ProcessEnv => ({
  TUCANO_LOCALE: process.env['TUCANO_LOCALE'] ?? 'pt',
  ...Object.fromEntries(HANDED.flatMap((name) => (process.env[name] === undefined ? [] : [[name, process.env[name]]])))
})

// `signal`: nobody waits for it any more, so its process ends there.
async function readOnce(entry: string | URL, request: ReadRequest, timeout: number, signal?: AbortSignal): Promise<unknown> {
  if (signal?.aborted === true) {
    return undefined
  }
  const { heapMb, youngMb } = READER_LIMITS
  const reader = spawn(process.execPath, [`--max-old-space-size=${heapMb}`, `--max-semi-space-size=${youngMb}`, entry instanceof URL ? fileURLToPath(entry) : entry], {
    env: readerEnv(),
    serialization: 'advanced',
    // Library warnings can contain document text or a private URL.
    stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    windowsHide: true
  })
  const ended = once(reader, 'exit').catch(() => null)
  let timer: ReturnType<typeof setTimeout> | undefined
  let stop: (() => void) | undefined
  try {
    return await new Promise<unknown>((resolve) => {
      const failed = (): void => resolve(undefined)
      timer = setTimeout(failed, timeout)
      stop = failed
      signal?.addEventListener('abort', failed, { once: true })
      // Any time, also after the answer: one nobody listens to would end the server.
      reader.on('error', failed)
      reader.once('exit', failed)
      reader.once('message', resolve)
      reader.send(request, (error) => {
        if (error) {
          failed()
        }
      })
    })
  } finally {
    clearTimeout(timer)
    if (stop) {
      signal?.removeEventListener('abort', stop)
    }
    // One that never started has nothing to wait for, and may not be killed: with no more files to open, Node would send
    // the signal to process 0, which is the server and all it started.
    if (reader.pid !== undefined) {
      reader.kill('SIGKILL')
      await ended
    }
  }
}
