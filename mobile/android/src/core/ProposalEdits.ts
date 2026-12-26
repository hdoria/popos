import { type JSON, at, obj, str } from './Models'
import type { ToolProposal } from './Proposals'

// The words of a proposal, changed by whoever asked before approving it (src/shared/proposal-edits.ts). Only where the
// server says it takes them. It keeps exactly what it is sent or refuses, so the text is tidied here first and the card
// shows it so.

export interface EditableText {
  /** Its place in the proposal, as the server names it. */
  readonly at: string
  readonly kind: 'name' | 'topic' | 'title' | 'details' | 'argument'
  /** Of a call's argument: the names that lead to it. They are the agent's. */
  readonly label: string
  readonly text: string
  readonly max: number
  readonly optional: boolean
  readonly lines: boolean
}
/** Words by their place. */
export type OwnTexts = Readonly<Record<string, string>>

const MAX = { name: 80, topic: 200, title: 300, details: 8000, argument: 8000 }
/** A call with more texts is approved or refused as it is. */
const MOST = 30

/** What nobody sees in a text (Unicode's controls, formats and ignorables). In ranges: not every engine has the classes. */
const HIDDEN: readonly (readonly [number, number])[] = [
  [0x0, 0x1f], [0x7f, 0x9f], [0xad, 0xad], [0x34f, 0x34f], [0x600, 0x605], [0x61c, 0x61c], [0x6dd, 0x6dd], [0x70f, 0x70f], [0x890, 0x891], [0x8e2, 0x8e2],
  [0x115f, 0x1160], [0x17b4, 0x17b5], [0x180b, 0x180f], [0x200b, 0x200f], [0x2028, 0x202e], [0x2060, 0x206f], [0x2800, 0x2800], [0x3164, 0x3164],
  [0xfe00, 0xfe0f], [0xfeff, 0xfeff], [0xffa0, 0xffa0], [0xfff0, 0xfffb], [0x110bd, 0x110bd], [0x110cd, 0x110cd], [0x13430, 0x1343f], [0x1bca0, 0x1bca3],
  [0x1d173, 0x1d17a], [0xe0000, 0xe0fff],
]
const SMALL_PICTURES = new Set([0xa9, 0xae, 0x203c, 0x2049, 0x2122, 0x2139])
const hides = (c: number): boolean => HIDDEN.some(([from, to]) => c >= from && c <= to)
const isPicture = (c: number): boolean => SMALL_PICTURES.has(c) || c >= 0x2190

/** A character that would hide, or turn the text around, as its code. */
function shownText(text: string): string {
  let before = 0
  return [...text]
    .map((sign) => {
      const c = sign.codePointAt(0) ?? 0
      const seen = !hides(c) || c === 0xa || (c === 0xfe0f && isPicture(before))
      before = c
      return seen ? sign : `\\u{${c.toString(16).toUpperCase()}}`
    })
    .join('')
}
const shownCall = (args: JSON): string => shownText(globalThis.JSON.stringify(args, null, 2))

const step = (key: string): string => '/' + key.replaceAll('~', '~0').replaceAll('/', '~1')

function textsIn(held: JSON, place = '', named: readonly string[] = []): EditableText[] {
  if (typeof held === 'string') {
    return [{ at: place, kind: 'argument', label: shownText(named.join(' › ')), text: held, max: MAX.argument, optional: held === '', lines: true }]
  }
  return held !== null && typeof held === 'object' ? Object.entries(held).flatMap(([key, one]) => textsIn(one, place + step(key), [...named, key])) : []
}

function rewritten(held: JSON, words: OwnTexts, place = ''): JSON {
  if (typeof held === 'string') return words[place] ?? held
  if (Array.isArray(held)) return held.map((one, i) => rewritten(one, words, place + step(String(i))))
  return held !== null && typeof held === 'object' ? Object.fromEntries(Object.entries(held).map(([key, one]) => [key, rewritten(one, words, place + step(key))])) : held
}

/** The texts this person may change in it, in the order it shows them. None in what isn't exactly what the card shows. */
export function editableTexts(p: ToolProposal): EditableText[] {
  const args = at(obj(p.editable), 'args')
  if (!p.decidable || p.what === null || str(at(obj(p.editable), 'tool')) !== p.what.tool) return []
  const own = (kind: 'name' | 'topic' | 'title' | 'details', place: string, text: string | undefined, how: { optional?: true; lines?: true } = {}): EditableText => ({
    at: place, kind, label: '', text: text ?? '', max: MAX[kind], optional: how.optional === true, lines: how.lines === true,
  })
  const same = (place: string, text: string | undefined): boolean => (str(at(obj(args), place)) ?? undefined) === text
  if (p.what.tool === 'create_channel') {
    const { name, topic } = p.what
    return same('name', name) && same('topic', topic) ? [own('name', 'name', name), own('topic', 'topic', topic, { optional: true })] : []
  }
  if (p.what.tool === 'create_task') {
    const { notes, title } = p.what
    return same('title', title) && same('notes', notes) ? [own('title', 'title', title), own('details', 'notes', notes, { lines: true, optional: true })] : []
  }
  const sent = at(obj(args), 'arguments')
  if (p.what.tool !== 'service_propose' || obj(sent) === undefined || shownCall(sent!) !== p.what.sent) return []
  const found = textsIn(sent!)
  return found.length > MOST ? [] : found
}

const channelName = (text: string): string =>
  text.trim().replace(/^#/, '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').trim().toLowerCase().replace(/\s+/g, '-').replace(/[^a-z0-9_-]/g, '').slice(0, 60)
const breaks = (text: string): string => text.replace(/\r\n?|[\u2028\u2029]/g, '\n')

/** The joiners and marks that emoji and some scripts need: one of each stays, of a run of them. */
const JOINERS = new Set([0x200c, 0x200d, 0xfe0e, 0xfe0f])
const isControl = (c: number): boolean => c <= 0x1f || (c >= 0x7f && c <= 0x9f)
const unseen = (c: number): boolean =>
  (hides(c) && !JOINERS.has(c) && !isControl(c) && c !== 0x2028 && c !== 0x2029) || (c >= 0xd800 && c <= 0xdfff)
const without = (text: string, gone: (c: number) => boolean): string => [...text].filter((sign) => !gone(sign.codePointAt(0) ?? 0)).join('')
const withoutHidden = (text: string): string =>
  without(text, unseen).replace(/((?:\uFE0E|\uFE0F)?(?:\u200C|\u200D)?)(?:\u200C|\u200D|\uFE0E|\uFE0F)*/g, '$1')
const hasWords = (text: string): boolean => /[^\s\u200C\u200D\uFE0E\uFE0F]/.test(text)

/** What leaves a place empty in a text already without what hides: spaces, joiners, signs drawn as nothing and private use. */
const EMPTY = '[ \\u200C\\u200D\\uFE0E\\uFE0F\\uFFFC\\u{1D159}\\u{E000}-\\u{F8FF}\\u{F0000}-\\u{FFFFD}\\u{100000}-\\u{10FFFD}]'
const GAP = new RegExp(`${EMPTY}{80,}`, 'gu')
const EMPTY_LINES = new RegExp(`\\n(?:${EMPTY}*\\n){2,}`, 'gu')
/** Nothing after a long gap or many empty lines stays out of sight. */
const inSight = (text: string): string =>
  text.replace(GAP, (gap) => (/^[\u200C\uFE0E\uFE0F]{0,6} +$/.test(gap) ? gap : ' ')).replace(EMPTY_LINES, '\n\n')

/** A text as the server keeps it (src/shared/tool-approvals.ts textOf, proposal-edits.ts plainText): any other is refused. */
function tidy(kind: EditableText['kind'], text: string): string {
  if (kind === 'name') return channelName(text)
  if (kind === 'argument') return withoutHidden(without(breaks(text), (c) => isControl(c) && c !== 0xa && c !== 0x9))
  const seen = withoutHidden(text)
  const kept = (kind === 'details' ? inSight(breaks(seen).replace(/[^\S\n]|[\0-\x09\x0B-\x1F\x7F-\x9F]/g, ' ')) : seen.replace(/[\s\0-\x1F\x7F-\x9F]+/g, ' ')).trim()
  // Some models write the word where the value goes: the server takes it for nothing.
  return hasWords(kept) && kept !== 'null' ? kept : ''
}

const fits = (field: EditableText, text: string): boolean => text.length <= field.max && (field.optional || hasWords(tidy(field.kind, text)))

/** The place of the first text that can't be used, if one can't. One left as the agent wrote it is the server's to take. */
export function wrongText(p: ToolProposal, typed: OwnTexts): string | null {
  return editableTexts(p).find((field) => (typed[field.at] ?? field.text) !== field.text && !fits(field, typed[field.at]!))?.at ?? null
}

/** The proposal as it would run with these words, and those that differ from the agent's. Null when one has no place in it or can't be used. */
export function reworded(p: ToolProposal, typed: OwnTexts): { readonly proposal: ToolProposal; readonly texts: OwnTexts } | null {
  const fields = editableTexts(p)
  if (Object.keys(typed).some((place) => !fields.some((f) => f.at === place)) || wrongText(p, typed) !== null || p.what === null) return null
  const now = fields.map((f) => ({ f, text: typed[f.at] === undefined || typed[f.at] === f.text ? f.text : tidy(f.kind, typed[f.at]) }))
  const texts: OwnTexts = Object.fromEntries(now.filter(({ f, text }) => text !== f.text).map(({ f, text }) => [f.at, text]))
  const word = (place: string): string | undefined => now.find(({ f }) => f.at === place)?.text || undefined
  switch (p.what.tool) {
    case 'create_channel':
      return { proposal: p.as({ ...p.what, name: word('name') ?? '', topic: word('topic') }), texts }
    case 'create_task':
      return { proposal: p.as({ ...p.what, title: word('title') ?? '', notes: word('notes') }), texts }
    case 'service_propose':
      return { proposal: p.as({ ...p.what, sent: shownCall(rewritten(at(obj(at(obj(p.editable), 'args')), 'arguments') ?? null, texts)) }), texts }
    default:
      return null
  }
}
