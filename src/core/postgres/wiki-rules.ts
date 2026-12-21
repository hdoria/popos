// The team wiki on PostgreSQL (docs/postgres-wiki.md): the checks and shapes that need no database. A title as the
// wiki keeps it, the key that tells one page from another, the links a body makes, its first line worth reading, a
// frontmatter block a body brings, search words folded for accents, a hit's snippet and the hash a save is checked
// against. The SQLite core (src/core/wiki.ts) keeps the same contract over Markdown files; these rules are written for
// rows, so nothing here reads or writes a file.
import { createHash } from 'node:crypto'
import { L, lang } from '../../shared/lang'
import { Refusal } from './refusal'

export const WIKI_LIMITS = {
  pages: 5000, // pages in one installation's wiki
  title: 120, // characters of a title (and 200 bytes)
  titleBytes: 200,
  kind: 60, // characters of a kind
  body: 1_000_000, // characters of a body, as the door takes it (LIMITS.wikiSave)
  metaKeys: 30, // keys a frontmatter block may bring along
  metaValue: 500, // characters of one of its values
  history: 100, // versions a page's history shows, newest first
  recent: 12, // the latest changes the overview shows
  log: 30, // lines of the log the overview shows
  hits: 20, // search hits
  words: 12 // words of a search
} as const

export const refuse = (message: string): never => {
  throw new Refusal(message)
}
export const invalid = (): never => refuse(L('core.postgresTasks.invalid'))
export const notAllowed = (): never => refuse(L('core.postgresTasks.notAllowed'))
export const conflict = (): never => refuse(L('core.wiki.thisPageChangedSinceItWas'))
export const versionGone = (): never => refuse(L('core.wiki.thatVersionNoLongerExists'))

// What file systems and links can't hold in a title, the same set the SQLite wiki turns into '-' for a file name.
const UNSAFE = /[\\/:*?"<>|\u0000-\u001f\u007f]/g
// Format characters, controls, variation selectors, the combining grapheme joiner and the blank letters some
// scripts have: nothing a reader can see.
const INVISIBLE = /[\p{Cf}\p{Cc}\u034f\u115f\u1160\u17b4\u17b5\u180b-\u180f\u2800\u3164\uffa0\ufe00-\ufe0f]|\udb40[\udd00-\uddef]/gu

// A title as the wiki keeps it: one way of writing its letters (NFC), nothing invisible, single spaces.
export const cleanTitle = (t: string): string => t.normalize('NFC').replace(/\s+/g, ' ').replace(INVISIBLE, '').trim()

// At most `chars` characters and `bytes` bytes, never cutting a character in two.
export function clip(s: string, chars: number = WIKI_LIMITS.title, bytes: number = WIKI_LIMITS.titleBytes): string {
  let out = [...s].slice(0, chars).join('')
  while (Buffer.byteLength(out) > bytes) out = [...out].slice(0, -1).join('')
  return out.trim()
}

// What tells one page from another, as the SQLite wiki's file name does: the clean title with what a file name
// can't hold made '-', no leading dots, case folded. " Title", "title", "A/b" for "A-b" and an NFD spelling are one
// page; every lookup, link and version goes by it.
export const pageKey = (title: string): string => clip(cleanTitle(title).replace(UNSAFE, '-').replace(/^\.+/, '').trim().toLowerCase().normalize('NFC')) || 'sem-titulo'

// A title the wiki takes, or the refusal that says why not.
export function titleOf(raw: string): string {
  const title = cleanTitle(raw)
  if (!title) refuse(L('core.wiki.pageNeedsATitle'))
  if ([...title].length > WIKI_LIMITS.title || Buffer.byteLength(title) > WIKI_LIMITS.titleBytes) refuse(L('core.wiki.titleTooLongUseUpTo120Characters'))
  return title
}

// A kind as a page keeps it, or nothing (the caller keeps the old one, or Other).
export const kindOf = (raw: string | undefined): string | undefined => (raw === undefined ? undefined : clip(cleanTitle(raw), WIKI_LIMITS.kind, WIKI_LIMITS.kind * 4) || undefined)
export const otherKind = (): string => L('core.wiki.other')

// A body as it is kept: one kind of line end, no trailing blank, one final newline.
export const cleanBody = (body: string): string => body.normalize('NFC').replace(/\r\n?/g, '\n').trimEnd() + '\n'

// [[Page]], [[Page|shown]], [[Page#section]] and [[Folder/Page.md]]: the titles a body links to, outside code, as
// written (the first spelling of each page). ![[foto.png]] is an attachment and fontes/ a source, neither a page.
export function linksIn(body: string): string[] {
  const text = body.replace(/```[\s\S]*?```/g, '').replace(/`[^`\n]*`/g, '')
  const out = new Map<string, string>()
  for (const m of text.matchAll(/(!?)\[\[([^\]|#\n]+)(?:#[^\]|\n]*)?(?:\|[^\]\n]*)?\]\]/g)) {
    const target = m[2]!.trim()
    if (target.startsWith('fontes/')) continue
    if (m[1] && /\.(?!md$)[a-z0-9]{2,5}$/i.test(target)) continue
    const name = cleanTitle(target.replace(/\.md$/i, '').split('/').pop()!)
    if (name && !out.has(pageKey(name))) out.set(pageKey(name), name)
  }
  return [...out.values()]
}

// The first line worth reading: what the list shows next to a title.
export function summaryOf(body: string): string {
  const line = body
    .split('\n')
    .map((l) => l.trim())
    .find((l) => l && !l.startsWith('#') && !l.startsWith('---') && !l.startsWith('|') && !l.startsWith('```'))
  if (!line) return ''
  const plain = line.replace(/^[-*>]\s+/, '').replace(/\[\[([^\]|]+)\|([^\]]+)\]\]/g, '$2').replace(/\[\[([^\]]+)\]\]/g, '$1').replace(/[*_`]/g, '')
  return plain.length > 140 ? `${plain.slice(0, 137).trimEnd()}…` : plain
}

// The keys of a page's own frontmatter the wiki writes itself (its kind, its dates), in either language.
const KIND_KEYS = ['tipo', 'type', 'kind']
const DATE_KEYS = ['criada', 'created', 'atualizada', 'updated']
export const frontKeys = (): { kind: string; created: string; updated: string } => (lang() === 'pt' ? { kind: 'tipo', created: 'criada', updated: 'atualizada' } : { kind: 'type', created: 'created', updated: 'updated' })

// A body that opens with a frontmatter block of its own (a note pasted from Obsidian): its kind, its other keys and
// the text after it. Only a block made of "key: value" lines, and "  - item" lines under one, counts, so a paragraph
// between two rules stays text. The dates are the wiki's, never the block's.
export function ownFront(body: string): { kind?: string; meta: Record<string, string>; body: string } | null {
  const text = body.replace(/^(?:[ \t]*\r?\n)+/, '')
  const m = /^---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(text)
  if (!m) return null
  const lines = m[1]!.split(/\r?\n/)
  const kv = /^([\wÀ-ɏ-]+):(?:\s+(.*)|\s*)$/
  if (!lines.some((l) => kv.test(l)) || !lines.every((l) => !l.trim() || kv.test(l) || /^\s+-\s/.test(l))) return null
  const all: Record<string, string> = {}
  let list: string | null = null
  for (const line of lines) {
    const item = /^\s+-\s+(.*)$/.exec(line)
    if (item) {
      if (list) all[list] = [all[list], unquote(item[1]!)].filter(Boolean).join(', ')
      continue
    }
    const pair = kv.exec(line)
    if (!pair) continue
    const key = pair[1]!.toLowerCase()
    const v = (pair[2] ?? '').trim()
    list = v ? null : key
    all[key] = v.startsWith('[') && v.endsWith(']') ? v.slice(1, -1).split(',').map(unquote).filter(Boolean).join(', ') : unquote(v)
  }
  const kind = KIND_KEYS.map((k) => all[k]).find(Boolean)
  const meta: Record<string, string> = {}
  for (const [k, v] of Object.entries(all)) {
    if (KIND_KEYS.includes(k) || DATE_KEYS.includes(k) || !v) continue
    if (Object.keys(meta).length >= WIKI_LIMITS.metaKeys) break
    meta[k] = [...v].slice(0, WIKI_LIMITS.metaValue).join('')
  }
  return { ...(kind ? { kind } : {}), meta, body: text.slice(m[0].length) }
}
const unquote = (s: string): string => s.trim().replace(/^["']|["']$/g, '').trim()

// The meta a page shows: the keys its body brought, then its kind and dates under the installation language's keys.
export function metaOf(extra: Record<string, string>, kind: string, createdAt: number, updatedAt: number): Record<string, string> {
  const keys = frontKeys()
  const day = (t: number): string => new Date(t).toISOString().slice(0, 10)
  return { ...extra, [keys.kind]: kind, [keys.created]: day(createdAt), [keys.updated]: day(updatedAt) }
}

// What a save made on an older copy is checked against: everything a person reads and changes of the page.
export function hashOf(p: { title: string; kind: string; meta: Record<string, string>; body: string }): string {
  const meta = Object.keys(p.meta)
    .sort()
    .map((k) => [k, p.meta[k]])
  return createHash('sha256').update(JSON.stringify([p.title, p.kind, meta, p.body])).digest('hex').slice(0, 16)
}

// A letter without its accents, case folded: "Orçamento" is found by "orcamento". One character in, one out, so a
// position in the folded text is the same position in the text.
const foldChar = (c: string): string => {
  const base = c.normalize('NFD').replace(/\p{M}+/gu, '')
  const lower = base.toLowerCase()
  return [...lower].length === 1 ? lower : c
}
export function fold(s: string): string {
  let out = ''
  for (const c of s.normalize('NFC')) out += foldChar(c)
  return out
}
// What a page is searched in: its title, then its text, folded.
export const foldedOf = (title: string, body: string): string => fold(`${title}\n${body}`)

// The words of a search, folded: letters and digits, two or more of them, at most WIKI_LIMITS.words.
export function searchWords(q: unknown): string[] {
  if (typeof q !== 'string') return invalid()
  return [
    ...new Set(
      fold(q.normalize('NFC'))
        .split(/[^\p{L}\p{N}]+/u)
        .filter((w) => [...w].length > 1)
    )
  ].slice(0, WIKI_LIMITS.words)
}

// A word for ILIKE/LIKE taken as written: % and _ match only themselves.
export const likeAnywhere = (w: string): string => `%${w.replace(/[\\%_]/g, (c) => `\\${c}`)}%`

// A hit's text: about 200 characters around the first word found in the body (or its first line), each word found
// marked **so**, as one plain line.
export function snippetOf(body: string, words: string[]): string {
  const chars = [...body]
  const folded = chars.map(foldChar)
  const flat = folded.join('')
  // Positions in characters, not code units.
  const at = (w: string): number => {
    const i = flat.indexOf(w)
    return i < 0 ? -1 : [...flat.slice(0, i)].length
  }
  const first = words.map(at).filter((i) => i >= 0).sort((a, b) => a - b)[0]
  const from = first === undefined ? 0 : Math.max(0, first - 60)
  const to = Math.min(chars.length, from + 200)
  const marks = new Array<boolean>(to - from).fill(false)
  const piece = folded.slice(from, to).join('')
  for (const w of words) {
    let i = piece.indexOf(w)
    while (i >= 0) {
      const start = [...piece.slice(0, i)].length
      for (let k = 0; k < [...w].length; k++) marks[start + k] = true
      i = piece.indexOf(w, i + w.length)
    }
  }
  let out = ''
  let open = false
  for (let k = 0; k < to - from; k++) {
    if (marks[k] !== open) (out += '**'), (open = marks[k]!)
    out += chars[from + k]
  }
  if (open) out += '**'
  const line = out
    .replace(/\[\[([^\]|]+)\|([^\]]+)\]\]/g, '$2')
    .replace(/\[\[([^\]]+)\]\]/g, '$1')
    .split('\n')
    .map((l) => l.replace(/^\s*(#+|[-*>]|\d+\.)\s+/, '').trim())
    .filter(Boolean)
    .join(' · ')
  return (from > 0 ? '…' : '') + line + (to < chars.length ? '…' : '')
}
