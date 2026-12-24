// A person's pictures and files on PostgreSQL, at /artifact/<id>/<name>: the address the page already uses for
// attachments (artifactUrl, src/shared/types.ts), shown or, with ?download, saved under their own name. Only for a
// signed-in person who reads the attachment's message now, asked of the database on every request
// (PostgresChat.attachmentFile), so taking someone out of a channel or removing them counts from its commit. Anyone
// else, and a name that isn't the attachment's, gets the same 404 as for one that isn't there. Nothing is cached, no
// address works without the person's own sign-in, and nothing is ever served as a page: pictures and PDFs as
// themselves, text as plain text, anything else only saved, all under a CSP sandbox with nosniff.
import type { IncomingMessage, ServerResponse } from 'node:http'
import { servedAs } from '../core/postgres/attachments'
import type { PostgresChat } from '../core/postgres/chat'
import type { AttachmentDetails } from '../core/postgres/history'
import type { Person } from '../shared/types'
import { attachment, BASE_HEADERS, decodedPath } from './guard'

const ATTACHMENT = /^\/artifact\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/([^/]+)$/

const INLINE_CSP = "sandbox; default-src 'none'; img-src 'self'; style-src 'unsafe-inline'; frame-ancestors 'self'"
const SAVE_CSP = "sandbox; default-src 'none'"

export const isAttachmentPath = (path: string): boolean => ATTACHMENT.test(path)

// A signed-in person's request for an attachment (isAttachmentPath). `still`: whether whoever asked still has access once
// the file was read. `fail`: what to do with a database failure.
export function serveAttachment(chat: Pick<PostgresChat, 'attachmentDetails' | 'attachmentFile'>, req: IncomingMessage, res: ServerResponse, url: URL, person: Person, still: () => boolean, fail: (error: unknown) => void): void {
  const notFound = (): void => void (!res.headersSent && res.writeHead(404, { ...BASE_HEADERS, 'cache-control': 'no-store' }).end())
  if (req.method !== 'GET' && req.method !== 'HEAD') return void res.writeHead(405, BASE_HEADERS).end()
  // Asked from another site (a link or a picture there): nothing, whatever the cookie says.
  if (req.headers['sec-fetch-site'] === 'cross-site') return notFound()
  const m = ATTACHMENT.exec(url.pathname)
  const name = m ? decodedPath(m[2]!) : undefined
  if (!m || name === undefined) return notFound()
  const id = m[1]!
  const found: Promise<(AttachmentDetails & { data?: Buffer }) | undefined> = req.method === 'HEAD' ? chat.attachmentDetails(person, id) : chat.attachmentFile(person, id)
  found.then(
    (file) => {
      if (!still()) return void res.writeHead(401, BASE_HEADERS).end()
      if (!file || file.name !== name) return notFound()
      const as = servedAs(file, url.searchParams.has('download'))
      res.writeHead(200, {
        ...BASE_HEADERS,
        'content-type': as.type,
        'content-length': String(file.size),
        'content-disposition': as.inline ? attachment(file.name).replace(/^attachment/, 'inline') : attachment(file.name),
        'content-security-policy': as.inline ? INLINE_CSP : SAVE_CSP,
        'cache-control': 'private, no-store',
        'cross-origin-resource-policy': 'same-origin'
      })
      res.end(file.data)
    },
    (error: unknown) => {
      fail(error)
      if (!res.headersSent) res.writeHead(503, { ...BASE_HEADERS, 'retry-after': '5' }).end()
    }
  )
}
