// The rule of a person's message sent again, with no database: a page names each send with an id of its own
// (clientId) and, having lost the answer, asks again with the same id. The second ask finds the receipt the first one
// left in its transaction (message-store.ts) and writes nothing. What the page sent is compared as a digest of its
// normalized content: text, thread, mode, validated attachments and whether they go to the agent. The same id with other content is a mistake of
// the page, refused rather than taken for the first message or written as a new one. A send without an id is written
// each time, as before.
import { createHash } from 'node:crypto'
import type { NewAttachment } from './attachments'

// The same validated fields reach storage and the receipt. Ignore generated attachment ids.
export interface SentContent {
  text: string
  threadId?: string
  mode?: string
  steerTo?: string
  attachments?: NewAttachment[]
  // Send the pictures and PDFs to the agent (src/shared/agent-files.ts).
  shareFiles?: boolean
  // And every other file, to its computer (docs/agent-computers.md).
  shareAnyFile?: boolean
  sharePersonalDocs?: boolean
  // Let the agent search the web for this answer (src/core/postgres/web-search.ts).
  searchWeb?: boolean
}

// A receipt as stored: the message it wrote (none once that message's row is gone) and the digest of what was sent (none
// once its author edited or deleted it: a digest of a short text gives it away to whoever tries them all).
export interface Receipt {
  messageId: string | null
  contentHash: string | null
}

// An id of a page's own: 1 to 100 visible ASCII characters, no spaces. Anything else is refused, never cut or trimmed
// into another page's id.
export const CLIENT_ID = /^[\x21-\x7e]{1,100}$/
export const isClientId = (id: unknown): id is string => typeof id === 'string' && CLIENT_ID.test(id)

// Fixed positions keep the encoding independent of JSON key order. Hash each bounded binary
// payload directly without serializing the upload or walking arbitrary fields in a client object.
export function contentHash(p: SentContent): string {
  const text = p.text.replace(/\r\n?/g, '\n').normalize('NFC').trim()
  const files = p.attachments?.map(({ name, kind, mime, data }) => [name, kind, mime, createHash('sha256').update(data).digest('hex')]) ?? []
  // Appended only when asked, so the digest of every send without it stays what earlier receipts hold.
  const fields = [text, p.threadId ?? '', p.mode ?? '', p.steerTo ?? '', files, ...(p.shareFiles ? ['share-files'] : []), ...(p.shareAnyFile === true ? ['share-any-file'] : []), ...(p.sharePersonalDocs ? ['share-personal-docs'] : []), ...(p.searchWeb === true ? ['search-web'] : [])]
  return createHash('sha256').update(JSON.stringify(fields)).digest('hex')
}

// How long a send is recognized when it is asked again. The page keeps the id of an unanswered send only while it is
// open or reloading, so asking again usually comes soon after. Past this the receipt goes (pruneReceipts,
// message-store.ts), and a page still open with that send pending writes it again.
export const RECEIPT_RETENTION_MS = 7 * 24 * 60 * 60_000

// What a send with an id does: write it (no receipt yet), answer with what the first one wrote, or refuse.
export type Resend = { kind: 'write' } | { kind: 'sent'; messageId: string | null } | { kind: 'conflict' }

export function resend(receipt: Receipt | undefined, hash: string): Resend {
  if (!receipt) return { kind: 'write' }
  return receipt.contentHash === null || receipt.contentHash === hash ? { kind: 'sent', messageId: receipt.messageId } : { kind: 'conflict' }
}
