import { foldText } from '../shared/fold-text'

// The words around what was found, on one line: a little before and after, with "…".
export function snippetOf(text: string, q: string, before = 50, after = 90): string {
  const flat = text.normalize('NFC').replace(/\s+/g, ' ').trim()
  const at = foldText(flat).indexOf(foldText(q))
  if (at < 0) return flat.slice(0, before + after)
  const start = Math.max(0, at - before)
  const end = Math.min(flat.length, at + q.length + after)
  return `${start > 0 ? '…' : ''}${flat.slice(start, end)}${end < flat.length ? '…' : ''}`
}
