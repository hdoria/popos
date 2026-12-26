// The rules of Documentos on PostgreSQL with no database (docs/postgres-documents.md): the limits, what a name may be,
// what a file is, the text kept of it for reading and search, and how the server hands it back. PostgresDocuments
// (documents.ts) writes only what these rules accept; the server's /doc route (src/server/postgres-documents.ts)
// serves it with servedDoc.
//
// What a file is comes from its name's extension (docKind, src/shared/docs.ts) and must agree with its bytes: a
// picture starts as a PNG, JPEG, GIF or WebP does, a PDF as a PDF, a Word or Excel file as a zip, and a text, CSV,
// Markdown or web page is UTF-8 without NUL. Anything else is refused before it is kept. A name has no path, no
// control characters and no leading dot, so it is safe as a download's name and never names a place on a disk.
import { createHash } from 'node:crypto'
import { L } from '../../shared/lang'
import { docKind, type DocKind, MAX_DOC_NAME, MAX_FOLDER_DEPTH, MAX_SERVER_DOC_BYTES } from '../../shared/docs'
import { Refusal } from './refusal'

export const DOC_LIMITS = {
  bytes: MAX_SERVER_DOC_BYTES, // one file, decoded: its base64 fits a call's body (RPC_MAX_BODY, src/server/rpc-body.ts)
  totalBytes: 512 * 1024 * 1024, // all of one person's files, the trashed ones included
  files: 1_000, // one person's files, the trashed ones included
  folders: 200, // one person's folders, their personal one included
  teamFiles: 10_000, // the team's files, the trashed ones included
  teamBytes: 4 * 1024 * 1024 * 1024, // all of the team's files, the trashed ones included
  teamFolders: 2_000, // the team's folders
  grants: 200, // people named on one folder's access
  depth: MAX_FOLDER_DEPTH, // folders inside folders, under the personal one or a team folder at the top
  name: MAX_DOC_NAME, // characters of a file's or a folder's name
  rule: 5_000, // characters of what a folder is for
  summary: 2_000, // characters of a file's summary
  text: 400_000, // characters of text kept of one file
  id: 200, // characters of an id a page names
  query: 200, // characters of a search
  hits: 20 // files one search returns
} as const

// A refusal in words the page shows.
export const refuse = (message: string): never => {
  throw new Refusal(message)
}
export const invalid = (): never => refuse(L('core.postgresTasks.invalid'))
// Said to whoever still waited for something to be read when the server stopped (PostgresMethod's `stopped`).
export function refuseIfStopped(stopped: AbortSignal | undefined, words: string): void {
  if (stopped?.aborted === true) {
    refuse(words)
  }
}
export const docGone = (): never => refuse(L('core.docsCore.thatDocumentDoesntExistOr'))
export const folderGone = (): never => refuse(L('core.docsCore.thatFolderDoesntExistOrYou'))
export const unsupportedHere = (): never => refuse(L('core.postgresTasks.unsupported'))
export const notAKind = (): never => refuse(L('core.docsCore.thatKindOfFileDoesntFitIn'))
export const notAllowed = (): never => refuse(L('core.postgresTasks.notAllowed'))
export const onlyAdmin = (): never => refuse(L('core.docs.onlyTheOwnerOrAnAdminCan'))
export const notShared = (): never => refuse(L('core.docs.personalFolderCannotBeShared'))

// An id a page names: a short string, or nothing that could be anyone's.
export const idOf = (v: unknown): string | undefined => (typeof v === 'string' && v.length > 0 && v.length <= DOC_LIMITS.id ? v : undefined)

// The first `chars` characters of a text, whole characters only.
const cut = (s: string, chars: number): string => [...s].slice(0, chars).join('')

// A folder's or a file's name without its extension as kept: one way of writing its letters (NFC), no path separators,
// no characters a file system or a header can't take, single spaces, no leading or trailing dots, at most `max`
// characters. Empty when nothing is left.
export function cleanName(name: string, max: number = DOC_LIMITS.name): string {
  return cut(
    name
      .normalize('NFC')
      .replace(/\s+/g, ' ')
      .replace(/[\\/:*?"<>|\u0000-\u001f\u007f]/g, '-')
      .replace(/^[.\s]+/, '')
      .replace(/[.\s]+$/, ''),
    max
  ).trim()
}

// A name's extension: letters and digits after its last dot, never all of it.
const extOf = (name: string): string => {
  const m = /\.[\p{L}\p{N}]{1,11}$/u.exec(name)
  return m && m.index > 0 ? m[0] : ''
}

// A file's name as kept: cleaned, its extension kept apart so a long name never eats it. Empty when nothing is left.
export function cleanFileName(name: string): string {
  const ext = extOf(name.normalize('NFC'))
  const base = cleanName(ext ? name.normalize('NFC').slice(0, -ext.length) : name, DOC_LIMITS.name - [...ext].length)
  return base ? `${base}${ext}` : ''
}

// `name`, then `name (2)`, `name (3)`… until `taken` says no. Never longer than a name may be.
export async function uniqueName(name: string, taken: (candidate: string) => Promise<boolean>, tries = 50): Promise<string> {
  if (!(await taken(name))) return name
  const ext = extOf(name)
  const base = ext ? name.slice(0, -ext.length) : name
  for (let n = 2; n <= tries; n++) {
    const suffix = ` (${n})${ext}`
    const next = `${cut(base, DOC_LIMITS.name - [...suffix].length).trim()}${suffix}`
    if (!(await taken(next))) return next
  }
  return refuse(L('core.postgresDocuments.nameTaken'))
}

// A folder's rule or a file's summary as kept: no control characters but newlines, trimmed, at most `max`.
export const cleanText = (s: string, max: number): string => cut(s.replace(/[\u0000-\u0009\u000b-\u001f\u007f]/g, '').trim(), max)

const IMAGES: { mime: string; head: number[]; at?: number }[] = [
  { mime: 'image/png', head: [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] },
  { mime: 'image/jpeg', head: [0xff, 0xd8, 0xff] },
  { mime: 'image/gif', head: [0x47, 0x49, 0x46, 0x38] },
  { mime: 'image/webp', head: [0x57, 0x45, 0x42, 0x50], at: 8 }
]
const TEXT_PLAIN = 'text/plain; charset=utf-8'
const OCTETS = 'application/octet-stream'
const TEXTUAL = new Set<DocKind>(['text', 'markdown', 'csv', 'html'])

export function isUtf8Text(bytes: Uint8Array): boolean {
  if (bytes.includes(0)) return false
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(bytes)
    return true
  } catch {
    return false
  }
}

// What a file is, by its name and its bytes, and the type it is kept with; a refusal when they don't agree or
// Documentos doesn't take it.
export function fileKind(name: string, bytes: Buffer): { kind: DocKind; mime: string } {
  const kind = docKind(name) ?? notAKind()
  if (kind === 'image') {
    const picture = IMAGES.find((i) => i.head.every((b, k) => bytes[(i.at ?? 0) + k] === b) && (i.mime !== 'image/webp' || bytes.subarray(0, 4).toString('latin1') === 'RIFF'))
    return picture ? { kind, mime: picture.mime } : notAKind()
  }
  if (kind === 'pdf') return bytes.subarray(0, 5).toString('latin1') === '%PDF-' ? { kind, mime: 'application/pdf' } : notAKind()
  if (kind === 'docx' || kind === 'xlsx') return bytes.length >= 4 && bytes.readUInt32LE(0) === 0x04034b50 ? { kind, mime: OCTETS } : notAKind()
  if (TEXTUAL.has(kind)) return isUtf8Text(bytes) ? { kind, mime: TEXT_PLAIN } : notAKind()
  return notAKind()
}

// A web page's words, read once from start to end: scripts and styles go whole (a block that never ends takes the
// rest with it), then every tag. A tag never reads past the next "<", so no input makes this slow.
export function htmlText(html: string): string {
  const lower = html.toLowerCase()
  let out = ''
  let at = 0
  for (;;) {
    const s = lower.indexOf('<script', at)
    const t = lower.indexOf('<style', at)
    const open = s < 0 ? t : t < 0 ? s : Math.min(s, t)
    if (open < 0) break
    out += `${html.slice(at, open)} `
    const close = lower.indexOf(open === s ? '</script' : '</style', open)
    if (close < 0) return words(out)
    const end = lower.indexOf('>', close)
    if (end < 0) return words(out)
    at = end + 1
  }
  return words(out + html.slice(at))
}
const words = (h: string): string =>
  h
    .replace(/<[^<>]*>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, '&')
    .replace(/\s+/g, ' ')
    .trim()

// Reads the words of a PDF, Word or Excel file (src/server/document-reader.ts). `stopped`: aborted when the server
// stops, and then a file that waits or is being opened is let go of at once, with no words.
export type Extract = (name: string, data: Buffer, stopped?: AbortSignal) => Promise<string>

// The text a file shows and is found by, cut to DOC_LIMITS.text: as written for text, Markdown and CSV, the words of a
// web page, and for PDF, Word and Excel what `extract` reads of them (null when it can't). Pictures have none.
export async function bodyOf(kind: DocKind, name: string, data: Buffer, extract: Extract, stopped?: AbortSignal): Promise<string | null> {
  if (kind === 'image') return null
  if (kind === 'text' || kind === 'markdown' || kind === 'csv') return cut(data.toString('utf8'), DOC_LIMITS.text)
  if (kind === 'html') return cut(htmlText(data.toString('utf8')), DOC_LIMITS.text)
  const cutShort = L('core.postgresDocuments.fileCutShort')
  refuseIfStopped(stopped, cutShort)
  let text = ''
  try {
    text = cut((await extract(name, data, stopped)).replace(/\u0000/g, ''), DOC_LIMITS.text)
  } catch (error) {
    if (error instanceof Refusal) throw error
  }
  // One that can't be read is kept without text. One the server's stop cut short is not kept, and one it had read is.
  if (text === '') {
    refuseIfStopped(stopped, cutShort)
  }
  return text || null
}

// The first words of a text, on one line, as a file's summary when no one wrote one.
export const summaryOf = (text: string): string =>
  cut(
    text
      .replace(/^#+\s*/gm, '')
      .replace(/[|*_`>]+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim(),
    140
  )

export const sha256 = (data: Buffer): string => createHash('sha256').update(data).digest('hex')

// The bytes of a base64 text a page sent, or a refusal: past the limit (counted on the text, before anything is
// decoded), not base64, or empty.
export function decodeUpload(data: unknown): Buffer {
  if (typeof data !== 'string') return invalid()
  if (data.length > Math.ceil(DOC_LIMITS.bytes / 3) * 4) return refuse(L('core.docsCore.fileIsOverMaxdocbytesMb', { maxDocBytes: DOC_LIMITS.bytes / 1024 / 1024 }))
  if (!data || data.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(data)) return notAKind()
  const bytes = Buffer.from(data, 'base64')
  if (bytes.length === 0) return notAKind()
  if (bytes.length > DOC_LIMITS.bytes) return refuse(L('core.docsCore.fileIsOverMaxdocbytesMb', { maxDocBytes: DOC_LIMITS.bytes / 1024 / 1024 }))
  return bytes
}

// The words of a search, each to be found in a file's name or text; none for a search with nothing in it.
export function searchWords(q: unknown): string[] {
  if (typeof q !== 'string') return []
  return [...new Set(cut(q.normalize('NFC'), DOC_LIMITS.query).toLowerCase().split(/\s+/).filter(Boolean))].slice(0, 8)
}

// How the server hands a file back: shown in the page (a picture, a PDF, text, always as plain text, a web page
// included), or only saved (Word, Excel, or whenever the page asks to save). Nothing is ever served as a page.
export function servedDoc(d: { kind: DocKind; mime: string }, download: boolean): { type: string; inline: boolean } {
  if (download || d.kind === 'docx' || d.kind === 'xlsx') return { type: OCTETS, inline: false }
  if (TEXTUAL.has(d.kind)) return { type: TEXT_PLAIN, inline: true }
  return { type: d.mime, inline: true }
}
