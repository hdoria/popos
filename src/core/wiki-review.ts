// Looking after the wiki: what's broken or missing (found by reading the pages, no model), and
// what no longer adds up (a cheap model reads what changed since the last review, next to the
// pages around it). Everything it finds waits for the person; nothing goes in on its own.
import { L, locale } from '../shared/lang'
import type { Settings, WikiFinding, WikiOp, WikiPage, WikiReview } from '../shared/types'
import { parseOps } from './wiki-curator'
import { linksIn, pageKey, type Wiki, type WikiView } from './wiki'
import { link, lintPages, LOG_ITEMS, readsLikeLog, reviewPage } from './postgres/wiki-review-rules'

export { LOG_ITEMS, logSections, namesIn } from './postgres/wiki-review-rules'

export interface ReviewDeps {
  wiki: Wiki
  settings: () => Settings
  llm: (system: string, prompt: string) => Promise<string>
}

type Found = Omit<WikiFinding, 'id' | 'at' | 'change'> & { key: string; ops?: WikiOp[]; reason?: string }

const WEEK = 7 * 24 * 3600_000
const MAX_CHARS = 60_000 // of pages shown to the model in one review
const PAGE_CHARS = 4_000

export function lint(wiki: WikiView, owner?: string): Found[] {
  const pages = wiki
    .list()
    .map((p) => wiki.page(p.title))
    .filter((p): p is WikiPage => !!p)
    .map(reviewPage)
  return lintPages(pages, pageKey, owner)
}

export const reviewSystem = (): string =>
  L('core.wikiReview.youReviewATeamsWikiMarkdown')

const KINDS: Record<string, WikiFinding['kind']> = { contradicao: 'contradiction', contradiction: 'contradiction', desatualizada: 'stale', stale: 'stale', duplicada: 'duplicate', duplicate: 'duplicate', ligacao: 'link', link: 'link', registro: 'log', log: 'log' }

export function parseReview(text: string, wiki: Pick<WikiView, 'page'>): Found[] {
  const json = text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1)
  let v: Record<string, unknown>
  try {
    v = JSON.parse(json) as Record<string, unknown>
  } catch {
    return []
  }
  const out: Found[] = []
  for (const a of Array.isArray(v['achados']) ? v['achados'] : Array.isArray(v['findings']) ? v['findings'] : []) {
    const o = a as Record<string, unknown>
    const kind = KINDS[String(o['tipo'] ?? o['kind'] ?? '').toLowerCase().normalize('NFD').replace(/\p{M}/gu, '')]
    const text = String(o['explicacao'] ?? o['explanation'] ?? '').trim()
    if (!kind || !text) continue
    const pages = (Array.isArray(o['paginas']) ? o['paginas'] : Array.isArray(o['pages']) ? o['pages'] : []).map((t) => String(t).replace(/^\[\[|\]\]$/g, '').trim()).filter((t) => !!wiki.page(t))
    // A swap whose passage isn't on the page, or a change to a page that doesn't exist, is dropped.
    const ops = parseOps(o['mudancas'] ?? o['changes'])
      .filter((op) => {
        const pg = op.op !== 'create' ? wiki.page(op.page) : undefined
        return !!pg && (op.op !== 'replace' || pg.body.includes(op.old!))
      })
      // a swap names no section of its own; one the page doesn't have ("raiz") says nothing
      .map(({ section, ...op }) => (section && op.op === 'append' ? { ...op, section } : op))
    out.push({ key: `${kind}:${[...pages].sort().join('|').toLowerCase()}:${text.slice(0, 80).toLowerCase()}`, kind, pages, text, ...(ops.length ? { ops, reason: text.replace(/\[\[([^\]|]+)(\|[^\]]*)?\]\]/g, '$1') } : {}) })
  }
  return out
}

export class WikiReviewer {
  private running: Promise<void> | null = null
  private error: string | undefined

  constructor(private deps: ReviewDeps) {}

  status(): WikiReview {
    const at = Number(this.deps.wiki.getMeta('reviewed_at') ?? 0)
    return { ...(at ? { at } : {}), running: !!this.running, ...(this.error ? { error: this.error } : {}), findings: this.deps.wiki.findings() }
  }

  // Once a week, when the person asked for that.
  due(now = Date.now()): boolean {
    const at = Number(this.deps.wiki.getMeta('reviewed_at') ?? 0)
    return this.deps.settings().wikiReview === 'weekly' && !this.running && this.deps.wiki.count() >= 3 && now - at >= WEEK
  }

  review(): Promise<void> {
    this.running ??= this.run().finally(() => {
      this.running = null
      // a failed model read leaves the mark where it was, so the next review reads those pages again
      if (!this.error) this.deps.wiki.setMeta('reviewed_at', String(Date.now()))
      this.deps.wiki.setFindings(this.found)
    })
    return this.running
  }

  private found: Found[] = []

  private async run(): Promise<void> {
    // A page held for one person (see Wiki.inherit) isn't read: what the review finds is everyone's.
    const wiki = this.deps.wiki.view(this.deps.wiki.heldTitles())
    const owner = this.deps.settings().workspaceName
    this.error = undefined
    this.found = lint(wiki, owner)
    if (wiki.count() < 2) return
    try {
      const asked = await this.ask()
      // a page the model already said where to link isn't also listed as nobody's
      const linked = new Set(asked.filter((f) => f.kind === 'link').flatMap((f) => [...f.pages, ...linksIn(f.text), ...(f.ops ?? []).flatMap((o) => linksIn(o.text ?? o.new ?? ''))].map((t) => t.toLowerCase())))
      const orphan = this.found.find((f) => f.kind === 'orphan')
      if (orphan) {
        orphan.pages = orphan.pages.filter((t) => !linked.has(t.toLowerCase()))
        if (!orphan.pages.length) this.found = this.found.filter((f) => f !== orphan)
        else if (linked.size) Object.assign(orphan, { key: `orphan:${[...orphan.pages].sort().join('|').toLowerCase()}`, text: L('core.wikiReview.noPageLinksToPages', { pages: orphan.pages.map(link).join(', ') }) })
      }
      // a page the model already proposed condensing isn't also listed by the count of its entries
      const condensed = new Set(asked.filter((f) => f.kind === 'log').flatMap((f) => f.pages.map((t) => t.toLowerCase())))
      this.found = this.found.filter((f) => f.kind !== 'log' || !condensed.has(f.pages[0]!.toLowerCase()))
      this.found.push(...asked)
    } catch (e) {
      this.error = e instanceof Error ? e.message : String(e)
    }
  }

  // What changed since the last review, and the pages around it; the first review reads it all.
  private async ask(): Promise<Found[]> {
    const wiki = this.deps.wiki.view(this.deps.wiki.heldTitles())
    const since = Number(this.deps.wiki.getMeta('reviewed_at') ?? 0)
    const all = wiki.list()
    const changed = all.filter((p) => p.updatedAt > since).sort((a, b) => b.updatedAt - a.updatedAt)
    // pages that read like a log go in even if nothing changed: the model proposes condensing them
    const logs = all.map((p) => wiki.page(p.title)).filter((pg): pg is WikiPage => !!pg && readsLikeLog(pg.body) >= LOG_ITEMS)
    if (!changed.length && !logs.length) return []
    const picked = new Map<string, WikiPage>(logs.map((pg) => [pg.title.toLowerCase(), pg]))
    const add = (t: string): void => {
      if (picked.has(t.toLowerCase())) return
      const pg = wiki.page(t)
      if (pg) picked.set(t.toLowerCase(), pg)
    }
    for (const p of changed) {
      add(p.title)
      const pg = wiki.page(p.title)
      for (const t of [...(pg?.links ?? []), ...(pg?.backlinks ?? []), ...wiki.search(p.title, 3).map((h) => h.title)]) add(t)
    }
    let size = 0
    const shown: WikiPage[] = []
    for (const pg of picked.values()) {
      if (size > MAX_CHARS) break
      shown.push(pg)
      size += Math.min(pg.body.length, PAGE_CHARS)
    }
    const orphans = shown.filter((p) => !p.backlinks.length).map((p) => link(p.title))
    const date = (ms: number): string => new Date(ms).toLocaleDateString(locale())
    const prompt = [
      L('core.wikiReview.pages'),
      ...shown.map((p) => `### [[${p.title}]] (${p.kind}, ${L('core.wikiReview.updated')} ${date(p.updatedAt)})\n${p.body.slice(0, PAGE_CHARS)}`),
      ...(orphans.length ? [L('core.wikiReview.pagesNothingLinksTo'), orphans.join(', ')] : []),
      ...(logs.length ? [L('core.wikiReview.pagesThatReadLikeALogSee'), logs.map((p) => link(p.title)).join(', ')] : []),
      L('core.wikiReview.replyWithTheJsonOnly')
    ].join('\n\n')
    return parseReview(await this.deps.llm(reviewSystem(), prompt), wiki)
  }
}
