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

// `written`: called once, when the text left for the page (compressed and handed to the socket) or the line closed
// before it could.
export type EventStream = { write: (text: string, written?: () => void) => void; end: () => void; compressed: boolean }

export const isPage = (userAgent: string | undefined): boolean => /\bMozilla\//.test(userAgent ?? '')

export function openEventStream(res: ServerResponse, req: { acceptEncoding?: string; userAgent?: string }, headers: Record<string, string>): EventStream {
  // Gone while signing in was being checked: nothing to open, and no compressor left behind.
  if (res.destroyed || res.closed) return { compressed: false, write: (_text, written) => written?.(), end: () => {} }
  const gzip = isPage(req.userAgent) && accepts(req.acceptEncoding, 'gzip')
  if (!gzip) {
    res.writeHead(200, headers).flushHeaders()
    return {
      compressed: false,
      write: (text, written) => void (!res.writableEnded && !res.destroyed ? res.write(text, () => written?.()) : written?.()),
      end: () => void (!res.writableEnded && res.end())
    }
  }
  // Sent now, not with the first bytes the compressor lets out: the page knows at once the line is up.
  res.writeHead(200, { ...headers, 'content-encoding': 'gzip', vary: 'accept-encoding' }).flushHeaders()
  // Z_SYNC_FLUSH on every write: each event leaves at once, whole, as it would uncompressed.
  const z = createGzip({ level: 6, flush: constants.Z_SYNC_FLUSH })
  z.on('error', () => res.destroy())
  z.pipe(res)
  let ended = false
  // Who still waits to hear that what they wrote left. A compressor that is destroyed drops the callback of the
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
    write: (text, written) => {
      if (ended || z.destroyed) {
        written?.()
        return
      }
      if (!written) {
        z.write(text)
        return
      }
      const left = (): void => {
        if (leaving.delete(left)) {
          written()
        }
      }
      leaving.add(left)
      z.write(text, left)
    },
    end: () => {
      if (ended) return
      ended = true
      z.end()
    }
  }
}
