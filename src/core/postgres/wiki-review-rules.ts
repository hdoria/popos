// The wiki's deterministic checks. Only page data comes in. Each store supplies its own page key.
import { L } from '../../shared/lang'
import type { WikiFinding, WikiPage } from '../../shared/types'

export type ReviewFinding = Pick<WikiFinding, 'pages' | 'text' | 'name'> & {
  key: string
  kind: 'broken' | 'missing' | 'orphan' | 'log'
}

export const link = (t: string): string => `[[${t}]]`
const list = (ts: string[]): string => (ts.length <= 3 ? ts.map(link).join(', ') : `${ts.slice(0, 3).map(link).join(', ')} ${L('core.wikiReview.andTscountMore', { tsCount: ts.length - 3 })}`)

// Names written with capitals ("Construtora Alpha", "Dona Rita"), in the text outside links and code.
const NAME = /(?<![\p{L}\p{N}])(\p{Lu}[\p{L}\p{N}]+(?:\s+(?:d[aeo]s?\s+|e\s+)?\p{Lu}[\p{L}\p{N}]+){1,3})(?![\p{L}\p{N}])/gu
// Two capitals in a row also start a sentence with a date ("On Nov 10 Apo decided…"), and that pair
// is not a name: a candidate beginning with a function word, or carrying a month anywhere, is dropped.
const STOP = new Set(
  'on in at by the a an and but or so then it this that these those if when while after before since until as because whether for with from to of not no yes also only both each every his her their our my its see note notes source sources decided status details links goal next posture steps de da do das dos em no na nos nas um uma para com por que se ou e o os as'.split(' ')
)
const MONTHS = new Set(
  'jan feb mar apr may jun jul sept sep aug oct nov dec january february march april june july august september october november december fev abr mai ago set out dez janeiro fevereiro março abril maio junho julho agosto setembro outubro novembro dezembro'
    .split(' ')
    .map((m) => m.normalize('NFD').replace(/\p{M}/gu, ''))
)
const word = (w: string): string => w.toLowerCase().normalize('NFD').replace(/\p{M}/gu, '')
const isName = (candidate: string): boolean => {
  const words = candidate.split(' ')
  return !STOP.has(word(words[0]!)) && !words.some((w) => MONTHS.has(word(w)))
}
export function namesIn(body: string): Set<string> {
  const text = body
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`[^`\n]*`/g, ' ')
    .replace(/\[\[[^\]]*\]\]/g, ' · ')
    .replace(/^#+ .*$/gm, ' · ')
    .replace(/\*\*[^*\n]*:\*\*/g, ' · ')
  const out = new Set<string>()
  for (const line of text.split(/\n|[.!?:;]\s/)) {
    for (const m of line.matchAll(NAME)) {
      const name = m[1]!.replace(/\s+/g, ' ')
      if (isName(name)) out.add(name)
    }
  }
  return out
}

// A history that grew into a log: the sections named like one, and how many entries each has.
const LOG_HEADING = /^#{2,4}\s*(hist[óo]rico|history|registro|log|atualiza[çc][õo]es|updates|andamento|progress)\b/i
export const LOG_ITEMS = 8
export function logSections(body: string): { section: string; items: number }[] {
  const out: { section: string; items: number }[] = []
  let current: { section: string; items: number } | null = null
  for (const line of body.split('\n')) {
    if (/^#{1,4}\s/.test(line)) {
      current = LOG_HEADING.test(line) ? { section: line.replace(/^#+\s*/, '').trim(), items: 0 } : null
      if (current) out.push(current)
    } else if (current && /^\s*[-*]\s+\S/.test(line)) current.items++
  }
  return out
}
export const readsLikeLog = (body: string): number => Math.max(0, ...logSections(body).map((s) => s.items))

// Keep only what the checks need so a review can read large page bodies in batches.
export function reviewPage({ title, body, links }: Pick<WikiPage, 'title' | 'body' | 'links'>) {
  return { title, links, names: namesIn(body), entries: readsLikeLog(body) }
}

export function lintPages(pages: ReturnType<typeof reviewPage>[], keyOf: (title: string) => string, owner?: string): ReviewFinding[] {
  const titles = new Set(pages.map((p) => keyOf(p.title)))
  const out: ReviewFinding[] = []
  const linked = new Set<string>()
  const broken = new Map<string, { name: string; pages: string[] }>()
  for (const p of pages) {
    const here = keyOf(p.title)
    for (const name of p.links) {
      const key = keyOf(name)
      if (here === key) continue
      if (titles.has(key)) linked.add(key)
      else {
        const target = broken.get(key) ?? { name, pages: [] }
        if (target.pages.at(-1) !== p.title) target.pages.push(p.title)
        broken.set(key, target)
      }
    }
  }
  for (const [key, { name, pages: from }] of broken)
    out.push({ key: `broken:${key}`, kind: 'broken', name, pages: from, text: L('core.wikiReview.listLinkToLinkWhichDoesnt', { list: list(from), fromCount: from.length, link: link(name) }) })
  // Pages nothing links to, as one finding, in a wiki big enough for that to matter.
  const alone = pages.length >= 4 ? pages.filter((p) => !linked.has(keyOf(p.title))).map((p) => p.title) : []
  if (alone.length)
    out.push({
      key: `orphan:${alone.map(keyOf).sort().join('|')}`,
      kind: 'orphan',
      pages: alone,
      text: alone.length === 1 ? L('core.wikiReview.noPageLinksToLink', { link: link(alone[0]!) }) : L('core.wikiReview.noPageLinksToAloneTheyre', { alone: alone.map(link).join(', ') })
    })
  // a name several pages mention, with no page of its own
  const seen = new Map<string, { name: string; pages: string[] }>()
  for (const p of pages)
    for (const n of p.names) {
      const k = keyOf(n)
      if (titles.has(k) || broken.has(k) || (owner && k.includes(owner.toLowerCase()))) continue
      const s = seen.get(k) ?? { name: n, pages: [] }
      if (s.pages.at(-1) !== p.title) s.pages.push(p.title)
      seen.set(k, s)
    }
  for (const [k, s] of seen) if (s.pages.length >= 3) out.push({ key: `missing:${k}`, kind: 'missing', name: s.name, pages: s.pages, text: L('core.wikiReview.nameShowsUpInListAndHasNo', { name: s.name, list: list(s.pages) }) })
  // a history that grew into a diary of what was done
  for (const p of pages) {
    const n = p.entries
    if (n >= LOG_ITEMS) out.push({ key: `log:${keyOf(p.title)}`, kind: 'log', pages: [p.title], text: L('core.wikiReview.linkHasNHistoryEntriesIt', { link: link(p.title), n }) })
  }
  return out
}
