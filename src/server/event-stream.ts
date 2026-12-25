// A page's event stream (GET /events). Its first answer is the whole workspace (the snapshot), several
// megabytes of JSON on a big one, and every time a page comes back after a sleep it asks for it again:
// as is, a slow connection waits minutes on a black page. Compressed (gzip, flushed at each event so
// nothing waits in the compressor), it's about a quarter of that.
//
// Only for a page (a browser, the desktop app's server window): the phone apps read this stream with
// their own code (tucano-ios Link.swift, Link.kt), which is left exactly as it was.
import { constants, createGzip } from 'node:zlib'
import type { ServerResponse } from 'node:http'
import { accepts } from './app-files'
import { outbox } from './outbox'

// `ready`: called once, when the text is ready to leave (compressed and in the line's queue, outbox.ts) or the line
// closed before that. It never waits for the page to take a byte. `unsent`: the bytes still in that queue.
export type EventStream = { write: (text: string, ready?: () => void) => void; end: () => void; compressed: boolean; unsent: () => number }

export const isPage = (userAgent: string | undefined): boolean => /\bMozilla\//.test(userAgent ?? '')

// `o`: who is told each change in the line's unsent bytes, and how long a line may keep some without any leaving.
export function openEventStream(res: ServerResponse, req: { acceptEncoding?: string; userAgent?: string }, headers: Record<string, string>, o: { count?: (bytes: number) => void; stallMs?: () => number } = {}): EventStream {
  // Gone while signing in was being checked: nothing to open, and no compressor left behind.
  if (res.destroyed || res.closed) return { compressed: false, write: (_text, ready) => ready?.(), end: () => {}, unsent: () => 0 }
  const out = outbox(res, o)
  const gzip = isPage(req.userAgent) && accepts(req.acceptEncoding, 'gzip')
  if (!gzip) {
    res.writeHead(200, headers).flushHeaders()
    return {
      compressed: false,
      // As bytes, which is what is counted: a string of the same text can take several times as much.
      write: (text, ready) => {
        out.push(Buffer.from(text))
        ready?.()
      },
      end: out.end,
      unsent: out.unsent
    }
  }
  // Sent now, not with the first bytes the compressor lets out: the page knows at once the line is up.
  res.writeHead(200, { ...headers, 'content-encoding': 'gzip', vary: 'accept-encoding' }).flushHeaders()
  // Z_SYNC_FLUSH on every write: each event leaves at once, whole, as it would uncompressed.
  const z = createGzip({ level: 6, flush: constants.Z_SYNC_FLUSH })
  z.on('error', () => res.destroy())
  // Into the line's own queue, never straight to the socket: piped there, a page that takes nothing would stop the
  // compressor in the middle of a large answer, and whoever wrote it would wait on that page.
  z.on('data', (bytes: Buffer) => {
    out.push(bytes)
  })
  z.on('end', out.end)
  let ended = false
  // Who still waits to hear that what they wrote is ready. A compressor that is destroyed drops the callback of the
  // write it was in the middle of, so they are told when the line closes too, each of them once.
  const leaving = new Set<() => void>()
  res.on('close', () => {
    ended = true
    z.destroy()
    for (const left of leaving) {
      left()
    }
  })
  return {
    compressed: true,
    write: (text, ready) => {
      if (ended || z.destroyed) {
        ready?.()
        return
      }
      if (!ready) {
        z.write(text)
        return
      }
      const left = (): void => {
        if (leaving.delete(left)) {
          ready()
        }
      }
      leaving.add(left)
      z.write(text, left)
    },
    end: () => {
      if (ended) return
      ended = true
      z.end()
    },
    unsent: out.unsent
  }
}
