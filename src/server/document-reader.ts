// Each file or link is read in a process of its own (reader-process.ts), outside the chat event loop: what it holds may
// take all the memory a reader has, and only the reader ends with that. It inherits neither the server's environment nor
// its startup arguments.
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Reach } from '../core/postgres/page-reach'
import { ReadersBusy } from '../core/postgres/readers-busy'
import { Refusal } from '../core/postgres/refusal'
import type { LinkRead } from '../core/postgres/wiki-sources'
import type { DestinationRules } from '../shared/destinations'
import { L } from '../shared/lang'
import type { Give, Turns } from './opening-turns'
import { FETCHED, OPEN, READER_LIMITS } from './reader-process'

// Of all the readers here, links and files alike, where no server says otherwise.
const AT_ONCE = 2
// Characters kept of an answer. The reader already cuts the text shorter than this (wiki-extract.ts), but what it read
// may have been made to take it over.
const MOST = { title: 1000, text: 500_000 }
let reading = 0
const waiting: (() => void)[] = []
// Processes a server's readers have, or are about to: a page being downloaded, and what is read in its turn. For a
// moment a page counts as both, when its turn came.
let processes = 0

// What a reading waits on besides the other readers: a turn of the server's heavy work, which is the same turn an
// opening takes, and room in the server's memory (opening-room.ts). A page is downloaded before its turn, in a place
// of its own (`download`), so a slow site keeps nobody else waiting. `waitMs`: how long it waits for all of them
// before its person is told that the readers are busy.
export interface ReaderLeave {
  // `who`: the person whose page it is. Without one it counts as nobody else's.
  download: (who?: string) => Promise<Give>
  // `alone`: whether no other reader has a process now.
  room: (alone: boolean) => boolean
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

// What a server's readers wait on: `room`, one of the turns its openings take, and for a page first one of the places
// of `downloads`.
export const serverReadings = (openings: Turns, o: { downloads: Turns; room: ReaderLeave['room']; turnMs: number; waitMs: number }): ReaderLeave => {
  let nobodys = 0
  return {
    // Under their name, since the places go one at a time for each name and round between them: someone with many slow
    // links stands in line once, and holds up another person's by one of them at most.
    download: async (who) => {
      nobodys += who === undefined ? 1 : 0
      return await o.downloads.take(who ?? `(page ${nobodys})`, o.turnMs)
    },
    room: o.room,
    turn: async () => await openings.take(READING, o.turnMs),
    waitMs: o.waitMs
  }
}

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
async function turnBy(take: () => Promise<Give>, end: number, signal?: AbortSignal): Promise<Give | undefined> {
  const turn = take()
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

// Counts one more process until its turn is given back.
const withProcess = (give: Give): Give => {
  processes += 1
  let given = false
  return (unused) => {
    processes -= given ? 0 : 1
    given = true
    give(unused)
  }
}

// The server's leave to go on now, with a turn of `take`: what gives it back. Undefined: nobody waits any more.
// Refused with `busy` when there was no turn or no room until `end`. `own`: how many of the processes are its own.
async function admitted({ room: roomFor }: ReaderLeave, own: number, take: () => Promise<Give>, busy: () => Refusal, end: number, signal?: AbortSignal): Promise<Give | undefined> {
  const room = (): boolean => roomFor(processes === own)
  for (;;) {
    if (signal?.aborted === true) {
      return undefined
    }
    if (room()) {
      // oxlint-disable-next-line no-await-in-loop -- one try after another, until there is room when its turn comes
      const give = await turnBy(take, end, signal)
      if (give === undefined) {
        // Whoever left is told nothing: busy is for someone who still waits.
        if (leftBy(signal)) {
          return undefined
        }
        throw busy()
      }
      // Its turn may have come after the room went.
      if (room()) {
        // Counted in the same step as it was looked at, so no two are let in as the only one.
        return withProcess(give)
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

// What a reader is told.
export type ReadRequest = { name: string; data: Uint8Array } | { url: string; destinations: DestinationRules }
// What there is to read. A page's `reach` is asked when its place to be downloaded comes, and again when its turn to be
// opened does.
type Wanted = Extract<ReadRequest, { name: string }> | { url: string; reach: Reach }

// One reading, as the reader it is given to has it.
interface Reading {
  entry: string | URL
  signal?: AbortSignal | undefined
  timeout: number
  wanted: Wanted
  // The person whose link it is.
  who?: string | undefined
  // What its person is told when the readers are busy.
  words: string
}

// Its language, and the certificates the operator told Node to trust: a thread had the server's.
const HANDED = ['NODE_EXTRA_CA_CERTS', 'NODE_USE_SYSTEM_CA']
const readerEnv = (): NodeJS.ProcessEnv => ({
  TUCANO_LOCALE: process.env['TUCANO_LOCALE'] ?? 'pt',
  ...Object.fromEntries(HANDED.flatMap((name) => (process.env[name] === undefined ? [] : [[name, process.env[name]]])))
})

interface Reader {
  // Tells it something, and what it says next. Null or undefined: it ended, took longer than `ms`, or nobody waits any more.
  ask: (message: ReadRequest | typeof OPEN, ms: number) => Promise<unknown>
  end: () => Promise<void>
  // Aborted once it ended by itself, or never started.
  gone: AbortSignal
}

function startReader({ entry, signal }: Pick<Reading, 'entry' | 'signal'>): Reader {
  const { heapMb, youngMb } = READER_LIMITS
  const reader = spawn(process.execPath, [`--max-old-space-size=${heapMb}`, `--max-semi-space-size=${youngMb}`, entry instanceof URL ? fileURLToPath(entry) : entry], {
    env: readerEnv(),
    serialization: 'advanced',
    // Library warnings can contain document text or a private URL.
    stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    windowsHide: true
  })
  const gone = new AbortController()
  const left = (): void => {
    gone.abort()
  }
  // Any time, also between two questions and after the answer: one nobody listens to would end the server.
  reader.on('error', left)
  reader.once('exit', left)
  const ended = once(reader, 'exit').catch(() => null)
  return {
    ask: async (message, ms) => {
      if (leftBy(signal) || leftBy(gone.signal)) {
        return null
      }
      let timer: ReturnType<typeof setTimeout> | undefined
      let stop: (() => void) | undefined
      try {
        return await new Promise<unknown>((resolve) => {
          // What the reader says when nothing came of it.
          const failed = (): void => resolve(null)
          timer = setTimeout(failed, ms)
          stop = failed
          signal?.addEventListener('abort', failed, { once: true })
          reader.once('error', failed)
          reader.once('exit', failed)
          reader.once('message', resolve)
          reader.send(message, (error) => {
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
      }
    },
    end: async () => {
      // One that never started has nothing to wait for, and may not be killed: with no more files to open, Node would
      // send the signal to process 0, which is the server and all it started.
      if (reader.pid !== undefined) {
        reader.kill('SIGKILL')
        await ended
      }
    },
    gone: gone.signal
  }
}

// What its reader is told now: a page follows the team's list as it is at this moment, and not as it was when it was asked
// for. Undefined: it may not be read any more.
async function requestNow({ wanted }: Reading): Promise<ReadRequest | undefined> {
  if (!('url' in wanted)) {
    return wanted
  }
  const destinations = await wanted.reach()
  return destinations && { url: wanted.url, destinations }
}

// From beginning to end, for a reading that has its turn.
async function readWhole(r: Reading): Promise<unknown> {
  const request = await requestNow(r)
  if (request === undefined) {
    return undefined
  }
  const end = Date.now() + r.timeout
  const reader = startReader(r)
  try {
    const said = await reader.ask(request, r.timeout)
    return 'url' in request && said === FETCHED ? await reader.ask(OPEN, end - Date.now()) : said
  } finally {
    await reader.end()
  }
}

async function fileOnServer(asked: ReaderLeave, r: Reading): Promise<unknown> {
  const turn = await admitted(asked, 0, asked.turn, () => new ReadersBusy(r.words), Date.now() + asked.waitMs, r.signal)
  try {
    return turn === undefined ? undefined : await readWhole(r)
  } finally {
    turn?.()
  }
}

// A page takes its turn only to be opened, the part that takes memory. Until then its reader has a place among the
// downloads, which are few: each is a process that holds up to the largest page. Downloading and opening have
// `timeout` each, and the waits for the place and for the turn `waitMs` together. All of it takes no longer than one
// wait and one `timeout`.
async function pageOnServer(asked: ReaderLeave, r: Reading): Promise<unknown> {
  const began = Date.now()
  const last = began + asked.waitMs + r.timeout
  const place = await admitted(asked, 0, async () => await asked.download(r.who), () => new ReadersBusy(r.words), began + asked.waitMs, r.signal)
  if (place === undefined) {
    return undefined
  }
  const waited = Date.now() - began
  let reader: Reader | undefined
  let turn: Give | undefined
  try {
    const request = await requestNow(r)
    if (request === undefined) {
      return undefined
    }
    reader = startReader(r)
    const said = await reader.ask(request, r.timeout)
    if (said !== FETCHED) {
      return said
    }
    // Not ReadersBusy: the site was already asked for the page, and an agent may not ask it twice (web-use.ts). A reader
    // that ended meanwhile, as when the memory did, has no page any more and leaves the line and its place.
    const nobody = AbortSignal.any(r.signal === undefined ? [reader.gone] : [reader.gone, r.signal])
    turn = await admitted(asked, 1, asked.turn, () => new Refusal(r.words), Date.now() + asked.waitMs - waited, nobody)
    if (turn === undefined) {
      return undefined
    }
    // From here on it counts as a reading, and the next page may be downloaded.
    place()
    // Access may have gone while it was downloaded or waited, or its place left the team's list.
    return (await requestNow(r)) ? await reader.ask(OPEN, Math.min(r.timeout, last - Date.now())) : undefined
  } finally {
    // Its memory is free before anyone takes its turn or its place.
    await reader?.end()
    turn?.()
    place()
  }
}

function isolatedReader(entry: string | URL = join(import.meta.dirname, 'read-document.js'), timeout = 20_000) {
  // How many it has, by person where a server has them wait in line: a link that waits there holds nothing, so one
  // person's say nothing to another. All together otherwise: a file is held while it waits.
  const active = new Map<string, number>()
  return async (wanted: Wanted, signal?: AbortSignal, who?: string): Promise<unknown> => {
    const asked = { entry, signal, timeout, wanted, who, words: L('url' in wanted ? 'core.postgresWiki.linksBusy' : 'core.postgresDocuments.readersBusy') }
    const whose = leave !== undefined && 'url' in wanted ? who ?? '' : ''
    const others = active.get(whose) ?? 0
    if (others >= 2) throw new ReadersBusy(asked.words)
    active.set(whose, others + 1)
    try {
      if (leave === undefined) {
        return await inTurn(async () => await readWhole(asked), signal)
      }
      // The server's turns are the line here, one reading at a time.
      return await ('url' in wanted ? pageOnServer(leave, asked) : fileOnServer(leave, asked))
    } catch (error) {
      // Busy is said to whoever asked, like the other time it is.
      if (error instanceof Refusal) {
        throw error
      }
      // Starting or stopping the reader can also fail. Keep those details inside the server.
      return undefined
    } finally {
      const left = (active.get(whose) ?? 0) - 1
      if (left > 0) {
        active.set(whose, left)
      } else {
        active.delete(whose)
      }
    }
  }
}

export function documentReader(entry?: string | URL, timeout?: number) {
  const read = isolatedReader(entry, timeout)
  // `signal`: aborted when nobody waits for the file any more. It leaves the line, or its reader ends, and it has no words.
  return async (name: string, data: Buffer, signal?: AbortSignal): Promise<string> => {
    const text = await read({ name, data }, signal)
    return typeof text === 'string' ? text.slice(0, MOST.text) : ''
  }
}

const isWay = (led: unknown): led is string[] => Array.isArray(led) && led.every((origin) => typeof origin === 'string' && URL.canParse(origin))

export function linkReader(entry?: string | URL, timeout?: number) {
  const read = isolatedReader(entry, timeout)
  // `list`: what gives the team's list each time it counts, or one that never changes.
  return async (url: string, list: DestinationRules | Reach, signal?: AbortSignal, who?: string): Promise<LinkRead | undefined> => {
    const reach = typeof list === 'function' ? list : async () => await Promise.resolve(list)
    const page = await read({ url, reach }, signal, who)
    if (typeof page === 'object' && page !== null && 'blocked' in page && typeof page.blocked === 'string') {
      return { blocked: page.blocked }
    }
    if (!page || typeof page !== 'object' || !('title' in page) || !('text' in page)) return undefined
    const { title, text } = page
    // A page whose way can't be told is not a page: nobody could say whether the team still allows it.
    const led = 'led' in page ? page.led : []
    return typeof title === 'string' && typeof text === 'string' && isWay(led)
      ? { title: title.slice(0, MOST.title), text: text.slice(0, MOST.text), ...(led.length > 0 ? { led } : {}) }
      : undefined
  }
}
