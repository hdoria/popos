// Operations only touch a page's text. Its title and kind may be set on creation. An edit cannot
// rename a page via a different spelling, nor overwrite its metadata with pasted frontmatter.
import { L } from '../../shared/lang'
import type { WikiOp } from '../../shared/types'
import { cleanBody, cleanTitle, conflict, invalid, kindOf, pageKey, refuse, titleOf, WIKI_LIMITS } from './wiki-rules'

export interface PageBasis {
  title: string
  body: string
  hash: string
}
interface PlannedPage {
  title: string
  body: string
  kind?: string
  expectedHash: string
}

// PostgreSQL text and jsonb cannot store NUL or isolated UTF-16 surrogates.
export function textOf(value: unknown, max: number, empty = false): string {
  if (typeof value !== 'string' || value.length > max || /[\0\ud800-\udfff]/u.test(value) || (!empty && !value.trim())) return invalid()
  return value
}

// Check the whole package, both on proposal and again when reading stored JSON for approval.
// An absent replacement must never be interpreted as an instruction to delete the passage.
export function checkedOps(value: unknown): WikiOp[] {
  if (!Array.isArray(value) || !value.length || value.length > 32) return invalid()
  let size = 0
  const part = (s: unknown, empty = false): string => {
    const text = textOf(s, WIKI_LIMITS.body, empty)
    size += text.length
    if (size > WIKI_LIMITS.body) return invalid()
    return text
  }
  return Array.from(value, (item): WikiOp => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return invalid()
    const { op, page: raw, kind, section, text, old, new: next } = item
    const page = titleOf(textOf(raw, 200))
    if (op === 'replace') return { op, page, old: part(old), new: part(next, true) }
    if (op === 'create') return { op, page, text: part(text).trim(), ...(kind !== undefined ? { kind: kindOf(textOf(kind, 200)) } : {}) }
    if (op === 'append') return { op, page, text: part(text).trim(), ...(section !== undefined ? { section: titleOf(textOf(section, 200)) } : {}) }
    return invalid()
  })
}

function append(body: string, text: string, section?: string): string {
  if (!section) return `${body.trimEnd()}\n\n${text}\n`
  const lines = body.trimEnd().split('\n')
  const head = lines.findIndex((line) => /^#{1,6}\s/.test(line) && cleanTitle(line.replace(/^#+\s*/, '')).toLowerCase() === section.toLowerCase())
  if (head < 0) return `${body.trimEnd()}\n\n## ${section}\n${text}\n`
  const level = /^#+/.exec(lines[head]!)![0].length
  let end = head + 1
  while (end < lines.length) {
    const heading = /^(#{1,6})\s/.exec(lines[end]!)
    if (heading && heading[1]!.length <= level) break
    end++
  }
  while (end > head + 1 && !lines[end - 1]!.trim()) end--
  lines.splice(end, 0, text)
  return lines.join('\n') + '\n'
}

// Compute one write per canonical key in operation order. Nothing is saved until every operation fits.
export function planPages(ops: WikiOp[], current: Map<string, PageBasis>): Map<string, PlannedPage> {
  const pages = new Map<string, PlannedPage>()
  for (const op of ops) {
    const key = pageKey(op.page)
    const existing = current.get(key)
    const page = pages.get(key) ?? (existing && { title: existing.title, body: existing.body, expectedHash: existing.hash })
    if (op.op === 'create') {
      if (page) return refuse(L('core.wiki.theresAlreadyAPageCalled', { title: page.title }))
      pages.set(key, { title: op.page, body: cleanBody(op.text!), kind: op.kind, expectedHash: '' })
    } else {
      if (!page) return conflict()
      if (op.op === 'replace') {
        if (!page.body.includes(op.old!)) return refuse(L('core.wiki.passageToSwapIsNoLongerIn', { page: op.page }))
        // Keep $&, $' and other substitution patterns literal.
        page.body = cleanBody(page.body.replace(op.old!, () => op.new!))
      } else {
        page.body = cleanBody(append(page.body, op.text!, op.section))
      }
      pages.set(key, page)
    }
    if (pages.get(key)!.body.length > WIKI_LIMITS.body) return invalid()
  }
  for (const [key, page] of pages) if (page.body === current.get(key)?.body) pages.delete(key)
  if (!pages.size) return invalid()
  return pages
}

// A batch may build on an earlier approval within that same locked transaction. An intervening
// edit made outside the batch always stops the entire package.
export function matchesBase(base: Record<string, string | null>, keys: string[], current: Map<string, PageBasis>, batch?: Map<string, string | null>): boolean {
  return Object.keys(base).length === keys.length && keys.every((key) => {
    if (!Object.hasOwn(base, key)) return false
    const original = batch?.has(key) ? batch.get(key) : current.get(key)?.hash ?? null
    return base[key] === original
  })
}
