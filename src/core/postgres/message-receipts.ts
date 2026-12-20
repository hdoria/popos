// The rule of a person's message sent again, with no database: a page names each send with an id of its own
// (clientId) and, having lost the answer, asks again with the same id. The second ask finds the receipt the first one
// left in its transaction (message-store.ts) and writes nothing. What the page sent is compared as a digest of its
// normalized content: text, thread, mode and attachments as they came. The same id with other content is a mistake of
// the page, refused rather than taken for the first message or written as a new one. A send without an id is written
// each time, as before.
import { createHash } from 'node:crypto'

// What a send carries, as the page's params bring it. Pictures and files go in as they came: only their digest is kept.
export interface SentContent {
  text: string
  threadId?: string
  mode?: string
  steerTo?: string
  images?: readonly unknown[]
  files?: readonly unknown[]
}

// A receipt as stored: the message it wrote (none once that message was deleted) and the digest of what was sent.
export interface Receipt {
  messageId: string | null
  contentHash: string
}

// An id of a page's own: 1 to 100 visible ASCII characters, no spaces. Anything else is refused, never cut or trimmed
// into another page's id.
export const CLIENT_ID = /^[\x21-\x7e]{1,100}$/
export const isClientId = (id: unknown): id is string => typeof id === 'string' && CLIENT_ID.test(id)

// The digest of a send: text with its line breaks and Unicode form made the same and its ends trimmed, so a page
// sending the same words again matches; the thread, mode and target as sent; each attachment by the digest of its
// JSON with sorted keys. 64 hexadecimal characters.
export function contentHash(p: SentContent): string {
  const text = p.text.replace(/\r\n?/g, '\n').normalize('NFC').trim()
  const parts = { text, threadId: p.threadId ?? '', mode: p.mode ?? '', steerTo: p.steerTo ?? '', images: (p.images ?? []).map(digest), files: (p.files ?? []).map(digest) }
  return digest(parts)
}

// What a send with an id does: write it (no receipt yet), answer with what the first one wrote, or refuse.
export type Resend = { kind: 'write' } | { kind: 'sent'; messageId: string | null } | { kind: 'conflict' }

export function resend(receipt: Receipt | undefined, hash: string): Resend {
  if (!receipt) return { kind: 'write' }
  return receipt.contentHash === hash ? { kind: 'sent', messageId: receipt.messageId } : { kind: 'conflict' }
}

function digest(value: unknown): string {
  return createHash('sha256').update(canonical(value)).digest('hex')
}

// JSON with each object's keys in order, so the same content gives the same text whatever order it came in.
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`
  if (value && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>).filter(([, v]) => v !== undefined)
    return `{${entries.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`).join(',')}}`
  }
  return JSON.stringify(value) ?? 'null'
}
