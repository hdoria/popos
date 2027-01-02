// The wiki: what you and the team know, as linked pages (an LLM wiki, after Karpathy). The
// pages are Markdown files in a folder Obsidian opens as is; the agents read them, search
// them and cite them as [[Title]]. Here: one place with a rail (the home, what waits for you,
// the sources, what needs care, and the pages by kind) and, beside it, the map of the pages,
// a page with what links to it, the sources, the review; the editor takes the whole screen.
import { useAgentAccess } from '../postgres-agents'
import { L, locale } from '../../../shared/lang'
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from 'react'
import { used } from '../usage'
import { repelGrouped } from './wiki-quadtree'
import { createPortal } from 'react-dom'
import Markdown from 'react-markdown'
import { initialsOf } from '../initials'
import { safeUrl } from '../links'
import remarkGfm from 'remark-gfm'
import { call } from '../rpc'
import { FailedError, NoAnswer } from '../rpc-errors'
import { followEnter, isHeldOrComposing } from '../held-enter'
import { dropRepeats, pressOnce } from '../held-key'
import { ownClick } from '../repeat-click'
import { adminAnswerScope, agentById, amAdmin, answerScope, getState, navigate, openExternal, personName, readWikiAgain, reportAdmin, setTab, toast, updateSettings, useStore, type State, type View, type WikiChange, type WikiFinding, type WikiGitStatus, type WikiGitTest, type WikiHit, type WikiImport, type WikiPage, type WikiPageInfo, type WikiReview, type WikiSource, type WikiVersion } from '../store'
import { Sheet, Toggle } from './Pages'
import { AdminOnly } from './People'
import { confirmDialog } from './Dialogs'
import { takeKeyboard } from './Modal'
import { AgentAvatar, daysSince, Icon, type IconName } from './ui'
import { LoadFailed, NoAnswerCame, useAnswer, WhatCame } from './agent-answer'
import { screenOf } from '../../../shared/screens'
import type { Message } from '../../../shared/types'
import { onPostgres, serves } from '../served'
import { useRowFocus } from '../use-row-focus'
import type { RowFocus } from '../use-row-focus'
import { hasWindowOver, isPageBehind } from '../window-over'
import { keepMessageOnce } from '../made-once'
import { WikiRequests } from '../wiki-requests'
import { notKeptAfter, sendFiles, whyNotKept } from '../wiki-files'
import type { FileNotKept } from '../wiki-files'
import { goOnFromHere } from '../go-on'
import { askForText, checkSchema, dropUnsaved, holdWriting, isSameText, isUnsure, isWritingWiki, keepUnsaved, onAsked, openWikiText, rewriteUnsaved, saidOf, saidOfText, timesAsked, titleOfText, unsavedText, wikiAccount } from '../wiki-unsaved'
import type { WikiText } from '../wiki-unsaved'

const DEFAULT_KINDS = (): string[] => [L('ui.wiki.person'), L('ui.wiki.project'), L('ui.wiki.topic'), L('ui.wiki.decision')]
const CODE = /```[\s\S]*?```|`[^`\n]*`/g

type Graph = { nodes: { title: string; kind: string; links: number; missing?: boolean }[]; edges: [string, string][] }
type WikiData = { dir: string; pages: WikiPageInfo[]; kinds: string[]; log: string[]; pending: number; findings: number; server: boolean; graph: Graph; recent: Omit<WikiVersion, 'before' | 'after'>[]; sources: number; held?: { title: string; at: number }[]; heritage?: { at: number }; git?: { readOnly: boolean; state: WikiGitStatus['state']; lastSync?: number } }
type WikiViewState = Extract<View, { kind: 'wiki' }>

// ---------- small things used everywhere ----------

// Each kind of page has a color: the usual four always the same one, any other one by its name.
const KNOWN: Record<string, string> = { pessoa: 'rose', pessoas: 'rose', person: 'rose', people: 'rose', projeto: 'indigo', projetos: 'indigo', project: 'indigo', projects: 'indigo', assunto: 'teal', assuntos: 'teal', topic: 'teal', topics: 'teal', decisao: 'amber', decisoes: 'amber', decision: 'amber', decisions: 'amber', cliente: 'violet', clientes: 'violet', client: 'violet', clients: 'violet' }
const PALETTE = ['indigo', 'rose', 'teal', 'amber', 'violet', 'sky', 'green', 'graphite']
const fold = (s: string): string => s.toLowerCase().normalize('NFD').replace(/\p{M}/gu, '').trim()
// The wiki's other kinds (an Obsidian vault's folders, say) take the colors the usual ones
// leave free, the most used first, so no two kinds look alike while there are colors left.
let given = new Map<string, string>()
export function setKinds(kinds: [string, number][]): void {
  const next = new Map<string, string>()
  const taken = new Set<string>()
  for (const [k] of kinds) if (KNOWN[fold(k)] && !taken.has(KNOWN[fold(k)]!)) (next.set(fold(k), KNOWN[fold(k)]!), taken.add(KNOWN[fold(k)]!))
  for (const [k] of kinds) {
    if (next.has(fold(k))) continue
    const free = PALETTE.find((c) => !taken.has(c)) ?? PALETTE[next.size % PALETTE.length]!
    next.set(fold(k), free)
    taken.add(free)
  }
  given = next
}
export function kindColor(kind: string): string {
  if (!kind) return 'var(--text-3)'
  const k = fold(kind)
  const c = given.get(k) ?? KNOWN[k]
  if (c) return `var(--c-${c})`
  let h = 0
  for (const ch of k) h = (h * 31 + ch.charCodeAt(0)) >>> 0
  return `var(--c-${PALETTE[h % PALETTE.length]})`
}

function KindPill({ kind, small }: { kind: string; small?: boolean }): ReactNode {
  if (!kind) return null
  return (
    <span className={`wk-pill ${small ? 'wk-pill--sm' : ''}`} style={{ ['--k' as string]: kindColor(kind) }}>
      <i />
      {kind}
    </span>
  )
}

export function rel(t: number, now = Date.now()): string {
  const s = (now - t) / 1000
  const f = new Intl.RelativeTimeFormat(locale(), { numeric: 'auto' })
  if (s < 50) return L('ui.wiki.justNow')
  if (s < 3600) return f.format(-Math.round(s / 60), 'minute')
  const h = Math.round(s / 3600)
  const days = daysSince(t, now)
  // From 00:01 to 23:59 rounds up to 24 hours, and it is still today.
  if (h < 24 || days < 1) return f.format(-h, 'hour')
  if (days < 7) return f.format(-days, 'day')
  return new Date(t).toLocaleDateString(locale(), { day: 'numeric', month: 'short' })
}
const when = (t: number): string => new Date(t).toLocaleString(locale(), { dateStyle: 'short', timeStyle: 'short' })

// Each part of the wiki can be served independently (served.ts).
const takesSources = (): boolean => serves('wikiSources', 'wikiAddFile')
const configures = (): boolean => serves('wikiSchema', 'wikiSaveSchema')
const imports = (): boolean => serves('wikiImport', 'wikiImportZip')

// Who changed something: a person (by their id; "me" from before people is whoever this is), an
// agent, the curator, the review, or another app (Obsidian). Someone who left keeps their name.
export function wikiWho(state: Pick<State, 'you' | 'me' | 'people' | 'former' | 'agents'>): (by: string) => string {
  return (by) =>
    by === 'me'
      ? state.me.name
      : by === 'outside'
        ? L('ui.wiki.outsideTucano')
        : by === 'auto'
          ? L('ui.wiki.curator')
          : by === 'review'
            ? L('ui.wiki.review')
            : by === 'import'
              ? L('ui.wiki.cameFromObsidian')
              : (agentById(state as State, by)?.name ?? (by === state.you || state.people.some((p) => p.id === by) || state.former?.some((p) => p.id === by) ? personName(state, by) : by))
}
function useWho(): (by: string) => string {
  const you = useStore((s) => s.you)
  const me = useStore((s) => s.me)
  const people = useStore((s) => s.people)
  const former = useStore((s) => s.former)
  const agents = useStore((s) => s.agents)
  return useMemo(() => wikiWho({ you, me, people, former, agents }), [you, me, people, former, agents])
}
// Always beside the name of whoever it is: only for the eyes.
function Who({ by, size = 22 }: { by: string; size?: number }): ReactNode {
  const me = useStore((s) => s.me)
  const agent = useStore((s) => (by.length > 20 ? agentById(s, by) : undefined))
  const person = useStore((s) => (by === 'me' || by === s.you ? undefined : (s.people.find((p) => p.id === by) ?? s.former.find((p) => p.id === by))))
  if (agent) return <AgentAvatar agent={agent} size={size} />
  const icon: IconName | null = by === 'auto' ? 'layers' : by === 'review' ? 'shield' : by === 'outside' || by === 'import' ? 'folder' : null
  const initials = person ? initialsOf(person.name) : me.initials
  return (
    <span className={`wk-who ${by === 'auto' || by === 'review' ? 'wk-who--curator' : ''}`} style={{ width: size, height: size, fontSize: size * 0.42 }} aria-hidden>
      {icon ? <Icon name={icon} size={Math.round(size * 0.55)} /> : initials}
    </span>
  )
}

// The Tucano got its second person: a line for its owner saying what changed, and the pages that came
// from their private conversations, held for them until they release each one.
export function WikiHeritage({ held, notice }: { held: { title: string; at: number }[]; notice: boolean }): ReactNode {
  const [busy, setBusy] = useState('')
  if (!notice && !held.length) return null
  const release = (title: string): void => {
    setBusy(title)
    void call('wikiRelease', { title }).finally(() => setBusy(''))
  }
  return (
    <div className="wk-heritage">
      {notice && (
        <p>
          {L('ui.wiki.yourTucanoHasMorePeopleNow')}
          <button className="text-btn" onClick={() => void call('heritageSeen')}>
            {L('ui.wiki.gotIt')}
          </button>
        </p>
      )}
      {held.length > 0 && (
        <>
          <h5>{L('ui.wiki.pagesThatCameFromYourPrivate')}</h5>
          <ul>
            {held.map((h) => (
              <li key={h.title}>
                <button className="text-btn" onClick={() => navigate({ kind: 'wiki', title: h.title })}>
                  {h.title}
                </button>
                <button className="btn btn--ghost btn--sm" disabled={busy === h.title} onClick={ownClick(() => release(h.title))}>
                  {L('ui.wiki.releaseToTheTeam')}
                </button>
              </li>
            ))}
          </ul>
        </>
      )}
    </div>
  )
}

const readWiki = async (): Promise<WikiData> => (await call('wiki')) as WikiData
// A refusal may mean they no longer see what was here, so it goes. When the server just couldn't, or never answered, it stays.
export const isRefusal = (e: unknown): boolean => !(e instanceof NoAnswer || e instanceof FailedError)

// Until the wiki comes, how many there are isn't known.
const sourcesOf = (data: WikiData | null): string => {
  if (!data) return L('ui.wiki.sources')
  return data.sources === 1 ? L('ui.wiki.n1Source') : L('ui.wiki.sourcesSources', { sources: data.sources })
}

// Said over whatever is still there, in the place that keeps the keyboard once the button goes.
function NotRead({ name, reading: { lost, onRetry, why } }: { name: string; reading: Omit<ReturnType<typeof useAnswer>, 'value'> }): ReactNode {
  return <LoadFailed className="note note--error wk-lost" lost={lost} name={name} retry={onRetry} text={why} tryAgain={L('ui.wiki.tryAgain')} />
}

// ---------- links ----------

// [[Title]] and [[Title|shown]] as links the Markdown renderer can hand to WikiLink, outside code.
export function wikiLinks(text: string): string {
  const swap = (t: string): string =>
    t
      .replace(/^(>\s*)\[!(\w+)\][+-]?[ \t]*(.*)$/gm, (_, q: string, type: string, title: string) => `${q}**${title.trim() || type.charAt(0).toUpperCase() + type.slice(1)}**  `) // an Obsidian callout: its title in bold
      .replace(/\s?\((\[\[fontes\/[^\]\n]+\]\])\)/g, ' $1') // "(source)" after a passage: the badge says it
      // ![[foto.png]]: an attachment in the vault, shown by name
      .replace(/!\[\[([^\]|#\n]+\.(?!md\])[a-z0-9]{2,5})(?:\|[^\]\n]*)?\]\]/gi, (_, file: string) => `[${file.split('/').pop()}](#att/${encodeURIComponent(file)})`)
      // [[Clientes/Marcos Lima]] is the page Marcos Lima, as in Obsidian
      .replace(/!?\[\[([^\]|#\n]+)(?:#[^\]|\n]*)?(?:\|([^\]\n]+))?\]\]/g, (_, target: string, shown?: string) => {
        const t = target.trim()
        const title = t.startsWith('fontes/') ? t : t.replace(/\.md$/i, '').split('/').pop()!.trim()
        return `[${(shown ?? title).trim()}](#wiki/${encodeURIComponent(title)})`
      })
  let out = ''
  let last = 0
  for (const m of text.matchAll(CODE)) {
    out += swap(text.slice(last, m.index)) + m[0]
    last = m.index! + m[0].length
  }
  return out + swap(text.slice(last))
}

// What a link points to, shown when the pointer rests on it.
const peeks = new Map<string, Promise<WikiPage | null | undefined>>()
let peekRev = -1
// One that was lost shows nothing and isn't kept: the next time the pointer rests there, it's asked again.
const lookUp = async (title: string): Promise<WikiPage | null | undefined> => {
  let found: WikiPage | null | undefined
  try {
    found = await call('wikiPage', { title })
  } catch {
    peeks.delete(title)
  }
  return found
}
function peek(title: string, rev: number): Promise<WikiPage | null | undefined> {
  if (rev !== peekRev) (peeks.clear(), (peekRev = rev))
  let p = peeks.get(title)
  if (!p) peeks.set(title, (p = lookUp(title)))
  return p
}

function Peek({ title, rect }: { title: string; rect: DOMRect }): ReactNode {
  const rev = useStore((s) => s.wikiRev)
  const [page, setPage] = useState<WikiPage | null | undefined>(undefined)
  useEffect(() => void peek(title, rev).then(setPage), [title, rev])
  if (page === undefined) return null
  const below = rect.top < 220
  const style = { left: Math.min(Math.max(12, rect.left + rect.width / 2 - 160), window.innerWidth - 332), ...(below ? { top: rect.bottom + 8 } : { bottom: window.innerHeight - rect.top + 8 }) }
  return createPortal(
    <div className="wk-peek" style={style}>
      {page ? (
        <>
          <KindPill kind={page.kind} small />
          <b>{page.title}</b>
          {page.summary && <p>{page.summary}</p>}
          <small>
            {L('ui.wiki.updated')} {rel(page.updatedAt)}
            {page.backlinks.length > 0 && ` · ${page.backlinks.length === 1 ? L('ui.wiki.n1PageLinksHere') : L('ui.wiki.backlinkscountPagesLinkHere', { backlinksCount: page.backlinks.length })}`}
          </small>
        </>
      ) : (
        <>
          <b>{title}</b>
          <p>{L('ui.wiki.doesntExistYetClickToWrite')}</p>
        </>
      )}
    </div>,
    document.body
  )
}

// A link inside rendered Markdown: a wiki page opens here; anything else stays a link.
// A link to one of the app's screens (the Tuca's "[Abrir Conectores](#abrir/conectores)"): a button that goes there.
function ScreenLink({ target, children }: { target: NonNullable<ReturnType<typeof screenOf>>; children?: ReactNode }): ReactNode {
  const agent = useStore((s) => (target.agentHandle ? s.agents.find((a) => a.handle === target.agentHandle) : undefined))
  if (target.agentHandle && !agent) return <>{children}</>
  const go = (): void => {
    if (agent) return navigate({ kind: 'agent', id: agent.id })
    const { screen } = target
    if (!screen) return
    if (screen.tab) setTab(screen.view, screen.tab)
    navigate({ kind: screen.view } as View)
  }
  return (
    <button type="button" className="screen-link" onClick={go}>
      {children}
      <Icon name="chevron" size={11} />
    </button>
  )
}

export function WikiLink({ href, children, missing }: { href?: string; children?: ReactNode; missing?: Set<string> }): ReactNode {
  const [hover, setHover] = useState<DOMRect | null>(null)
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined)
  const screen = screenOf(href)
  if (screen) return <ScreenLink target={screen}>{children}</ScreenLink>
  if (href?.startsWith('#att/'))
    return (
      <span className="wiki-link wiki-link--source wiki-link--file" title={decodeURIComponent(href.slice(5))}>
        <Icon name="image" size={11} />
        {children}
      </span>
    )
  if (!href?.startsWith('#wiki/')) return <a href={href}>{children}</a>
  const title = decodeURIComponent(href.slice(6))
  if (title.startsWith('fontes/'))
    return (
      <button type="button" className="wiki-link wiki-link--source" title={L('ui.wiki.openTheSource')} onClick={() => navigate({ kind: 'wiki', source: title })}>
        <Icon name="book" size={11} />
        {children}
      </button>
    )
  const isMissing = missing?.has(title.toLowerCase())
  return (
    <>
      <button
        type="button"
        className={`wiki-link ${isMissing ? 'is-missing' : ''}`}
        onMouseEnter={(e) => {
          const r = e.currentTarget.getBoundingClientRect()
          timer.current = setTimeout(() => setHover(r), 380)
        }}
        onMouseLeave={() => (clearTimeout(timer.current), setHover(null))}
        onClick={() => (clearTimeout(timer.current), setHover(null), navigate({ kind: 'wiki', title, ...(isMissing ? { edit: true } : {}) }))}
      >
        {children}
      </button>
      {hover && <Peek title={title} rect={hover} />}
    </>
  )
}

const mdLinks = (missing?: Set<string>) => ({ a: (p: { href?: string; children?: ReactNode }) => <WikiLink href={p.href} missing={missing}>{p.children}</WikiLink> })

// ---------- the map ----------

type Pos = { x: number; y: number }
type Cam = { x: number; y: number; k: number }
export type Body = { x: number; y: number; vx: number; vy: number; held?: boolean }
const SPREAD = 1.6 // from the simulation's units to the map's
const GROUPED_FROM = 400 // pages from which the push between them is grouped (see wiki-quadtree)

// One step of the forces: pages push each other away, links pull, the middle holds them.
// A page being dragged stays under the pointer and pulls its neighbors along.
export function tick(bodies: Body[], links: (readonly [number, number])[], deg: Uint16Array, heat: number): void {
  const n = bodies.length
  // a big wiki groups the far pages, or comparing every pair freezes the screen for seconds
  if (n > GROUPED_FROM) repelGrouped(bodies)
  else for (let i = 0; i < n; i++)
    for (let j = i + 1; j < n; j++) {
      const a = bodies[i]!
      const b = bodies[j]!
      const dx = a.x - b.x
      const dy = a.y - b.y
      const d2 = Math.max(dx * dx + dy * dy, 30)
      const f = 70 / d2
      a.vx += dx * f
      a.vy += dy * f
      b.vx -= dx * f
      b.vy -= dy * f
    }
  for (const [i, j] of links) {
    const a = bodies[i]!
    const b = bodies[j]!
    const dx = b.x - a.x
    const dy = b.y - a.y
    const d = Math.sqrt(dx * dx + dy * dy) || 1
    const f = ((d - 70) / d) * 0.06
    a.vx += dx * f
    a.vy += dy * f
    b.vx -= dx * f
    b.vy -= dy * f
  }
  for (let i = 0; i < n; i++) {
    const b = bodies[i]!
    // a page with no links would drift off; it's held closer
    const g = deg[i]! ? 0.009 : 0.03
    b.vx -= b.x * g
    b.vy -= b.y * g * 1.6
    // no force may fling a page away: the spring's pull grows with the distance and two
    // pages too close oscillate through each other, so together they'd fly to infinity
    // (a wiki big enough starts landing every page on the same spot). A step is capped.
    const sp = Math.hypot(b.vx, b.vy)
    if (sp > 40) {
      b.vx = (b.vx / sp) * 40
      b.vy = (b.vy / sp) * 40
    }
    if (b.held) {
      b.vx = 0
      b.vy = 0
      continue
    }
    b.x += b.vx * heat
    b.y += b.vy * heat
    b.vx *= 0.55
    b.vy *= 0.55
  }
}

// The pages as bodies of a small physics, kept across renders: a new page lands next to one it
// links to and the rest makes room; the first time, it settles before it's shown.
function useBodies(graph: Graph): { bodies: Map<string, Body>; kick: (heat: number) => void; frame: number } {
  const bodies = useRef(new Map<string, Body>()).current
  const heat = useRef(0)
  const loop = useRef(0)
  const [frame, setFrame] = useState(0)
  const parts = useRef<{ list: Body[]; links: (readonly [number, number])[]; deg: Uint16Array }>({ list: [], links: [], deg: new Uint16Array() })

  useMemo(() => {
    const first = bodies.size === 0
    const titles = new Set(graph.nodes.map((n) => n.title))
    for (const t of [...bodies.keys()]) if (!titles.has(t)) bodies.delete(t)
    // each page's links in the graph's order, so finding one already placed doesn't scan every link
    const linked = new Map<string, string[]>()
    for (const [a, b] of graph.edges) (linked.get(a) ?? linked.set(a, []).get(a)!).push(b), (linked.get(b) ?? linked.set(b, []).get(b)!).push(a)
    graph.nodes.forEach((nd, i) => {
      if (bodies.has(nd.title)) return
      const friend = linked.get(nd.title)?.find((t) => bodies.has(t))
      const near = friend ? bodies.get(friend)! : null
      // a golden spiral to start from, so the same wiki always lands the same way
      const r = 16 * Math.sqrt(i + 1)
      const a = i * 2.399963
      bodies.set(nd.title, near ? { x: near.x + Math.cos(a) * 30, y: near.y + Math.sin(a) * 30, vx: 0, vy: 0 } : { x: Math.cos(a) * r, y: Math.sin(a) * r, vx: 0, vy: 0 })
    })
    const idx = new Map(graph.nodes.map((n, i) => [n.title, i]))
    const list = graph.nodes.map((n) => bodies.get(n.title)!)
    const links = graph.edges.map(([a, b]) => [idx.get(a), idx.get(b)] as const).filter((l): l is readonly [number, number] => l[0] !== undefined && l[1] !== undefined)
    const deg = new Uint16Array(list.length)
    for (const [a, b] of links) deg[a]!++, deg[b]!++
    parts.current = { list, links, deg }
    if (first) for (let it = 0, iters = list.length > 6000 ? 80 : list.length > 250 ? 140 : 300; it < iters; it++) tick(list, links, deg, 0.3 + (1 - it / iters))
    else heat.current = Math.max(heat.current, 0.6)
  }, [graph])

  const run = (): void => {
    const { list, links, deg } = parts.current
    tick(list, links, deg, heat.current)
    heat.current *= 0.965
    setFrame((f) => f + 1)
    const busy = list.some((b) => b.held)
    if (heat.current > 0.02 || busy) loop.current = requestAnimationFrame(run)
    else loop.current = 0
  }
  const kick = (h: number): void => {
    heat.current = Math.max(heat.current, h)
    if (!loop.current) loop.current = requestAnimationFrame(run)
  }
  useEffect(() => {
    if (heat.current > 0.02) kick(heat.current)
  }, [graph])
  // Cleared as well as cancelled: development mounts everything twice, and a number left here told
  // kick the loop was already running, so nothing on the map moved again.
  useEffect(
    () => () => {
      cancelAnimationFrame(loop.current)
      loop.current = 0
    },
    []
  )
  return { bodies, kick, frame }
}

function useSize(): [React.RefObject<HTMLDivElement | null>, { w: number; h: number }] {
  const ref = useRef<HTMLDivElement>(null)
  const [size, setSize] = useState({ w: 0, h: 0 })
  useLayoutEffect(() => {
    if (!ref.current) return
    // Read here, before the first paint, so the map's first frame is already the size it is. Left to
    // the observer alone the map is laid out at nothing and resized a frame later, which is a raster
    // some machines never replace until something else invalidates the screen.
    const r = ref.current.getBoundingClientRect()
    setSize({ w: Math.round(r.width), h: Math.round(r.height) })
    const ro = new ResizeObserver(([e]) => setSize({ w: Math.round(e!.contentRect.width), h: Math.round(e!.contentRect.height) }))
    ro.observe(ref.current)
    return () => ro.disconnect()
  }, [])
  return [ref, size]
}

const PANEL = 560 // the panel's width; the map keeps what's left of it in view
const MIN_K = 0.05 // as far as the map zooms out: a big wiki fits whole
const GHOSTS_UNTIL = 1000 // pages from which the notes nobody wrote yet stay off the map
const MAX_LABELS = 220 // names on a screen's worth of map, at most

// What the map draws of the graph. A dot per title: the map knows a page by its title, and two
// pages with the same one (an imported vault has "Untitled" a few times, and the same word in two
// folders) drew two dots under one key, which left stale copies on the screen at every frame.
// And a big wiki's links name thousands of notes nobody wrote yet (a vault of vocabulary cards
// names every word): as dots they're half the map and bury the pages, so past GHOSTS_UNTIL pages
// they stay off it. The page that links to one still shows it, dashed, in its text.
export function forTheMap(graph: Graph): Graph {
  let pages = 0
  for (const n of graph.nodes) if (!n.missing) pages++
  const ghosts = pages > GHOSTS_UNTIL && pages < graph.nodes.length
  const byTitle = new Map<string, Graph['nodes'][number]>()
  for (const n of graph.nodes) {
    if (ghosts && n.missing) continue
    const had = byTitle.get(n.title)
    if (!had) byTitle.set(n.title, n)
    else if (n.links > had.links) byTitle.set(n.title, { ...had, links: n.links })
  }
  if (byTitle.size === graph.nodes.length) return graph
  const seen = new Set<string>()
  const edges = graph.edges.filter(([a, b]) => {
    const key = a < b ? `${a}\n${b}` : `${b}\n${a}`
    if (a === b || !byTitle.has(a) || !byTitle.has(b) || seen.has(key)) return false
    seen.add(key)
    return true
  })
  return { ...graph, nodes: [...byTitle.values()], edges }
}

// Which names fit: the ones asked for first (the page lit and what it links to), then the most
// linked, each placed only where it doesn't cover one already placed. Zooming in makes room for more.
export function fitLabels(items: { title: string; x: number; y: number; w: number; first: boolean; links: number }[], max = MAX_LABELS): Set<string> {
  const CELL = 64
  const taken = new Map<string, { x0: number; y0: number; x1: number; y1: number }[]>()
  const out = new Set<string>()
  const order = [...items].sort((a, b) => Number(b.first) - Number(a.first) || b.links - a.links)
  for (const it of order) {
    if (out.size >= max && !it.first) break
    const box = { x0: it.x - it.w / 2 - 3, y0: it.y - 12, x1: it.x + it.w / 2 + 3, y1: it.y + 5 }
    const cells: string[] = []
    for (let cx = Math.floor(box.x0 / CELL); cx <= Math.floor(box.x1 / CELL); cx++) for (let cy = Math.floor(box.y0 / CELL); cy <= Math.floor(box.y1 / CELL); cy++) cells.push(`${cx},${cy}`)
    const hit = cells.some((c) => taken.get(c)?.some((o) => box.x0 < o.x1 && o.x0 < box.x1 && box.y0 < o.y1 && o.y0 < box.y1))
    if (hit && !it.first) continue
    for (const c of cells) (taken.get(c) ?? taken.set(c, []).get(c)!).push(box)
    out.add(it.title)
  }
  return out
}
const ease = (p: number): number => (p < 0.5 ? 4 * p * p * p : 1 - (-2 * p + 2) ** 3 / 2)

// The whole wiki as a map you can move around: drag the empty map to move it, drag a page to
// pull it (and what it links to) around, pinch or the mouse wheel (or ⌘/Ctrl + scroll) to zoom. A page picked flies to
// the middle of what the panel leaves free, with its links lit.
export function WikiCanvas({ graph: whole, selected, pending, only, panel }: { graph: Graph; selected?: string; pending: Set<string>; only: string | null; panel: boolean }): ReactNode {
  const [ref, size] = useSize()
  const graph = useMemo(() => forTheMap(whole), [whole])
  const { bodies, kick, frame } = useBodies(graph)
  const world = (t: string): Pos | undefined => {
    const b = bodies.get(t)
    return b && { x: b.x * SPREAD, y: b.y * SPREAD }
  }
  const [cam, setCam] = useState<Cam | null>(null)
  const camRef = useRef(cam)
  const anim = useRef(0)
  const [hover, setHover] = useState<string | null>(null)
  const [panning, setPanning] = useState(false)
  const [holding, setHolding] = useState<string | null>(null)
  const drag = useRef<{ x: number; y: number; cx: number; cy: number; moved: boolean; page?: string | null; missing?: boolean } | null>(null)
  const free = (): { w: number; h: number } => ({ w: size.w - (panel && size.w > 980 ? PANEL + 24 : 0), h: size.h })

  const fit = (): Cam => {
    let x0 = Infinity
    let x1 = -Infinity
    let y0 = Infinity
    let y1 = -Infinity
    for (const b of bodies.values()) (x0 = Math.min(x0, b.x * SPREAD)), (x1 = Math.max(x1, b.x * SPREAD)), (y0 = Math.min(y0, b.y * SPREAD)), (y1 = Math.max(y1, b.y * SPREAD))
    if (!isFinite(x0)) return { x: 0, y: 0, k: 1 }
    const a = free()
    const k = Math.max(MIN_K, Math.min((a.w - 260) / Math.max(1, x1 - x0), (a.h - 180) / Math.max(1, y1 - y0), 1.5))
    return { k, x: a.w / 2 - ((x0 + x1) / 2) * k, y: a.h / 2 - ((y0 + y1) / 2) * k }
  }
  // What the first frame is drawn with, before the effect that fits the map runs: the camera the fit
  // would give. A frame drawn with no camera is a frame with no map in it, and one a reload can leave
  // on screen until something else invalidates it.
  const first = (): Cam => {
    const f = fit()
    const p = selected ? world(selected) : undefined
    if (!p) return f
    const k = Math.max(f.k, 1.15)
    return { k, x: free().w / 2 - p.x * k, y: size.h / 2 - p.y * k }
  }
  const view = cam ?? (size.w ? first() : null)
  camRef.current = view
  const touched = useRef(false)
  const fly = (to: Cam, ms = 700): void => {
    touched.current = true
    cancelAnimationFrame(anim.current)
    const from = camRef.current
    if (!from) return setCam(to)
    const t0 = performance.now()
    const step = (t: number): void => {
      const e = ease(Math.min(1, (t - t0) / ms))
      setCam({ x: from.x + (to.x - from.x) * e, y: from.y + (to.y - from.y) * e, k: from.k + (to.k - from.k) * e })
      if (e < 1) anim.current = requestAnimationFrame(step)
    }
    anim.current = requestAnimationFrame(step)
  }
  const zoom = (f: number, at?: Pos): void => {
    const c = camRef.current
    if (!c) return
    touched.current = true
    const k = Math.max(MIN_K, Math.min(3, c.k * f))
    const p = at ?? { x: free().w / 2, y: size.h / 2 }
    setCam({ k, x: p.x - (p.x - c.x) * (k / c.k), y: p.y - (p.y - c.y) * (k / c.k) })
  }

  // the first look fits it all; then it follows the page that's open, and fits again when it closes
  const had = useRef<string | undefined>(undefined)
  const fitted = useRef('')
  useEffect(() => {
    if (!size.w) return
    const p = selected ? world(selected) : undefined
    const was = had.current
    had.current = selected
    const area = `${size.w}x${size.h}`
    // The window can take its real size after this screen mounts (a restart restores its bounds), and
    // a camera fitted for the old box leaves the whole map small in a corner of the new one. Fit again
    // while the person hasn't moved the map themselves.
    if (!fitted.current || (!touched.current && fitted.current !== area)) {
      fitted.current = area
      setCam(first())
      return
    }
    if (p) {
      const k = Math.max(camRef.current?.k ?? 1, 1.15)
      fly({ k, x: free().w / 2 - p.x * k, y: size.h / 2 - p.y * k })
    } else if (was && !panel) fly(fit())
  }, [selected, panel, size.w, size.h])
  useEffect(() => () => cancelAnimationFrame(anim.current), [])

  // scrolling moves it; pinching (or ⌘/Ctrl + scroll) zooms where the pointer is
  useEffect(() => {
    const el = ref.current
    if (!el) return
    const onWheel = (e: WheelEvent): void => {
      e.preventDefault()
      cancelAnimationFrame(anim.current)
      const r = el.getBoundingClientRect()
      // a mouse wheel (notches of 100 or 120, or lines) zooms too; a trackpad's two fingers move
      const wheel = e.deltaMode !== 0 || (e.deltaX === 0 && e.deltaY !== 0 && (Math.abs(e.deltaY) % 100 === 0 || Math.abs(e.deltaY) % 120 === 0))
      if (e.ctrlKey || e.metaKey || wheel) zoom(Math.exp(-(wheel ? Math.sign(e.deltaY) * 0.18 : e.deltaY * 0.012)), { x: e.clientX - r.left, y: e.clientY - r.top })
      else {
        const c = camRef.current
        if (c) setCam({ ...c, x: c.x - e.deltaX, y: c.y - e.deltaY })
      }
    }
    el.addEventListener('wheel', onWheel, { passive: false })
    return () => el.removeEventListener('wheel', onWheel)
  })

  const near = useMemo(() => {
    const m = new Map<string, Set<string>>()
    for (const [a, b] of graph.edges) (m.get(a) ?? m.set(a, new Set()).get(a)!).add(b), (m.get(b) ?? m.set(b, new Set()).get(b)!).add(a)
    return m
  }, [graph])
  const lit = holding ?? hover ?? selected ?? null
  const around = lit ? near.get(lit) : undefined
  const kindOf = new Map(graph.nodes.map((n) => [n.title, n.kind]))
  const shown = (t: string): boolean => !only || kindOf.get(t) === only

  const k = view?.k ?? 1
  // Where a page is drawn, before the camera's move: the map is one group the camera slides, so
  // moving the map changes one attribute instead of redrawing thousands of pages each frame.
  const at = (t: string): Pos | null => {
    const p = world(t)
    return p ? { x: p.x * k, y: p.y * k } : null
  }
  const scale = 0.8 + 0.2 * Math.min(k, 1.8)
  const many = graph.nodes.length > 40
  // a ring around each page to hover it by: on a map of thousands it costs more than it helps
  const crowded = graph.nodes.length > GROUPED_FROM
  const radius = (nd: Graph['nodes'][number]): number => (nd.title === selected || nd.title === holding ? 9 : 5 + Math.sqrt(nd.links) * 2.4) * scale
  const short = (t: string): string => (t.length > 28 ? `${t.slice(0, 26)}…` : t)
  // What's far off the screen isn't drawn: a big wiki is thousands of pages, most of them out of
  // view. The part drawn is the screen and one more screen around it, so moving the map redraws it
  // only when the view goes past that.
  const w = Math.max(size.w, 1)
  const h = Math.max(size.h, 1)
  const tx = view ? Math.floor(-view.x / w) : 0
  const ty = view ? Math.floor(-view.y / h) : 0
  const side = (p: Pos): number => (p.x < (tx - 1) * w ? 1 : p.x > (tx + 2) * w ? 2 : 0) | (p.y < (ty - 1) * h ? 4 : p.y > (ty + 2) * h ? 8 : 0)
  const pendingKey = [...pending].join('\n')
  const point = (nd: Graph['nodes'][number]) => ({
    ['data-page']: nd.title,
    ['data-missing']: nd.missing ? '1' : undefined,
    onPointerEnter: () => !drag.current && setHover(nd.title),
    onPointerLeave: () => setHover((h) => (h === nd.title ? null : h))
  })
  const dot = (nd: Graph['nodes'][number], i: number, p: Pos, o: { label: boolean; lit: boolean; dim: boolean; halo: boolean }): ReactNode => {
    const r = radius(nd)
    return (
      <g
        key={nd.title}
        {...point(nd)}
        className={`wk-node ${nd.missing ? 'is-missing' : ''} ${o.dim ? 'is-dim' : ''} ${o.lit ? 'is-lit' : ''} ${nd.title === selected ? 'is-sel' : ''} ${nd.title === holding ? 'is-held' : ''}`}
        style={{ ['--k' as string]: kindColor(nd.kind), ['--i' as string]: i }}
        transform={`translate(${p.x} ${p.y})`}
      >
        {pending.has(nd.title) && <circle className="wk-node__ping" r={r + 4} />}
        {o.halo && <circle className="wk-node__halo" r={r + 8} />}
        <circle className="wk-node__dot" r={r} />
        {o.label && (
          <text y={r + 15} textAnchor="middle">
            {short(nd.title)}
          </text>
        )}
      </g>
    )
  }
  // The whole map, as it is with nothing lit. Lighting a page doesn't touch it: a veil goes over
  // it and the lit page and its links are drawn again over the veil (below), so hovering over a
  // map of thousands of pages redraws a few dozen.
  const base = useMemo(() => {
    if (!view) return null
    const named = ((): Set<string> | null => {
      if (!many) return null
      const items: Parameters<typeof fitLabels>[0] = []
      for (const nd of graph.nodes) {
        const p = at(nd.title)
        if (!p || side(p)) continue
        const first = nd.title === selected
        if (!first && !(k > 1.05 || nd.links >= 3)) continue
        items.push({ title: nd.title, x: p.x, y: p.y + radius(nd) + 15, w: short(nd.title).length * 6.6, first, links: nd.links })
      }
      return fitLabels(items, MAX_LABELS * 9)
    })()
    return (
      <>
        <g className="wk-canvas__edges">
          {graph.edges.map(([a, b]) => {
            const p = at(a)
            const q = at(b)
            if (!p || !q || side(p) & side(q)) return null
            return <line key={`${a}\n${b}`} x1={p.x} y1={p.y} x2={q.x} y2={q.y} className={!shown(a) && !shown(b) ? 'is-dim' : ''} />
          })}
        </g>
        {/* The rings are all under the dots: one drawn with its own page covered the dots of the pages
            before it, and a click on a page opened its neighbor. */}
        <g>
          {graph.nodes.map((nd) => {
            const p = at(nd.title)
            if (!p || side(p) || (crowded && nd.title !== selected)) return null
            return <circle key={nd.title} {...point(nd)} className="wk-node__hit" cx={p.x} cy={p.y} r={radius(nd) + 12} />
          })}
        </g>
        {graph.nodes.map((nd, i) => {
          const p = at(nd.title)
          if (!p || side(p)) return null
          return dot(nd, i, p, { label: !named || named.has(nd.title), lit: false, dim: !shown(nd.title), halo: !crowded || nd.title === selected })
        })}
      </>
    )
    // the camera's x and y are left out on purpose: the group around this layer carries them
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [graph, frame, k, tx, ty, w, h, selected, holding, only, pendingKey, !!view])
  // The lit page and what it links to, over the veil, at full strength.
  const over = useMemo(() => {
    if (!view || !lit) return null
    const index = new Map(graph.nodes.map((n, i) => [n.title, i]))
    const ids = [lit, ...(around ?? [])].filter((t) => index.has(t))
    const items: Parameters<typeof fitLabels>[0] = []
    for (const t of ids) {
      const nd = graph.nodes[index.get(t)!]!
      const p = at(t)
      if (p) items.push({ title: t, x: p.x, y: p.y + radius(nd) + 15, w: short(t).length * 6.6, first: t === lit, links: nd.links })
    }
    const named = many ? fitLabels(items) : null
    const from = at(lit)
    return (
      <>
        <g className="wk-canvas__edges">
          {from &&
            ids.slice(1).map((t) => {
              const q = at(t)
              return q && <line key={t} x1={from.x} y1={from.y} x2={q.x} y2={q.y} className="is-hot" />
            })}
        </g>
        {ids.map((t) => {
          const i = index.get(t)!
          const nd = graph.nodes[i]!
          const p = at(t)
          return p && dot(nd, i, p, { label: !named || named.has(t), lit: t === lit, dim: !shown(t), halo: t === lit })
        })}
      </>
    )
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [base, lit, around])
  return (
    <div
      ref={ref}
      className={`wk-canvas ${panning ? 'is-panning' : ''} ${holding ? 'is-holding' : ''} ${many ? 'is-many' : ''}`}
      style={view ? { backgroundPosition: `${view.x}px ${view.y}px`, backgroundSize: `${26 * k}px ${26 * k}px` } : undefined}
      onPointerDown={(e) => {
        if (!view || e.button !== 0) return
        cancelAnimationFrame(anim.current)
        const hit = (e.target as Element).closest('[data-page]')
        drag.current = { x: e.clientX, y: e.clientY, cx: view.x, cy: view.y, moved: false, page: hit?.getAttribute('data-page'), missing: !!hit?.getAttribute('data-missing') }
        e.currentTarget.setPointerCapture(e.pointerId)
      }}
      onPointerMove={(e) => {
        const d = drag.current
        if (!d || !view) return
        const dx = e.clientX - d.x
        const dy = e.clientY - d.y
        if (!d.moved && Math.hypot(dx, dy) > 4) {
          d.moved = true
          if (d.page) (used('wiki_map_drag'), setHolding(d.page))
          else setPanning(true)
        }
        if (!d.moved) return
        touched.current = true
        if (d.page) {
          // the page follows the pointer; its links pull the others after it
          const b = bodies.get(d.page)
          const r = ref.current!.getBoundingClientRect()
          if (b) {
            b.held = true
            b.x = (e.clientX - r.left - view.x) / view.k / SPREAD
            b.y = (e.clientY - r.top - view.y) / view.k / SPREAD
            kick(0.5)
          }
        } else setCam({ ...view, x: d.cx + dx, y: d.cy + dy })
      }}
      onPointerUp={() => {
        const d = drag.current
        drag.current = null
        setPanning(false)
        setHolding(null)
        if (!d) return
        if (d.moved && d.page) {
          const b = bodies.get(d.page)
          if (b) b.held = false
          kick(0.5)
        } else if (!d.moved) {
          // a click: on a page opens it; on the empty map closes what's open
          if (d.page) used('wiki_map_page')
          if (d.page) navigate({ kind: 'wiki', title: d.page, ...(d.missing ? { edit: true } : {}) })
          else if (panel) navigate({ kind: 'wiki' })
        }
      }}
    >
      {view && (
        <svg width={size.w} height={size.h}>
          <g transform={`translate(${view.x} ${view.y})`}>{base}</g>
          {/* a page lit: a veil over the map, and the page and its links drawn again over the veil;
              the thousands of pages under it stay as they were, so nothing of them is redrawn */}
          {over && (
            <g className="wk-canvas__over">
              <rect className="wk-canvas__veil" width={size.w} height={size.h} />
              <g transform={`translate(${view.x} ${view.y})`}>{over}</g>
            </g>
          )}
        </svg>
      )}
      <div className="wk-zoom" data-use="wiki_map_zoom" onPointerDown={(e) => e.stopPropagation()} style={{ right: panel && size.w > 980 ? PANEL + 40 : 16 }}>
        <button title={L('ui.wiki.zoomOut')} onClick={() => zoom(1 / 1.3)}>
          −
        </button>
        <button title={L('ui.wiki.showAll')} onClick={() => fly(fit(), 500)}>
          <svg width="13" height="13" viewBox="0 0 13 13" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round">
            <path d="M1.5 4.5v-3h3M8.5 1.5h3v3M11.5 8.5v3h-3M4.5 11.5h-3v-3" />
          </svg>
        </button>
        <button title={L('ui.wiki.zoomIn')} onClick={() => zoom(1.3)}>
          +
        </button>
      </div>
    </div>
  )
}

// ---------- the place: the map, and a panel over it ----------

export function WikiView(): ReactNode {
  const view = useStore((s) => s.view)
  const admin = useStore(amAdmin)
  // A text asked back opens the editor anew, also over the same one.
  const asks = useSyncExternalStore(onAsked, timesAsked)
  // So does another account: nothing of what was being written is for it.
  const account = useStore(wikiAccount)
  if (view?.kind !== 'wiki') return null
  if (view.edit && (view.title !== undefined || (admin && configures()))) return <WikiEditor key={`${view.title === undefined ? 'schema' : 'edit'}:${asks}:${account}:${view.title ?? ''}`} title={view.title} />
  return <WikiShell view={view} />
}

// The search shortcut as the keyboard in front of the person says it (a browser on a server included).
const SEARCH_KEY = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.userAgent) ? '⌘K' : 'Ctrl K'

function WikiShell({ view }: { view: WikiViewState }): ReactNode {
  const rev = useStore((s) => s.wikiRev)
  const readScope = useStore(answerScope)
  const decisionScope = useStore(adminAnswerScope)
  const { lost, onRetry, value: data = null, why } = useAnswer(readWiki, rev, isRefusal)
  const admin = useStore(reportAdmin)
  const [searching, setSearching] = useState(false)
  const [settings, setSettings] = useState(false)
  const [dropping, setDropping] = useState(0)
  const [notKept, setNotKept] = useState<{ files: FileNotKept[]; scope: string | null }>({ files: [], scope: null })
  const [only, setOnly] = useState<string | null>(null)
  const [pending, setPending] = useState<{ list: WikiChange[]; error: string; loaded: boolean; scope: string | null }>({
    list: [], error: '', loaded: false, scope: readScope
  })
  const [reading, setReading] = useState<WikiSource[]>([])
  const [curated, sourced, configured, importing] = [serves('wikiChanges'), takesSources(), configures(), imports()]
  const reviewable = serves('wikiReview') && (admin || onPostgres())
  useEffect(() => {
    let live = true
    const current = (): boolean => live && readScope !== null && getState().wikiRev === rev && answerScope(getState()) === readScope
    if (!curated || !current()) { return }
    const cleared = { list: [], error: '', loaded: false, scope: readScope }
    void Promise.all([call('wikiChanges', { state: 'pending' }), call('wikiChanges', { state: 'conflict' })]).then(
      ([a, b]) => {
        if (current()) { setPending({ list: [...a, ...b].filter((c) => c.by !== 'review'), error: '', loaded: true, scope: readScope }) }
      },
      (e: Error) => {
        if (!current()) { return }
        // While the list stays, so does what a change in it said.
        setPending((was) => ({ ...(isRefusal(e) || was.scope !== readScope ? cleared : was), error: e.message }))
      }
    )
    return () => { live = false }
  }, [rev, curated, readScope])
  // Only the desktop curator processes sources in the background.
  useEffect(() => {
    if (sourced && !onPostgres()) void call('wikiSources').then(
      (list) => setReading(list.filter((s) => s.status === 'reading')),
      () => setReading([])
    )
  }, [rev, sourced])
  const panel = !!(view.title || view.source || view.tab)
  // The panel over the whole map, to read a long page; it stays wide from page to page until it's shrunk or closed.
  const [wide, setWide] = useState(false)
  useEffect(() => void (!panel && setWide(false)), [panel])
  const close = (): void => navigate({ kind: 'wiki' })
  // Held here, and not where a source is added: a file dropped on the map may be sent again from the sources.
  const requests = useRef(new WikiRequests())
  const [imported, setImported] = useState<WikiImport | { error: string } | 'busy' | null>(null)
  const startImport = (): void => {
    const failed = (e: Error): void => setImported({ error: e.message.replace(/^Error invoking remote method '[^']+': (Error: )?/, '') })
    // On a server the vault is on the person's computer, not there: it goes up as a .zip.
    const upload = window.tucano.upload
    if (upload) {
      const input = document.createElement('input')
      input.type = 'file'
      input.accept = '.zip,application/zip'
      input.onchange = () => {
        const file = input.files?.[0]
        if (!file) return
        setSettings(false)
        setImported('busy')
        void upload(file).then((path) => call('wikiImportZip', { path })).then(setImported, failed)
      }
      input.click()
      return
    }
    const pick = (window.tucano as unknown as { pickFolder?: () => Promise<string | null> }).pickFolder
    void pick?.().then((dir) => {
      if (!dir) return
      setSettings(false)
      setImported('busy')
      void call('wikiImport', { dir }).then(setImported, (e: Error) => setImported({ error: e.message.replace(/^Error invoking remote method '[^']+': (Error: )?/, '') }))
    })
  }

  // ⌘K is this search's here, and only with a window over the wiki does it go on to the app's (App.tsx): both would open.
  // Captured, or the app could hear it first.
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (!(e.metaKey || e.ctrlKey) || e.key.toLowerCase() !== 'k') {
        return
      }
      if (hasWindowOver()) {
        setSearching(false)
        return
      }
      e.preventDefault()
      e.stopPropagation()
      // The one that closed the app's search, still held down, doesn't open this one.
      if (!e.repeat) {
        setSearching(true)
      }
    }
    window.addEventListener('keydown', onKey, true)
    return () => {
      window.removeEventListener('keydown', onKey, true)
    }
  }, [])

  // / searches too, N writes a new page, E edits the open one, Esc closes the panel. A window over the wiki leaves the
  // letters to the page, and so do the bell's list and a menu: behind any of them, they do nothing.
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      const typing = (e.target as HTMLElement | null)?.closest('input, textarea, select, [contenteditable]')
      if (typing || e.metaKey || e.ctrlKey || e.altKey || searching || settings) return
      if (e.key !== 'Escape' && isPageBehind()) {
        return
      }
      // Both go to a field, which the key still held down would write in.
      if (e.key === '/' || e.key.toLowerCase() === 'n') {
        dropRepeats(e)
      }
      if (e.key === '/') setSearching(true)
      else if (e.key.toLowerCase() === 'n') navigate({ kind: 'wiki', edit: true, title: '' })
      else if (e.key.toLowerCase() === 'e' && view.title) navigate({ kind: 'wiki', title: view.title, edit: true })
      else if (e.key === 'Escape' && wide) setWide(false)
      else if (e.key === 'Escape' && panel) close()
      else return
      e.preventDefault()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  })

  // The sources say what wasn't saved. Whoever left the screen meanwhile is told wherever they are.
  const bringIn = async (files: File[], to?: View): Promise<void> => {
    const goOn = goOnFromHere(takesSources)
    if (!goOn.current()) {
      return
    }
    const sent = await sendFiles(files, { isCurrent: goOn.current, read: readFile, requests: requests.current }).catch((error: unknown) => {
      goOn.finish()
      throw error
    })
    const where = goOn.finish(to)
    if (where === 'expired') {
      return
    }
    const scope = answerScope(getState())
    setNotKept((was) => ({ files: notKeptAfter(was.scope === scope ? was.files : [], sent), scope }))
    const whys = whyNotKept(sent)
    if (where === 'away' && whys.length > 0) {
      toast(whys.join(' '))
    }
  }
  const drop = {
    onDragEnter: (e: React.DragEvent) => e.dataTransfer.types.includes('Files') && setDropping((n) => n + 1),
    onDragLeave: () => setDropping((n) => Math.max(0, n - 1)),
    onDragOver: (e: React.DragEvent) => e.dataTransfer.types.includes('Files') && e.preventDefault(),
    onDrop: (e: React.DragEvent) => {
      e.preventDefault()
      setDropping(0)
      const fs = [...e.dataTransfer.files]
      if (fs.length > 0) {
        void bringIn(fs, { kind: 'wiki', tab: 'sources' })
      }
    }
  }

  const count = data?.pages.length ?? 0
  const links = data?.graph.edges.length ?? 0
  const pendingRows = readScope !== null && pending.scope === readScope ? pending.list : undefined
  const touched = useMemo(() => new Set(pendingRows?.flatMap((c) => c.ops.map((o) => o.page))), [pendingRows])
  const kinds = useMemo(() => {
    const m = new Map<string, number>()
    for (const p of data?.pages ?? []) m.set(p.kind, (m.get(p.kind) ?? 0) + 1)
    const list = [...m.entries()].sort((a, b) => b[1] - a[1])
    setKinds(list)
    return list
  }, [data])
  // On PostgreSQL all members can read findings. Only administrators run a review and decide proposals.
  let curating: ReactNode = null
  // Here, and not in the list of proposals: whoever suggests a page gets to it from another panel, which goes.
  const focus = useRowFocus<HTMLElement>()
  if (view.tab === 'review' && reviewable) curating = <WikiReviewPane />
  if (view.tab === 'pending' && curated) {
    if (!admin) curating = <div className="wk-pane"><AdminOnly>{L('ui.wiki.onlyAnAdminDecidesTheCurators')}</AdminOnly></div>
    else if (decisionScope !== null && pendingRows !== undefined) {
      if (pending.loaded) { curating = <WikiPending key={decisionScope} scope={decisionScope} list={pendingRows} change={view.change} lost={pending.error} focus={focus} /> }
      else if (pending.error) { curating = <div className="wk-pane"><p className="field__error" ref={focus.title} role="alert" tabIndex={-1}>{pending.error}</p></div> }
    }
  }
  const content = view.source && sourced ? <WikiSourceView key={view.source} id={view.source} /> : view.title ? <WikiPageView key={view.title} title={view.title} data={data} /> : view.tab === 'sources' && sourced ? <WikiSources bringIn={bringIn} notKept={notKept.scope === readScope ? notKept.files : []} requests={requests} /> : curating
  // With nothing else to show, in the middle of where the map would be.
  const bare = !data && !panel
  const unread = lost > 0 && (
    <NoAnswerCame
      {...(bare ? { buttonClassName: 'btn', render: (reason: ReactNode, again: ReactNode) => <div className="wk-empty" role="alert"><p>{reason}</p>{again}</div> } : { className: 'note note--error wk-lost wk-lost--map' })}
      lost={lost}
      onRetry={onRetry}
      text={why}
      tryAgain={L('ui.wiki.tryAgain')}
    />
  )

  return (
    <Sheet
      fill
      title={L('ui.wiki.wiki')}
      lede={
        count > 0
          ? [count === 1 ? L('ui.wiki.n1Page') : L('ui.wiki.countPages', { count }), links === 1 ? L('ui.wiki.n1Link') : L('ui.wiki.linksLinks', { links })].join(' · ')
          : L('ui.wiki.whatYouAndYourTeamKnowAs')
      }
      actions={
        <>
          {kinds.length > 1 && (
            <div className="wk-kinds" role="group" aria-label={L('ui.wiki.showOnlyOneKind')}>
              {kinds.slice(0, 6).map(([k, n]) => (
                <button key={k} className={only === k ? 'is-on' : only ? 'is-dim' : ''} style={{ ['--k' as string]: kindColor(k) }} title={only === k ? L('ui.wiki.showAll2') : `${k} · ${n}`} onClick={() => setOnly(only === k ? null : k)}>
                  <i />
                  {k}
                </button>
              ))}
            </div>
          )}
          <button className="wk-search-btn" title={L('ui.wiki.searchSearchkey', { searchKey: SEARCH_KEY })} onClick={() => setSearching(true)}>
            <Icon name="search" size={14} />
            <kbd>{SEARCH_KEY}</kbd>
          </button>
          {admin && configured && (
            <button className="btn btn--ghost btn--sm wk-icon-btn" title={L('ui.wiki.wikiSettings')} onClick={() => setSettings(true)}>
              <Icon name="gear" size={15} />
            </button>
          )}
          {data?.git?.readOnly && (
            <span className="wk-ro" title={L('ui.wiki.repositoryKeyIsReadOnlyWiki')}>
              <Icon name="lock" size={12} /> {L('ui.wiki.readOnly')}
            </span>
          )}
          <button className="btn btn--primary btn--sm" disabled={!!data?.git?.readOnly} title={data?.git?.readOnly ? L('ui.wiki.wikiIsReadOnly') : L('ui.wiki.newPageN')} onClick={() => navigate({ kind: 'wiki', edit: true, title: '' })}>
            <Icon name="plus" size={14} /> {L('ui.wiki.newPage')}
          </button>
        </>
      }
    >
      {admin && ((pendingRows?.length ?? 0) > 0 || reading.length > 0 || (reviewable && (data?.findings ?? 0) > 0)) && (
        <div className="cal-watch wk-watch">
          {(pendingRows?.length ?? 0) > 0 && <span className="cal-watch__label">{L('ui.wiki.waitingForYou')}</span>}
          {pendingRows?.slice(0, 3).map((c) => (
            <button key={c.id} className="cal-watch__chip wk-watch__chip wk-watch__chip--pending" onClick={() => navigate({ kind: 'wiki', tab: 'pending' })}>
              <i />
              <span>{c.reason || [...new Set(c.ops.map((o) => o.page))].join(', ')}</span>
            </button>
          ))}
          {pendingRows && pendingRows.length > 3 && (
            <button className="cal-watch__chip" onClick={() => navigate({ kind: 'wiki', tab: 'pending' })}>
              {L('ui.wiki.pendingcount', { pendingCount: pendingRows.length - 3 })}
            </button>
          )}
          {reading.map((s) => (
            <button key={s.id} className="cal-watch__chip wk-watch__chip" onClick={() => navigate({ kind: 'wiki', source: s.file })}>
              <span className="wk-spin" />
              <span>{L('ui.wiki.readingTitle', { title: s.title })}</span>
            </button>
          ))}
          {reviewable && (data?.findings ?? 0) > 0 && (
            <button className="cal-watch__chip wk-watch__chip wk-watch__chip--care" onClick={() => navigate({ kind: 'wiki', tab: 'review' })}>
              <i />
              {data!.findings === 1 ? L('ui.wiki.n1ThingToLookAfter') : L('ui.wiki.findingsThingsToLookAfter', { findings: data!.findings })}
            </button>
          )}
        </div>
      )}

      {data && <WikiHeritage held={data.held ?? []} notice={!!data.heritage} />}
      <WhatCame lost={lost} name={L('ui.wiki.wiki')}>
        {!bare && unread}
        {/* Dropping a file in brings in a source: only where sources are taken. */}
        <div className="wk-stage" {...(sourced ? drop : {})}>
          {bare && unread}
          {data && count === 0 && !panel ? <WikiEmpty {...(importing ? { onImport: startImport } : {})} /> : data && <WikiCanvas graph={data.graph} selected={view.title} pending={touched} only={only} panel={panel} />}
          {panel && content && (
            <aside className={`wk-panel ${wide ? 'is-wide' : ''}`} ref={focus.around} key={JSON.stringify([view.title, view.tab, view.source])}>
              <div className="wk-panel__tools">
                <button
                  className="wk-panel__btn"
                  title={wide ? L('ui.wiki.backBesideTheMap') : L('ui.wiki.expand')}
                  aria-pressed={wide}
                  onClick={() => setWide(!wide)}
                >
                  <Icon name={wide ? 'shrink' : 'expand'} size={14} />
                </button>
                <button className="wk-panel__btn" title={L('ui.wiki.closeEsc')} onClick={close}>
                  <Icon name="x" size={15} />
                </button>
              </div>
              {content}
            </aside>
          )}
          {dropping > 0 && (
            <div className="wk-drop">
              <div>
                <Icon name="down" size={22} />
                <b>{L('ui.wiki.dropToBringItIntoTheWiki')}</b>
                <small>{L('ui.wiki.pdfWordSpreadsheetOrText')}</small>
              </div>
            </div>
          )}
        </div>
      </WhatCame>

      {(sourced || (admin && curated) || reviewable) && (
        <footer className="cal-foot wk-foot">
          {sourced && (
            <button className="text-btn" onClick={() => navigate({ kind: 'wiki', tab: 'sources' })}>
              <Icon name="book" size={13} /> {sourcesOf(data)}
            </button>
          )}
          {admin && curated && (
            <button className="text-btn" onClick={() => navigate({ kind: 'wiki', tab: 'pending' })}>
              <Icon name="hand" size={13} /> {L('ui.wiki.curatorsChanges')}
            </button>
          )}
          {reviewable && (
            <button className="text-btn" onClick={() => navigate({ kind: 'wiki', tab: 'review' })}>
              <Icon name="shield" size={13} /> {L('ui.wiki.reviewTheWiki')}
            </button>
          )}
          <span className="grow" />
          {sourced && <span>{L('ui.wiki.dragAFileHereToBringItIn')}</span>}
        </footer>
      )}
      {searching && <WikiSearch pages={data?.pages ?? []} onClose={() => setSearching(false)} />}
      {admin && configured && settings && <WikiSettingsDialog data={data} onClose={() => setSettings(false)} onImport={startImport} />}
      {imported && <ImportResult result={imported} onClose={() => setImported(null)} />}
    </Sheet>
  )
}

function WikiEmpty({ onImport }: { onImport?: () => void }): ReactNode {
  // a little constellation, to show what it becomes
  const dots = [
    [120, 70, 'rose'],
    [210, 40, 'indigo'],
    [290, 95, 'teal'],
    [190, 135, 'amber'],
    [70, 140, 'violet'],
    [330, 30, 'indigo']
  ] as const
  const lines = [
    [0, 1],
    [1, 2],
    [1, 3],
    [0, 3],
    [0, 4],
    [2, 5],
    [1, 5]
  ]
  return (
    <div className="wk-empty">
      <svg viewBox="0 0 400 170" className="wk-empty__art">
        {lines.map(([a, b]) => (
          <line key={`${a}${b}`} x1={dots[a!]![0]} y1={dots[a!]![1]} x2={dots[b!]![0]} y2={dots[b!]![1]} />
        ))}
        {dots.map(([x, y, c], i) => (
          <circle key={i} cx={x} cy={y} r={i === 1 ? 11 : 7} style={{ fill: `var(--c-${c})`, ['--i' as string]: i }} />
        ))}
      </svg>
      <h2>{L('ui.wiki.sharedKnowledgeLinkedTogether')}</h2>
      <p>
        {L('ui.wiki.linkPeopleProjectsAndDecisions')}
      </p>
      <div className="wk-empty__actions">
        <button className="btn btn--primary" onClick={() => navigate({ kind: 'wiki', edit: true, title: '' })}>
          <Icon name="edit" size={14} /> {L('ui.wiki.writeTheFirstPage')}
        </button>
        {onImport && (
          <button className="btn" onClick={onImport}>
            <Icon name="folder" size={14} /> {L('ui.wiki.importFromObsidian')}
          </button>
        )}
      </div>
      {onImport && <small className="muted">{L('ui.wiki.importAnObsidianVaultWith')}</small>}
    </div>
  )
}

// What came in from a vault: how much, of what kinds, and what to look at next.
function ImportResult({ result, onClose }: { result: WikiImport | { error: string } | 'busy'; onClose: () => void }): ReactNode {
  return (
    <div className="modal" onMouseDown={(e) => e.target === e.currentTarget && result !== 'busy' && onClose()}>
      <div className="form-modal wk-settings wk-import">
        {result === 'busy' ? (
          <div className="wk-import__busy">
            <span className="wk-spin" />
            <b>{L('ui.wiki.importingNotes')}</b>
            <small className="muted">{L('ui.wiki.copyingTheFoldersAndReading')}</small>
          </div>
        ) : 'error' in result ? (
          <>
            <header>
              <h2>{L('ui.wiki.couldntImport')}</h2>
            </header>
            <p className="field__error">{result.error}</p>
            <div className="wk-row">
              <button className="btn btn--sm" onClick={onClose}>
                {L('ui.wiki.close')}
              </button>
            </div>
          </>
        ) : (
          <>
            <header>
              <h2>{L('ui.wiki.fromIsIn', { from: result.from })}</h2>
            </header>
            <div className="wk-import__stats">
              <span>
                <b>{result.pages}</b>
                {result.pages === 1 ? L('ui.wiki.note') : L('ui.wiki.notes')}
              </span>
              <span>
                <b>{result.links}</b>
                {result.links === 1 ? L('ui.wiki.link') : L('ui.wiki.links')}
              </span>
              <span>
                <b>{result.attachments}</b>
                {result.attachments === 1 ? L('ui.wiki.attachment') : L('ui.wiki.attachments')}
              </span>
            </div>
            {result.kinds.length > 0 && (
              <div className="wk-page__chips">
                {result.kinds.slice(0, 10).map(([k, n]) => (
                  <span key={k} className="wk-pill" style={{ ['--k' as string]: kindColor(k) }}>
                    <i />
                    {k} · {n}
                  </span>
                ))}
              </div>
            )}
            <small className="muted">
              {L('ui.wiki.agentsCanNowReadAndCiteThese')}
              {result.missing > 0 && ' ' + L('ui.wiki.missingLinksPointToNotes', { missing: result.missing })}
              {result.skipped.length > 0 && ' ' + L('ui.wiki.skippedcountFilesWereAlready', { skippedCount: result.skipped.length })}
            </small>
            <div className="wk-row">
              <button className="btn btn--primary btn--sm" onClick={onClose}>
                {L('ui.wiki.viewMap')}
              </button>
              <button className="btn btn--ghost btn--sm" onClick={() => (onClose(), navigate({ kind: 'wiki', tab: 'review' }))}>
                {L('ui.wiki.reviewImportedPages')}
              </button>
            </div>
          </>
        )}
      </div>
    </div>
  )
}

// ---------- search ----------

export function WikiSearch({ pages, onClose }: { pages: WikiPageInfo[]; onClose: () => void }): ReactNode {
  const [q, setQ] = useState('')
  const [hits, setHits] = useState<WikiHit[] | null>(null)
  const [at, setAt] = useState(0)
  const input = useRef<HTMLInputElement>(null)
  const close = useRef(onClose)
  useLayoutEffect(() => {
    close.current = onClose
  }, [onClose])
  // As Enter picks, the keyboard goes back to what had it, such as the button that opened this, which that same Enter would
  // press. The field keeps the press from it (`preventDefault`), and this keeps what is said of one still held down.
  useLayoutEffect(followEnter, [])
  // On the page, not in the field: a click beside it, or Tab, takes the keyboard out of it. It gives the field the keyboard
  // too: with `autoFocus`, the field would have it by then, and there would be nothing to give it back to.
  useLayoutEffect(
    () =>
      takeKeyboard(input.current, () => {
        close.current()
      }),
    []
  )
  useEffect(() => {
    setAt(0)
    if (!q.trim()) return setHits(null)
    let active = true
    setHits(null)
    const t = setTimeout(() => void call('wikiSearch', { q }).then(
      (h) => { if (active) setHits(h) },
      () => { if (active) setHits([]) }
    ), 120)
    return () => { active = false; clearTimeout(t) }
  }, [q])
  const titleHits = q.trim() ? pages.filter((p) => fold(p.title).includes(fold(q))) : []
  const rows: { title: string; kind: string; snippet?: string }[] = q.trim()
    ? [...titleHits.map((p) => ({ title: p.title, kind: p.kind, snippet: p.summary })), ...(hits ?? []).filter((h) => !titleHits.some((p) => p.title === h.title))]
    : [...pages].sort((a, b) => b.updatedAt - a.updatedAt).slice(0, 7).map((p) => ({ title: p.title, kind: p.kind, snippet: p.summary }))
  // The last one the arrows reach: past the pages, writing a new one, which is there once something is typed.
  const last = q.trim() ? rows.length : Math.max(rows.length - 1, 0)
  // The list gets shorter while it is open, as someone deletes a page.
  const marked = Math.min(at, last)
  const open = (title = ''): void => {
    const typed = q.trim()
    // Nothing to open: the pages may still be on their way, and closing would look as if one had been picked.
    if (title === '' && typed === '') {
      return
    }
    onClose()
    navigate(title === '' ? { kind: 'wiki', title: typed, edit: true } : { kind: 'wiki', title })
  }
  return (
    <div className="modal wk-palette-back" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="wk-palette">
        <div className="wk-palette__input">
          <Icon name="search" size={16} />
          <input
            ref={input}
            placeholder={L('ui.wiki.searchAPersonAProjectADecision')}
            value={q}
            onChange={(e) => setQ(e.target.value)}
            onKeyDown={(e) => {
              if (isHeldOrComposing(e.nativeEvent)) {
                return
              }
              if (e.key === 'ArrowDown') (e.preventDefault(), setAt(Math.min(marked + 1, last)))
              else if (e.key === 'ArrowUp') (e.preventDefault(), setAt(Math.max(marked - 1, 0)))
              else if (e.key === 'Enter') {
                e.preventDefault()
                open(rows[marked]?.title)
              }
            }}
          />
          <kbd>esc</kbd>
        </div>
        <div className="wk-palette__list">
          {!q.trim() && rows.length > 0 && <div className="wk-palette__label">{L('ui.wiki.recentlyUpdated')}</div>}
          {rows.map((r, i) => (
            <button key={r.title} className={`wk-palette__row ${i === marked ? 'is-on' : ''}`} style={{ ['--k' as string]: kindColor(r.kind) }} onMouseEnter={() => setAt(i)} onClick={() => open(r.title)}>
              <i />
              <span>
                <b>{r.title}</b>
                {r.snippet && (
                  <small>
                    <Markdown urlTransform={safeUrl} allowedElements={['p', 'strong', 'em']} unwrapDisallowed>
                      {r.snippet}
                    </Markdown>
                  </small>
                )}
              </span>
              <em>{r.kind}</em>
            </button>
          ))}
          {q.trim() && (
            <button className={`wk-palette__row wk-palette__new ${marked === rows.length ? 'is-on' : ''}`} onMouseEnter={() => setAt(rows.length)} onClick={() => open()}>
              <Icon name="plus" size={14} />
              <span>
                <b>{L('ui.wiki.writeQ', { q: q.trim() })}</b>
                <small>{rows.length ? L('ui.wiki.newPageWithThatTitle') : L('ui.wiki.nothingByThatNameYet')}</small>
              </span>
            </button>
          )}
        </div>
      </div>
    </div>
  )
}

// ---------- settings ----------

function WikiSettingsDialog({ data, onClose, onImport }: { data: WikiData | null; onClose: () => void; onImport: () => void }): ReactNode {
  const s = useStore((st) => st.settings)
  const capture = s.wikiCapture !== false
  const edits = s.wikiEdits ?? 'approve'
  const [dir, setDir] = useState(data?.dir ?? '')
  const [error, setError] = useState('')
  const pick = (window.tucano as unknown as { pickFolder?: () => Promise<string | null> }).pickFolder
  const move = (to: string | null): void => void call('setWikiDir', { dir: to }).then((d) => (setDir(d), setError('')), (e: Error) => setError(e.message))
  useEffect(() => {
    // Not the one that closed the app's search over it (App.tsx).
    const onKey = (e: KeyboardEvent): void => void (e.key === 'Escape' && !e.defaultPrevented && onClose())
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  })
  return (
    <div className="modal" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="form-modal wk-settings">
        <header>
          <h2>{L('ui.wiki.wikiSettings')}</h2>
          <button className="btn btn--ghost btn--sm wk-icon-btn" onClick={onClose}>
            <Icon name="x" size={15} />
          </button>
        </header>

        {serves('updateSettings', 'wikiApplyWaiting') && <section>
          <h4>{L('ui.wiki.curator2')}</h4>
          <div className="wk-setting">
            <span>
              <b>{L('ui.wiki.captureConversations')}</b>
              <small>{L('ui.wiki.saveDecisionsFactsAndResults')}</small>
            </span>
            <Toggle on={capture} onChange={(v) => updateSettings({ wikiCapture: v })} />
          </div>
          <div className="wk-setting">
            <span>
              <b>{L('ui.wiki.existingPageEdits')}</b>
              <small>{L('ui.wiki.newPagesSaveImmediatelyAutomatic')}</small>
            </span>
            <div className="segmented">
              <button className={edits === 'approve' ? 'is-active' : ''} onClick={() => updateSettings({ wikiEdits: 'approve' })}>
                {L('ui.wiki.askForApproval')}
              </button>
              <button className={edits === 'auto' ? 'is-active' : ''} onClick={() => (updateSettings({ wikiEdits: 'auto' }), void call('wikiApplyWaiting', {}).catch((e: Error) => setError(e.message)))}>
                {L('ui.wiki.automatic')}
              </button>
            </div>
          </div>
          <div className="wk-setting">
            <span>
              <b>{L('ui.wiki.weeklyReview')}</b>
              <small>{L('ui.wiki.findConflictsOutdatedFacts')}</small>
            </span>
            <Toggle on={s.wikiReview === 'weekly'} onChange={(v) => updateSettings({ wikiReview: v ? 'weekly' : 'off' })} />
          </div>
        </section>}

        {serves('setWikiDir') && <section>
          <h4>{L('ui.wiki.storageFolder')}</h4>
          <code className="wk-folder" title={dir}>
            <Icon name="folder" size={14} />
            {dir.replace(/^\/Users\/[^/]+/, '~')}
          </code>
          <small className="muted">{L('ui.wiki.markdownFilesCompatibleWith')}</small>
          <div className="wk-row">
            {data && !data.server && serves('openWikiFolder') && (
              <button className="btn btn--sm" onClick={() => void call('openWikiFolder')}>
                {L('ui.wiki.openFolder')}
              </button>
            )}
            {pick && !data?.git && (
              <button
                className="btn btn--sm"
                onClick={() =>
                  void pick().then((p) => {
                    if (!p) return
                    void confirmDialog({
                      title: L('ui.wiki.changeTheWikisFolder'),
                      body: L('ui.wiki.wikiWillShowWhatsInPThePages', { p }),
                      confirm: L('ui.wiki.useThisFolder')
                    }).then((ok) => {
                      if (ok) move(p)
                    })
                  })
                }
              >
                {L('ui.wiki.changeFolder')}
              </button>
            )}
            {s.wikiDir && !data?.git && (
              <button className="btn btn--ghost btn--sm" onClick={() => move(null)}>
                {L('ui.wiki.useDefaultFolder')}
              </button>
            )}
          </div>
          {serves('wikiGitStatus', 'wikiGitSetup', 'wikiGitTest', 'wikiGitConnect', 'wikiGitSync', 'wikiGitDisconnect') && <GitSync dir={dir} onDir={setDir} />}
        </section>}

        {imports() && <section>
          <h4>{L('ui.wiki.import')}</h4>
          <div className="wk-setting">
            <span>
              <b>{L('ui.wiki.importAnObsidianVault')}</b>
              <small>
                {window.tucano.upload
                  ? L('ui.wiki.uploadAZippedVaultToCopy')
                  : L('ui.wiki.copyNotesFoldersLinksAnd')}
              </small>
            </span>
            <button className="btn btn--sm" onClick={onImport}>
              {L('ui.wiki.import2')}
            </button>
          </div>
        </section>}

        {error && <small className="field__error">{error}</small>}
        <section>
          <h4>{L('ui.wiki.pageRules')}</h4>
          <div className="wk-setting">
            <span>
              <b>{L('ui.wiki.wikiSchema')}</b>
              <small>{onPostgres() ? L('ui.wiki.schemaInstructions') : L('ui.wiki.pageTypesAndWritingRules')}</small>
            </span>
            <button className="btn btn--sm" onClick={() => (onClose(), navigate({ kind: 'wiki', edit: true }))}>
              {L('ui.wiki.edit')}
            </button>
          </div>
        </section>
      </div>
    </div>
  )
}

// ---------- the folder in a git repository ----------

const hostName = (h?: string): string => (h === 'github' ? 'GitHub' : h === 'gitlab' ? 'GitLab' : h === 'bitbucket' ? 'Bitbucket' : h === 'gitea' ? 'Gitea' : '')
const errText = (e: Error): string => e.message.replace(/^Error invoking remote method '[^']+': (Error: )?/, '')

// Ajustes da wiki › A pasta › Sincronizar com git: the address, the deploy key, a test, then connected.
function GitSync({ dir, onDir }: { dir: string; onDir: (d: string) => void }): ReactNode {
  const rev = useStore((s) => s.wikiRev)
  const [st, setSt] = useState<WikiGitStatus | null>(null)
  const [open, setOpen] = useState(false)
  const [url, setUrl] = useState('')
  const [busy, setBusy] = useState<'' | 'setup' | 'test' | 'connect' | 'sync'>('')
  const [error, setError] = useState('')
  const [copied, setCopied] = useState(false)
  const [test, setTest] = useState<WikiGitTest | null>(null)
  const [now, setNow] = useState(Date.now())
  useEffect(() => void call('wikiGitStatus').then(setSt, () => {}), [rev])
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 15_000)
    return () => clearInterval(t)
  }, [])
  if (!st) return null
  const run = <T,>(what: typeof busy, p: Promise<T>, then?: (v: T) => void): void => {
    setBusy(what)
    setError('')
    void p.then(
      (v) => (then?.(v), setBusy('')),
      (e: Error) => (setError(errText(e)), setBusy(''))
    )
  }
  const shownTest = test ?? st.test ?? null
  const setup = st.setup

  if (st.state === 'off' && !open)
    return (
      <div className="wk-setting wk-git">
        <span>
          <b>{L('ui.wiki.syncWithGit')}</b>
          <small>{L('ui.wiki.useARepositoryAsYourWiki')}</small>
        </span>
        <button className="btn btn--sm" onClick={() => setOpen(true)}>
          {L('ui.wiki.setUp')}
        </button>
      </div>
    )

  // ---------- connected ----------
  if (st.state === 'ok' || st.state === 'syncing' || st.state === 'error') {
    const ago = st.lastSync ? rel(st.lastSync) : ''
    return (
      <div className="wk-git wk-git--on">
        <div className="wk-git__status">
          <i className={`wk-git__dot wk-git__dot--${st.state === 'error' ? 'bad' : st.state === 'syncing' ? 'busy' : 'ok'}`} />
          <span>
            <b>{st.state === 'syncing' ? L('ui.wiki.syncing') : st.state === 'error' ? L('ui.wiki.syncingStopped') : L('ui.wiki.syncedWithGit')}</b>
            <small>
              {setup?.sshUrl ?? ''}
              {st.branch ? ` · ${st.branch}` : ''}
              {ago ? ` · ${L('ui.wiki.lastAgo', { ago })}` : ''}
            </small>
          </span>
          {st.readOnly && (
            <span className="wk-ro">
              <Icon name="lock" size={12} /> {L('ui.wiki.readOnly')}
            </span>
          )}
        </div>
        {st.error && (
          <p className="wk-git__error">
            {st.error.message}
            {st.nextTry && st.nextTry > now ? ` ${L('ui.wiki.tryingAgainInMaxMin', { max: Math.max(1, Math.round((st.nextTry - now) / 60_000)) })}` : ''}
          </p>
        )}
        {st.readOnly && (
          <p className="wk-git__note">
            {L('ui.wiki.tucanosKeyCanOnlyReadThis')}
          </p>
        )}
        {st.skipped.length > 0 && (
          <p className="wk-git__note">
            {L('ui.wiki.keptOutOfTheRepositoryOver')}
            {st.skipped.map((f) => `${f.path} (${f.mb} MB)`).join(', ')}
          </p>
        )}
        <div className="wk-row">
          <button className={`btn btn--sm ${busy === 'sync' || st.state === 'syncing' ? 'is-busy' : ''}`} disabled={!!busy || st.state === 'syncing'} onClick={() => run('sync', call('wikiGitSync', {}), setSt)}>
            {busy === 'sync' || st.state === 'syncing' ? <span className="wk-spin" /> : null} {L('ui.wiki.syncNow')}
          </button>
          {st.readOnly && (
            <button className="btn btn--sm" disabled={!!busy} onClick={() => run('sync', call('wikiGitSync', { write: true }), setSt)}>
              {L('ui.wiki.tryWritingAgain')}
            </button>
          )}
          {setup?.deployKeyUrl && (
            <button className="btn btn--ghost btn--sm" onClick={() => openExternal(setup.deployKeyUrl!)}>
              {L('ui.wiki.repositoryKeys')}
            </button>
          )}
          <button
            className="btn btn--ghost btn--sm"
            onClick={() =>
              void confirmDialog({
                title: L('ui.wiki.disconnectFromGit'),
                body: L('ui.wiki.stopSyncingAndDeleteTucanos'),
                confirm: L('ui.wiki.disconnect')
              }).then((ok) => ok && run('sync', call('wikiGitDisconnect'), (v) => (setSt(v), setOpen(false), setTest(null))))
            }
          >
            {L('ui.wiki.disconnect')}
          </button>
        </div>
        {error && <small className="field__error">{error}</small>}
      </div>
    )
  }

  // ---------- setting up ----------
  const connect = (how: 'repo' | 'merge'): void =>
    run('connect', call('wikiGitConnect', { how }), (v) => {
      setSt(v)
      setTest(null)
      void call('wiki').then((d) => onDir((d as WikiData).dir || dir))
    })
  return (
    <div className="wk-git wk-git--setup">
      <b>{L('ui.wiki.syncWithGit')}</b>
      <label className="wk-git__step">
        <span>{L('ui.wiki.n1TheRepositorysSshAddress')}</span>
        <div className="wk-row">
          <input className="input" placeholder="git@github.com:voce/cofre.git" value={url || (setup ? setup.sshUrl : '')} onChange={(e) => setUrl(e.target.value)} spellCheck={false} />
          <button className={`btn btn--sm ${busy === 'setup' ? 'is-busy' : ''}`} disabled={!!busy || !url.trim()} onClick={() => run('setup', call('wikiGitSetup', { url }), () => (setUrl(''), setTest(null), void call('wikiGitStatus').then(setSt)))}>
            {setup ? L('ui.wiki.change') : L('ui.wiki.continue')}
          </button>
        </div>
        <small className="muted">{L('ui.wiki.onGithubTheCodeButtonSsh')}</small>
      </label>
      {setup && (
        <>
          {setup.converted && <small className="wk-git__note">{L('ui.wiki.thatAddressWasHttpsTucano', { sshUrl: setup.sshUrl })}</small>}
          <div className="wk-git__step">
            <span>{L('ui.wiki.n2TucanosKeyForThisRepository')}</span>
            <code className="wk-git__key">{setup.publicKey}</code>
            <div className="wk-row">
              <button className="btn btn--sm" onClick={() => void navigator.clipboard.writeText(setup.publicKey).then(() => (setCopied(true), setTimeout(() => setCopied(false), 1500)))}>
                <Icon name={copied ? 'check' : 'copy'} size={13} /> {copied ? L('ui.wiki.copied') : L('ui.wiki.copy')}
              </button>
              {setup.deployKeyUrl && (
                <button className="btn btn--sm" onClick={() => openExternal(setup.deployKeyUrl!)}>
                  <Icon name="globe" size={13} /> {L('ui.wiki.addItOnHostname', { hostName: hostName(setup.provider) })}
                </button>
              )}
            </div>
            <ol className="wk-git__steps">
              <li>{setup.deployKeyUrl ? L('ui.wiki.onThePageThatOpensDeploy') : L('ui.wiki.inTheRepositorysSettings', { host: setup.host })}</li>
              <li>{setup.provider === 'bitbucket' ? L('ui.wiki.onBitbucketAnAccessKeyOnly') : L('ui.wiki.tickAllowWriteAccessForTucano')}</li>
              <li>{L('ui.wiki.saveTheKeyAndComeBackHere')}</li>
            </ol>
          </div>
          <div className="wk-git__step">
            <span>{L('ui.wiki.n3Test')}</span>
            <div className="wk-row">
              <button className={`btn btn--sm ${busy === 'test' ? 'is-busy' : ''}`} disabled={!!busy} onClick={() => run('test', call('wikiGitTest'), (t) => (setTest(t), void call('wikiGitStatus').then(setSt)))}>
                {busy === 'test' ? <span className="wk-spin" /> : null} {busy === 'test' ? L('ui.wiki.testing') : L('ui.wiki.testTheConnection')}
              </button>
            </div>
            {shownTest && (
              <p className="wk-git__ok">
                <Icon name="check" size={13} />{' '}
                {shownTest.empty
                  ? L('ui.wiki.connectedTheRepositoryIs')
                  : L('ui.wiki.connectedTheRepositoryHas', { pages: shownTest.pages, pdfs: shownTest.pdfs, docx: shownTest.docx, branch: shownTest.branch })}
              </p>
            )}
          </div>
          {shownTest && (
            <div className="wk-git__step">
              <span>{L('ui.wiki.n4Connect')}</span>
              {shownTest.currentPages > 0 ? (
                <>
                  <small className="muted">
                    {L('ui.wiki.wikiHereAlreadyHasCurrentpages', { currentPages: shownTest.currentPages })}
                  </small>
                  <div className="wk-git__choices">
                    <button className="wk-git__choice" disabled={!!busy} onClick={() => connect('repo')}>
                      <b>{L('ui.wiki.useTheRepository')}</b>
                      <small>{L('ui.wiki.showRepositoryPagesOnlyKeep')}</small>
                    </button>
                    <button className="wk-git__choice" disabled={!!busy} onClick={() => connect('merge')}>
                      <b>{L('ui.wiki.mergeLocalPages')}</b>
                      <small>{L('ui.wiki.addLocalPagesWithoutOverwriting')}</small>
                    </button>
                  </div>
                </>
              ) : (
                <div className="wk-row">
                  <button className={`btn btn--primary btn--sm ${busy === 'connect' ? 'is-busy' : ''}`} disabled={!!busy} onClick={() => connect('repo')}>
                    {L('ui.wiki.connect')}
                  </button>
                </div>
              )}
            </div>
          )}
        </>
      )}
      {error && <small className="field__error">{error}</small>}
      {st.state === 'off' && (
        <div className="wk-row">
          <button className="btn btn--ghost btn--sm" onClick={() => (setOpen(false), setError(''))}>
            {L('ui.wiki.cancel')}
          </button>
        </div>
      )}
      {st.state === 'setup' && (
        <div className="wk-row">
          <button className="btn btn--ghost btn--sm" disabled={!!busy} onClick={() => run('sync', call('wikiGitDisconnect'), (v) => (setSt(v), setOpen(false), setTest(null)))}>
            {L('ui.wiki.cancelAndDeleteTheKey')}
          </button>
        </div>
      )}
    </div>
  )
}

// ---------- changes ----------

// One change, as the curator wrote it: what goes where. What leaves and what comes in are each
// labelled and wrap in full; a long change opens short, with "Ver tudo" for the rest.
function OpView({ op }: { op: WikiChange['ops'][number] }): ReactNode {
  const md = (t?: string): ReactNode => (
    <Markdown urlTransform={safeUrl} remarkPlugins={[remarkGfm]} components={mdLinks()}>
      {wikiLinks(t ?? '')}
    </Markdown>
  )
  const box = useRef<HTMLDivElement>(null)
  const [long, setLong] = useState(false)
  const [open, setOpen] = useState(false)
  useLayoutEffect(() => {
    const el = box.current
    if (!el) return
    const fit = (): void => setLong(el.scrollHeight > DIFF_FOLD + 140)
    fit()
    const ro = new ResizeObserver(fit)
    ro.observe(el)
    return () => ro.disconnect()
  }, [op])
  const added = (op.op === 'replace' ? op.new : op.text) ?? ''
  const folded = long && !open
  return (
    <div className={`wiki-op wiki-op--${op.op}`}>
      <div className="wiki-op__head">
        <span className="wiki-op__verb">{op.op === 'create' ? L('ui.wiki.newPage2') : op.op === 'append' ? L('ui.wiki.addsTo') : L('ui.wiki.replacesTextIn')}</span>
        <button className="wiki-link" onClick={() => navigate({ kind: 'wiki', title: op.page })}>
          {op.page}
        </button>
        {op.section && <span className="muted">› {op.section}</span>}
      </div>
      <div ref={box} className={`wiki-diff${folded ? ' is-folded' : ''}`} style={folded ? { maxHeight: DIFF_FOLD } : undefined}>
        {op.op === 'replace' && (
          <div className="wiki-diff__old">
            <span className="wiki-diff__tag">{L('ui.wiki.removed')}</span>
            <div className="md">{md(op.old)}</div>
          </div>
        )}
        <div className={`wiki-diff__new${added.trim() ? '' : ' wiki-diff__new--none'}`}>
          {op.op !== 'create' && <span className="wiki-diff__tag">{L('ui.wiki.added')}</span>}
          {added.trim() ? <div className="md">{md(added)}</div> : <p className="muted">{L('ui.wiki.thisPassageWillBeRemoved')}</p>}
        </div>
      </div>
      {long && (
        <button className="text-btn wiki-diff__more" aria-expanded={open} onClick={() => setOpen(!open)}>
          {open ? L('ui.wiki.showLess') : L('ui.wiki.showAll')}
        </button>
      )}
    </div>
  )
}
const DIFF_FOLD = 360 // px a long change shows before "Ver tudo"; a bit longer than that shows whole

const STATE_LABEL = (s: WikiChange['state']): string =>
  s === 'pending' ? L('ui.wiki.waitingForYou') : s === 'conflict' ? L('ui.wiki.pageChangedSince') : s === 'applied' ? L('ui.wiki.applied') : s === 'undone' ? L('ui.wiki.undone') : L('ui.wiki.rejected')

// One that somebody else had decided first stays as they left it, and no event comes for that. So the lists are read again,
// and what there is to say goes in a note: the card may be gone by then. Only a refusal is said on the card, which stays.
async function decideChange(id: string, wanted: 'applied' | 'refused', remember?: (change: WikiChange) => void): Promise<void> {
  const scope = adminAnswerScope(getState())
  if (scope === null) { return }
  const current = (): boolean => adminAnswerScope(getState()) === scope
  try {
    let left: WikiChange | null
    if (wanted === 'applied') {
      left = await call('wikiApplyChange', { id })
    } else {
      // Rejecting answers nothing, whether it did or not.
      await call('wikiRefuseChange', { id })
      if (!current()) { return }
      left = await call('wikiChange', { id })
    }
    if (!current()) { return }
    if (left) { remember?.(left) }
    // In conflict, the card says so by itself.
    if (left?.state !== wanted && left?.state !== 'conflict') {
      toast(L('ui.wiki.alreadyDecided', { state: left?.state ?? 'gone' }))
    }
  } catch (error) {
    if (!current()) { return }
    if (!(error instanceof Error) || isRefusal(error)) {
      throw error
    }
    toast(error.message)
  }
  if (current()) { readWikiAgain() }
}

// `ref`: takes the keyboard, in a list that loses the card once it is decided.
export function ChangeCard({ change, compact, bare, ref, remember }: { change: WikiChange; compact?: boolean; bare?: boolean; ref?: ReturnType<typeof useRowFocus>['row']; remember?: (change: WikiChange) => void }): ReactNode {
  const [error, setError] = useState('')
  const who = useWho()
  const act = (p: Promise<unknown>): void => void p.then(() => setError(''), (e: Error) => setError(e.message))
  const { button } = useRowFocus()
  // What a screen reader says as the keyboard gets here: how it stands, and which one it is.
  const said = [STATE_LABEL(change.state), change.reason, ...new Set(change.ops.map((op) => op.page))].filter(Boolean).join(', ')
  return (
    <section className={`wiki-change wiki-change--${change.state}`} ref={ref} role="group" aria-label={said} tabIndex={-1}>
      {!bare && (
        <header>
          {change.state !== 'pending' && <span className={`wiki-change__state wiki-change__state--${change.state}`}>{STATE_LABEL(change.state)}</span>}
          {change.reason && <b className="wiki-change__why">{change.reason}</b>}
          <small className="muted">
            {who(change.by)} · {rel(change.at)}
            {change.source && serves('wikiSource') && (
              <>
                {' · '}
                <button className="text-btn" onClick={() => navigate({ kind: 'wiki', source: change.source!.file })}>
                  {L('ui.wiki.source')}
                </button>
              </>
            )}
          </small>
        </header>
      )}
      {!compact && <div className="wiki-change__ops">{change.ops.map((op, k) => <OpView key={k} op={op} />)}</div>}
      {error && <p className="field__error">{error}</p>}
      {(change.state === 'pending' || change.state === 'conflict') && (
        <div className="wiki-change__actions">
          {change.state === 'conflict' && serves('wikiRedoChange') && (
            <>
              <small className="muted">{L('ui.wiki.thisPageHasChangedRegenerate')}</small>
              {onPostgres() ? (
                change.source && <SuggestEdit redo request={() => call('wikiRedoChange', { id: change.id })} failed={setError} />
              ) : (
                <button className="btn btn--primary btn--sm" onClick={ownClick(() => act(call('wikiRedoChange', { id: change.id })))}>
                  {L('ui.wiki.regenerateChange')}
                </button>
              )}
            </>
          )}
          {change.state === 'pending' && serves('wikiApplyChange') && (
            <button ref={button} className="btn btn--primary btn--sm" onClick={ownClick(() => act(decideChange(change.id, 'applied', remember)))}>
              <Icon name="check" size={13} /> {L('ui.wiki.approve')}
            </button>
          )}
          {serves('wikiRefuseChange') && (
            <button className="btn btn--ghost btn--sm" onClick={ownClick(() => act(decideChange(change.id, 'refused', remember)))}>
              {L('ui.wiki.reject')}
            </button>
          )}
        </div>
      )}
      {change.state === 'applied' && !compact && serves('wikiUndoChange') && (
        <div className="wiki-change__actions">
          <button ref={button} className="btn btn--ghost btn--sm" onClick={() => act(call('wikiUndoChange', { id: change.id }))}>
            {L('ui.wiki.undo')}
          </button>
        </div>
      )}
    </section>
  )
}

function PaneHead({ icon, title, lede, children }: { icon: IconName; title: string; lede: ReactNode; children?: ReactNode }): ReactNode {
  return (
    <header className="wk-pane-head">
      <span className="wk-pane-head__icon">
        <Icon name={icon} size={18} />
      </span>
      <div>
        <h2>{title}</h2>
        <p>{lede}</p>
      </div>
      {children && <div className="wk-pane-head__actions">{children}</div>}
    </header>
  )
}

const RECENT_LIMIT = 12
const isDecided = (c: WikiChange): boolean => c.state !== 'pending' && c.state !== 'conflict' && c.by !== 'review'
const byDecision = (a: WikiChange, b: WikiChange): number => (b.decidedAt ?? b.at) - (a.decidedAt ?? a.at)
function recentDecisions(all: WikiChange[], known: readonly string[]): WikiChange[] {
  return all.filter(isDecided)
    .toSorted((a, b) => Number(known.includes(b.id)) - Number(known.includes(a.id)) || byDecision(a, b))
    .slice(0, RECENT_LIMIT)
    .toSorted(byDecision)
}

// Approving all of a list at once. `batch`: the ones in it to approve. `lost`: why the list couldn't be read again, when
// it couldn't.
function useApproveAll(list: WikiChange[], batch: WikiChange[], lost: string, scope: string): { approveAll: () => void; error: string; round: number; waits: boolean } {
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  // The same, known at once: a second press may come before the page is drawn again.
  const isBusy = useRef(false)
  // The list on the page as the answer came, and the one there now. Until another is read, all in it was answered.
  const [answered, setAnswered] = useState<WikiChange[]>()
  const listNow = useRef(list)
  useLayoutEffect(() => { listNow.current = list }, [list])
  // With more left to approve, they get a button of their own: the keyboard goes on from a card, and not from there.
  const [round, setRound] = useState(0)
  if (answered !== undefined && answered !== list) {
    setAnswered(undefined)
    setRound(round + 1)
  }
  const waits = busy || (answered === list && !lost)
  const approveAll = (): void => {
    if (isBusy.current || waits) { return }
    if (answered === list) { readWikiAgain(); return }
    isBusy.current = true
    setBusy(true)
    setError('')
    const params = onPostgres() ? { ids: batch.map((c) => c.id) } : {}
    void call('wikiApplyWaiting', params).then(
      ({ left }) => {
        setAnswered(listNow.current)
        if (left) setError(L('ui.wiki.leftCouldntBeApprovedOnTheir', { left }))
        if (adminAnswerScope(getState()) === scope) { readWikiAgain() }
      },
      (e: Error) => setError(e.message)
    ).finally(() => { isBusy.current = false; setBusy(false) })
  }
  return { approveAll, error, round, waits }
}

// `lost`: why the list couldn't be read again, when it couldn't. `focus`: the place of the keyboard as what it is on goes.
function WikiPending({ list, change, lost, scope, focus }: { list: WikiChange[]; change: string | undefined; lost: string; scope: string; focus: RowFocus<HTMLElement> }): ReactNode {
  // The one a notice or "For you" led to is on top, and in sight also when the list was already open further down. One
  // decided meanwhile is no longer here: the others are.
  const asked = list.find((c) => c.id === change)
  const shown = asked ? [asked, ...list.filter((c) => c !== asked)] : list
  const found = asked?.id
  const pane = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (found !== undefined) {
      pane.current?.scrollIntoView?.({ block: 'start' })
    }
  }, [found])
  const rev = useStore((s) => s.wikiRev)
  const [recent, setRecent] = useState<WikiChange[]>([])
  // The server's list is capped by proposal date. Keep decisions seen here, for this opening only.
  const remembered = useRef<string[]>([])
  const remember = (left: WikiChange): void => {
    if (!isDecided(left)) { return }
    const known = [left.id, ...remembered.current.filter((id) => id !== left.id)].slice(0, RECENT_LIMIT)
    remembered.current = known
    setRecent((all) => recentDecisions([left, ...all.filter((c) => c.id !== left.id)], known))
  }
  const [showRecent, setShowRecent] = useState(false)
  // A conflict is shown for a decision, but is never silently retried by a PostgreSQL batch.
  const batch = onPostgres() ? list.filter((c) => c.state === 'pending') : list
  const { approveAll, error, round, waits } = useApproveAll(list, batch, lost, scope)
  const [unread, setUnread] = useState('')
  // Reading never takes the place of what approving said.
  const said = error || unread || lost
  useEffect(() => {
    let live = true
    const current = (): boolean => live && getState().wikiRev === rev && adminAnswerScope(getState()) === scope
    const refresh = async (): Promise<void> => {
      const all = await call('wikiChanges', {})
      if (!current()) { return }
      const known = remembered.current
      const has = new Set(all.map((c) => c.id))
      const missing = serves('wikiChange') ? known.filter((id) => !has.has(id)) : []
      const checked = await Promise.all(missing.map(async (id) => await call('wikiChange', { id })))
      if (!current()) { return }
      setRecent(recentDecisions([...all, ...checked.filter((c) => c !== null)], known))
      setUnread('')
    }
    if (current()) { void refresh().catch((e: Error) => { if (current()) { setUnread(e.message) } }) }
    return () => { live = false }
  }, [rev, scope])
  return (
    <div className="wk-pane" ref={pane}>
      <PaneHead icon="hand" title={L('ui.wiki.waitingForYou')} lede={onPostgres() ? L('ui.wiki.reviewProposals') : L('ui.wiki.reviewProposedEditsToExisting')}>
        {batch.length > 1 && (!onPostgres() || batch.length <= 200) && serves('wikiApplyWaiting') && (
          // While it is asked it does nothing, and still holds the keyboard's place, which a `disabled` one loses.
          <button key={round} className="btn btn--primary btn--sm" ref={focus.around} aria-disabled={waits || undefined} onClick={approveAll} onKeyDown={pressOnce}>
            <Icon name="check" size={13} /> {L('ui.wiki.approveAllListcount', { listCount: batch.length })}
          </button>
        )}
      </PaneHead>
      {said && <p className="field__error">{said}</p>}
      {list.length === 0 ? (
        <div className="wk-calm" ref={focus.title} tabIndex={-1}>
          <Icon name="check" size={18} />
          <span>{L('ui.wiki.nothingWaitingForYou')}</span>
        </div>
      ) : (
        <div className="wk-changes">
          {shown.map((c) => (
            <ChangeCard key={c.id} change={c} ref={focus.row} remember={remember} />
          ))}
        </div>
      )}
      {recent.length > 0 && (
        <>
          <button className="text-btn wk-more" onClick={() => setShowRecent(!showRecent)}>
            {L('ui.wiki.recentlyDecided')} ({recent.length}) {showRecent ? '▾' : '▸'}
          </button>
          {showRecent && recent.map((c) => <ChangeCard key={c.id} change={c} />)}
        </>
      )}
    </div>
  )
}

// ---------- looking after the wiki ----------

const FINDING_LABEL: Record<WikiFinding['kind'], () => string> = {
  contradiction: () => L('ui.wiki.conflictingFacts'),
  stale: () => L('ui.wiki.outOfDate'),
  duplicate: () => L('ui.wiki.duplicate'),
  link: () => L('ui.wiki.missingLink'),
  broken: () => L('ui.wiki.missingPage'),
  missing: () => L('ui.wiki.missingPage2'),
  orphan: () => L('ui.wiki.unlinkedPages'),
  log: () => L('ui.wiki.readsLikeALog'),
  git: () => L('ui.wiki.gitRepository')
}
const FINDING_TONE: Record<WikiFinding['kind'], 'danger' | 'warn' | 'calm'> = { contradiction: 'danger', stale: 'warn', duplicate: 'warn', link: 'calm', broken: 'calm', missing: 'calm', orphan: 'calm', log: 'warn', git: 'warn' }
const FINDING_ORDER: WikiFinding['kind'][] = ['git', 'contradiction', 'stale', 'duplicate', 'log', 'link', 'broken', 'missing', 'orphan']

function WikiReviewPane(): ReactNode {
  const rev = useStore((s) => s.wikiRev)
  const [r, setR] = useState<WikiReview | null>(null)
  const admin = useStore(amAdmin)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  useEffect(() => {
    let current = true
    void call('wikiReview').then(
      (result) => { if (current) { setR(result); setError('') } },
      // Reading never takes the place of what a change said.
      (e: Error) => { if (current) setError((said) => said || e.message) }
    )
    return () => { current = false }
  }, [rev])
  if (!r) return error ? <div className="wk-pane"><p className="field__error" role="alert">{error}</p></div> : null
  const running = busy || r.running
  const run = (): void => {
    setBusy(true)
    setError('')
    void call('wikiRunReview').catch((e: Error) => setError(e.message)).finally(() => setBusy(false))
  }
  const dismiss = (id: string): void => {
    setError('')
    void call('wikiDismissFinding', { id }).catch((e: Error) => setError(e.message))
  }
  const sorted = [...r.findings].sort((a, b) => FINDING_ORDER.indexOf(a.kind) - FINDING_ORDER.indexOf(b.kind))
  const md = (t: string): ReactNode => (
    <Markdown urlTransform={safeUrl} components={{ ...mdLinks(), p: (p) => <span>{p.children}</span> }}>{wikiLinks(t)}</Markdown>
  )
  return (
    <div className="wk-pane">
      <PaneHead
        icon="shield"
        title={L('ui.wiki.care')}
        lede={
          onPostgres()
            ? [r.at && L('ui.wiki.lastReview', { rel: rel(r.at) }), L('ui.wiki.localReview')].filter(Boolean).join(' ')
            : running
            ? L('ui.wiki.readingThePagesItTakesAMinute')
            : r.at
              ? L('ui.wiki.reviewedRelTheNextOneReads', { rel: rel(r.at) })
              : L('ui.wiki.readOfTheWholeWikiWhatDisagrees')
        }
      >
        {admin && serves('wikiRunReview') && (
          <button className={`btn btn--primary btn--sm ${running ? 'is-busy' : ''}`} disabled={running} onClick={run}>
            {running ? <span className="wk-spin" /> : <Icon name="shield" size={13} />} {running ? L('ui.wiki.reviewing') : L('ui.wiki.reviewNow')}
          </button>
        )}
      </PaneHead>
      {error && <p className="field__error" role="alert">{error}</p>}
      {r.error && <p className="field__error">{L('ui.wiki.lastReviewCouldntReadThe', { error: r.error })}</p>}
      {!onPostgres() && !r.at && !running && sorted.length === 0 && (
        <div className="wk-checks">
          {(
            [
              ['danger', L('ui.wiki.conflictingFacts'), L('ui.wiki.pagesDisagreeAboutAnAmount')],
              ['warn', L('ui.wiki.outOfDate'), L('ui.wiki.waitingForAnAnswerOnOnePage')],
              ['warn', L('ui.wiki.duplicate'), L('ui.wiki.mergeDuplicatePagesAbout')],
              ['warn', L('ui.wiki.readsLikeALog'), L('ui.wiki.condenseActivityLogsInto')],
              ['calm', L('ui.wiki.unresolvedLinks'), L('ui.wiki.missingPagesUnresolvedNames')]
            ] as const
          ).map(([tone, t, d]) => (
            <div key={t} className="wk-check" style={{ ['--tone' as string]: tone === 'danger' ? 'var(--danger)' : tone === 'warn' ? 'var(--warn)' : 'var(--text-3)' }}>
              <i />
              <span>
                <b>{t}</b>
                <small>{d}</small>
              </span>
            </div>
          ))}
        </div>
      )}
      {r.at && !running && sorted.length === 0 && (
        <div className="wk-calm">
          <Icon name="check" size={18} />
          <span>{L('ui.wiki.nothingNeedsAttention')}</span>
        </div>
      )}
      {sorted.map((f) => (
        <section key={f.id} className={`wk-finding wk-finding--${FINDING_TONE[f.kind]}`}>
          <div className="wk-finding__head">
            <span className="wk-finding__kind">{FINDING_LABEL[f.kind]()}</span>
            <div className="wk-finding__text md">{md(f.text)}</div>
          </div>
          {f.change ? (
            <ChangeCard change={f.change} bare />
          ) : (
            <div className="wk-finding__actions">
              {f.name && (f.kind === 'broken' || f.kind === 'missing') && (
                <button className="btn btn--sm" onClick={() => navigate({ kind: 'wiki', title: f.name!, edit: true })}>
                  <Icon name="edit" size={13} /> {L('ui.wiki.writeThePage')}
                </button>
              )}
              {admin && serves('wikiDismissFinding') && (
                <button className="btn btn--ghost btn--sm" disabled={running} onClick={ownClick(() => dismiss(f.id))}>
                  {L('ui.wiki.dismiss')}
                </button>
              )}
            </div>
          )}
        </section>
      ))}
    </div>
  )
}

// ---------- sources ----------

const ACCEPT = '.pdf,.docx,.xlsx,.csv,.txt,.md,.markdown,.json'

// In base64.
const readFile = async (f: File): Promise<string> => await new Promise<string>((res, rej) => {
  const r = new FileReader()
  r.onload = () => res(String(r.result).split(',')[1] ?? '')
  r.onerror = () => rej(r.error ?? new Error('read'))
  r.readAsDataURL(f)
})

// What a source is, as a small badge: the file's type, or an icon.
function SourceBadge({ s }: { s: Pick<WikiSource, 'kind' | 'title' | 'origin'> }): ReactNode {
  if (s.kind === 'file') {
    const ext = ((s.origin.original ?? s.title).split('.').pop() ?? '').toLowerCase()
    const [label, color] = ext === 'pdf' ? ['PDF', 'rose'] : ext === 'docx' ? ['DOC', 'indigo'] : ext === 'xlsx' || ext === 'csv' ? ['XLS', 'green'] : ['TXT', 'graphite']
    return (
      <span className="wk-badge-file" style={{ ['--k' as string]: `var(--c-${color})` }}>
        {label}
      </span>
    )
  }
  const icon: IconName = s.kind === 'link' ? 'globe' : s.kind === 'note' ? 'edit' : 'hash'
  return (
    <span className="wk-badge-file wk-badge-file--icon">
      <Icon name={icon} size={14} />
    </span>
  )
}
const KIND_LABEL = (k: WikiSource['kind']): string => ({ conversation: L('ui.wiki.conversation'), message: L('ui.wiki.keptMessage'), note: L('ui.wiki.note2'), file: L('ui.wiki.file'), link: 'link' })[k]

function SourceStatus({ s }: { s: WikiSource }): ReactNode {
  if (s.status === 'reading')
    return (
      <span className="wk-status wk-status--reading">
        <span className="wk-spin" /> {L('ui.wiki.curatorIsReading')}
      </span>
    )
  if (s.status === 'failed')
    return (
      <span className="wk-status wk-status--failed" title={s.error}>
        {L('ui.wiki.couldntReadIt')}
      </span>
    )
  if (s.status === 'done') return <span className="wk-status wk-status--done">{s.changes ? (s.changes === 1 ? L('ui.wiki.became1Change') : L('ui.wiki.becameChangesChanges', { changes: s.changes })) : onPostgres() ? L('ui.wiki.sourceSaved') : L('ui.wiki.nothingNew')}</span>
  return null
}

interface Bringing {
  bringIn: (files: File[]) => Promise<void>
  notKept: FileNotKept[]
  requests: React.RefObject<WikiRequests>
}
function AddSources({ bringIn, notKept, requests }: Bringing): ReactNode {
  const [link, setLink] = useState('')
  const importingLink = useRef(false)
  const pg = onPostgres()
  const [note, setNote] = useState('')
  const [busy, setBusy] = useState('')
  // Of the link and the note.
  const [errors, setErrors] = useState<string[]>([])
  const files = (list: FileList | null): void => {
    if (!list?.length || busy) return
    setBusy(L('ui.wiki.readingTheFiles'))
    void bringIn([...list]).finally(() => { setBusy('') })
  }
  const addLink = (): void => {
    if (busy || importingLink.current || !link.trim()) return
    if (pg) {
      // Enter and a click can arrive before the field is disabled.
      importingLink.current = true
      setErrors([])
    }
    setBusy(L('ui.wiki.fetchingThePage'))
    void requests.current.add('wikiAddLink', { url: pg ? link.trim() : link }).then(
      () => (setLink(''), setBusy(''), setErrors([])),
      (e: Error) => (setBusy(''), setErrors([e.message]))
    ).finally(() => { importingLink.current = false })
  }
  const addNote = (): void => {
    if (busy || !note.trim()) return
    setBusy(L('ui.wiki.saving'))
    void requests.current.add('wikiAddNote', { text: note }).then(
      () => (setNote(''), setBusy(''), setErrors([])),
      (e: Error) => (setBusy(''), setErrors([e.message]))
    )
  }
  return (
    <div className="wk-add">
      <label className="wk-add__tile wk-add__tile--file">
        <span className="wk-add__icons">
          <span className="wk-badge-file" style={{ ['--k' as string]: 'var(--c-rose)' }}>PDF</span>
          <span className="wk-badge-file" style={{ ['--k' as string]: 'var(--c-indigo)' }}>DOC</span>
          <span className="wk-badge-file" style={{ ['--k' as string]: 'var(--c-green)' }}>XLS</span>
        </span>
        <b>{L('ui.wiki.file2')}</b>
        <small>{L('ui.wiki.chooseOneOrDragItAnywhere')}</small>
        <input type="file" multiple accept={ACCEPT} hidden disabled={!!busy} onChange={(e) => (files(e.target.files), (e.target.value = ''))} />
      </label>
      {serves('wikiAddLink') && (
        <div className="wk-add__tile">
          <span className="wk-add__icons">
            <span className="wk-badge-file wk-badge-file--icon">
              <Icon name="globe" size={14} />
            </span>
          </span>
          <b>{L('ui.wiki.link2')}</b>
          {pg && <small id="wiki-public-link-notice">{L('ui.wiki.publicLinkNotice')}</small>}
          <div className="wk-add__line">
            <input
              placeholder="https://…"
              aria-label={pg ? L('ui.wiki.link2') : undefined}
              aria-describedby={pg ? 'wiki-public-link-notice' : undefined}
              value={link}
              disabled={!!busy}
              onChange={(e) => setLink(e.target.value)}
              onKeyDown={(e) => e.key === 'Enter' && !e.nativeEvent.isComposing && addLink()}
            />
            <button className="btn btn--sm" disabled={!!busy || !link.trim()} onClick={addLink}>
              {L('ui.wiki.import3')}
            </button>
          </div>
        </div>
      )}
      {serves('wikiAddNote') && (
        <div className="wk-add__tile">
          <span className="wk-add__icons">
            <span className="wk-badge-file wk-badge-file--icon">
              <Icon name="edit" size={14} />
            </span>
          </span>
          <b>{L('ui.wiki.note3')}</b>
          <div className="wk-add__line">
            <input placeholder={L('ui.wiki.helenPrefersTexting')} value={note} disabled={!!busy} onChange={(e) => setNote(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && !e.nativeEvent.isComposing && addNote()} />
            <button className="btn btn--sm" disabled={!!busy || !note.trim()} onClick={addNote}>
              {L('ui.wiki.save')}
            </button>
          </div>
        </div>
      )}
      {(busy || notKept.length > 0 || errors.length > 0) && (
        <div className="wk-add__msg">
          {busy && <small className="muted">{busy}</small>}
          {notKept.map((f) => (
            <small key={f.digest ?? f.stamp} className="field__error">
              {f.why}
            </small>
          ))}
          {errors.map((e) => (
            <small key={e} className="field__error">
              {e}
            </small>
          ))}
        </div>
      )}
    </div>
  )
}

function WikiSources(bringing: Bringing): ReactNode {
  // What someone was writing here isn't for another account.
  const account = useStore(wikiAccount)
  const rev = useStore((s) => s.wikiRev)
  const [list, setList] = useState<WikiSource[] | null>(null)
  const [error, setError] = useState('')
  useEffect(() => {
    let active = true
    void call('wikiSources').then(
      (rows) => { if (active) { setList(rows); setError('') } },
      (e: Error) => { if (active) setError(e.message) }
    )
    return () => { active = false }
  }, [rev])
  return (
    <div className="wk-pane">
      <PaneHead icon="book" title={L('ui.wiki.sources')} lede={onPostgres() ? L('ui.wiki.teamSources') : L('ui.wiki.curatorUsesTheseSourcesTo')} />
      {error && <p className="field__error" role="alert">{error}</p>}
      <AddSources key={account} {...bringing} />
      {list && list.length > 0 && (
        <div className="wk-sources">
          {list.map((s) => (
            <button key={s.id} className="wk-source" onClick={() => navigate({ kind: 'wiki', source: s.file })}>
              <SourceBadge s={s} />
              <span className="wk-source__main">
                <b>{s.title}</b>
                <small>
                  {KIND_LABEL(s.kind)} · {rel(s.addedAt)}
                </small>
              </span>
              <SourceStatus s={s} />
            </button>
          ))}
        </div>
      )}
    </div>
  )
}

// On a server the original comes to the browser, as a download.
function download(file: { name: string; data: string } | null): void {
  if (!file) return
  const a = document.createElement('a')
  a.href = URL.createObjectURL(new Blob([Uint8Array.from(atob(file.data), (c) => c.charCodeAt(0))]))
  a.download = file.name
  a.click()
  setTimeout(() => URL.revokeObjectURL(a.href), 10_000)
}

// The provider receives only the selected source and the team's writing instructions.
function SuggestEdit({ request, failed, redo = false }: { request: () => Promise<unknown>; failed: (text: string) => void; redo?: boolean }): ReactNode {
  const [working, setWorking] = useState(false)
  // The same, known at once: a second press may come before the page is drawn again.
  const isWorking = useRef(false)
  const admin = useStore(amAdmin)
  const mounted = useRef(false)
  useEffect(() => { mounted.current = true; return () => { mounted.current = false } }, [])
  const service = useAgentAccess()?.service
  if (!admin || service !== 'available') return null
  const label = redo ? L('ui.wiki.regenerateChange') : L('ui.wiki.suggestPage')
  const suggest = async (): Promise<void> => {
    if (isWorking.current) return
    isWorking.current = true
    setWorking(true)
    try {
      if (!await confirmDialog({ title: label, body: L('ui.wiki.sendSource'), confirm: label })) return
      failed('')
      await request()
      if (mounted.current && !redo) navigate({ kind: 'wiki', tab: 'pending' })
    } catch (e) {
      failed((e as Error).message)
    } finally {
      isWorking.current = false
      setWorking(false)
    }
  }
  // While it is asked and sent it does nothing, and still holds the keyboard's place: a `disabled` one loses it, and the
  // question couldn't give it back.
  return <button className="btn btn--primary btn--sm" aria-disabled={working || undefined} onClick={() => void suggest()} onKeyDown={pressOnce}>{working ? L('ui.wiki.sendingSource') : label}</button>
}

// Who stayed reads the server's words on the screen. Who left is told, wherever they are, what wasn't done and where.
const notDone = (goOn: ReturnType<typeof goOnFromHere>, title: string, what: string, failed: (text: string) => void) => (error: unknown): void => {
  const why = error instanceof Error ? error.message : String(error)
  const where = goOn.finish()
  if (where === 'here') {
    failed(why)
  } else if (where === 'away') {
    toast(saidOf(title, what, { refused: !isUnsure(error), why }))
  }
}

const canRemoveSource = (s: State): boolean => reportAdmin(s) && (onPostgres() || s.people.length > 1) && serves('wikiRemoveSource')

function WikiSourceView({ id }: { id: string }): ReactNode {
  const rev = useStore((s) => s.wikiRev)
  const [src, setSrc] = useState<(WikiSource & { text: string }) | null | undefined>(undefined)
  const canRemove = useStore(canRemoveSource)
  const [error, setError] = useState('')
  const [unread, setUnread] = useState('')
  const lost = (e: Error): void => { setUnread(e.message) }
  // Reading never takes the place of what a change said.
  const said = error || unread
  const [removing, setRemoving] = useState(false)
  useEffect(() => {
    let active = true
    void call('wikiSource', { id }).then(
      (row) => { if (active) { setSrc(row); setUnread('') } },
      (e: Error) => { if (active) lost(e) }
    )
    return () => { active = false }
  }, [id, rev])
  if (src === undefined) return said ? <div className="wk-read"><p className="field__error" role="alert">{said}</p></div> : null
  if (!src)
    return (
      <div className="wk-read">
        <p className="muted">{L('ui.wiki.thisSourceNoLongerExists')}</p>
      </div>
    )
  const publicLink = onPostgres() && src.kind === 'link'
  const text = src.text.trimStart().replace(/^# .*\n+/, '')
  const remove = (): void => {
    const goOn = goOnFromHere(canRemoveSource)
    if (!goOn.current()) {
      return
    }
    void call('wikiRemoveSource', { id: src.id }).then(
      () => goOn.finish({ kind: 'wiki', tab: 'sources' }),
      notDone(goOn, src.title, L('ui.wiki.sourceNotDeleted', { title: src.title }), setError)
    )
  }
  return (
    <div className="wk-read">
      <button className="text-btn wk-back" onClick={() => navigate({ kind: 'wiki', tab: 'sources' })}>
        ← {L('ui.wiki.sources')}
      </button>
      <div className="wk-read__kicker">
        <SourceBadge s={src} />
        <span>
          {KIND_LABEL(src.kind)} · {when(src.addedAt)}
        </span>
        <SourceStatus s={src} />
      </div>
      <h1 className="wk-read__title">{src.title}</h1>
      {src.private && <p className="muted">{L('ui.wiki.privateToItsAuthorDeleting')}</p>}
      <div className="wk-row">
        {publicLink && src.origin.url && <code className="wk-folder" dir="ltr">{src.origin.url}</code>}
        {src.origin.conversationId && (
          <button className="btn btn--sm" onClick={() => navigate({ kind: 'conversation', id: src.origin.conversationId! })}>
            {L('ui.wiki.openTheConversation')}
          </button>
        )}
        {src.origin.original && serves('wikiOpenOriginal') && (
          <button className="btn btn--sm" onClick={() => { setUnread(''); void call('wikiOpenOriginal', { id: src.id }).then(download, lost) }}>
            {L('ui.wiki.openTheOriginalFile')}
          </button>
        )}
        {src.origin.url && serves('openExternal') && (
          <button className="btn btn--sm" onClick={() => void call('openExternal', { url: src.origin.url! })}>
            {L('ui.wiki.openTheLink')}
          </button>
        )}
        {onPostgres() && serves('wikiIngestAgain', 'wikiChanges') && (
          <SuggestEdit request={() => call('wikiIngestAgain', { id: src.id })} failed={setError} />
        )}
        {!onPostgres() && src.status === 'failed' && serves('wikiIngestAgain') && (
          <button className="btn btn--sm" onClick={() => void call('wikiIngestAgain', { id: src.id })}>
            {L('ui.wiki.tryAgain')}
          </button>
        )}
        {canRemove &&
          (removing ? (
            <button className="btn btn--sm btn--danger" onClick={remove}>
              {L('ui.wiki.deletePermanentlyKeepPages')}
            </button>
          ) : (
            <button className="btn btn--sm" onClick={() => setRemoving(true)}>
              {L('ui.wiki.deleteTheSource')}
            </button>
          ))}
      </div>
      {said && <p className="field__error" role="alert">{said}</p>}
      {src.error && <p className="field__error">{src.error}</p>}
      {!src.private && (
        <article className="wk-doc md wk-doc--source">
          {publicLink ? (
            // A public page is plain text. Its Markdown must never load a remote image on the reader's device.
            <div style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{text}</div>
          ) : (
            <Markdown urlTransform={safeUrl} remarkPlugins={[remarkGfm]}>{text}</Markdown>
          )}
        </article>
      )}
    </div>
  )
}

// ---------- in the conversation ----------

// Under a reply: what the curator kept from this exchange, with Undo (or Approve, if it waits).
export function WikiChip({ id }: { id: string }): ReactNode {
  const rev = useStore((s) => s.wikiRev)
  const [c, setC] = useState<WikiChange | null>(null)
  useEffect(() => void (serves('wikiChange') && call('wikiChange', { id }).then(setC, () => setC(null))), [id, rev])
  if (!c || c.state === 'refused') return null
  const pages = [...new Set(c.ops.map((o) => o.page))]
  const label = c.state === 'applied' ? L('ui.wiki.savedToWiki') : c.state === 'undone' ? L('ui.wiki.undoneInTheWiki') : c.state === 'conflict' ? L('ui.wiki.wikiChangeWithAConflict') : L('ui.wiki.proposedWikiChange')
  return (
    <div className={`memory-chip wiki-chip wiki-chip--${c.state}`}>
      <Icon name="layers" size={13} />
      <span className="memory-chip__label">{label}:</span>
      <span className="memory-chip__text">
        {pages.map((t) => (
          <button key={t} className="wiki-link" onClick={() => navigate({ kind: 'wiki', title: t })}>
            {t}
          </button>
        ))}
      </span>
      {c.state === 'applied' && (
        <button className="link" onClick={() => void call('wikiUndoChange', { id })}>
          {L('ui.wiki.undo')}
        </button>
      )}
      {c.state === 'pending' && (
        <>
          <button className="btn btn--xs btn--primary" onClick={() => void call('wikiApplyChange', { id })}>
            {L('ui.wiki.save')}
          </button>
          <button className="btn btn--xs btn--ghost" onClick={() => navigate({ kind: 'wiki', tab: 'pending' })}>
            {L('ui.wiki.view')}
          </button>
        </>
      )}
    </div>
  )
}

// On PostgreSQL the person explicitly shares a copy of the text. The original curator reports page edits.
// `icon`: under a reply, among its tools, a glyph with the words in its tooltip.
export function KeepInWiki({ message: { id: messageId, text }, icon = false }: { message: Pick<Message, 'id' | 'text'>; icon?: boolean }): ReactNode {
  const [state, setState] = useState<'idle' | 'busy' | 'done' | 'none'>('idle')
  const [error, setError] = useState('')
  // The message may be edited while the window asks: what the server copies is what it says once the person confirms.
  const now = useRef(text)
  useLayoutEffect(() => {
    now.current = text
  }, [text])
  if (state === 'done' || !serves('wikiKeepMessage')) return null
  const copy = onPostgres()
  const label = copy ? L('ui.wiki.keepText') : L('ui.wiki.saveToWiki')
  const words = state === 'busy' ? L('ui.wiki.saving') : state === 'none' ? L('ui.wiki.nothingToSave') : label
  const save = async (): Promise<void> => {
    setState('busy')
    setError('')
    try {
      if (copy && !(await confirmDialog({ title: label, body: L('ui.wiki.confirmKeepText'), confirm: label }))) return setState('idle')
      if (copy) {
        await keepMessageOnce({ id: messageId, text: now.current })
        toast(L('ui.wiki.textKept'))
        setState('done')
        return
      }
      const edits = await call('wikiKeepMessage', { messageId })
      setState(edits ? 'done' : 'none')
    } catch (e) {
      const message = (e as Error).message
      if (copy) toast(message)
      setState('idle')
      setError(message)
    }
  }
  return (
    <span className="wiki-keep">
      <button
        className={icon ? 'msg__copy wiki-keep__icon' : 'link'}
        title={icon ? words : undefined}
        aria-label={icon ? words : undefined}
        disabled={state === 'busy'}
        onClick={() => void save()}
      >
        {icon ? <Icon name="book" size={16} /> : words}
      </button>
      {error && <small className="field__error"> {error}</small>}
    </span>
  )
}

// ---------- a page ----------

// The sources a page cites, once each, in the order they appear.
function sourcesIn(body: string): { file: string; label: string }[] {
  const out = new Map<string, string>()
  for (const m of body.matchAll(/\[\[(fontes\/[^\]|\n]+)(?:\|([^\]\n]+))?\]\]/g)) {
    const file = m[1]!.trim()
    const name = file.replace(/^fontes\/\d{4}-\d\d-\d\d \d{4} /, '')
    if (!out.has(file)) out.set(file, m[2] && !/^(fonte|source)$/i.test(m[2].trim()) ? m[2].trim() : name)
  }
  return [...out].map(([file, label]) => ({ file, label }))
}

// Hidden, it leaves the page with what it asked: an answer on its way doesn't open it again.
function WikiHistory({ page, failed }: { page: WikiPage; failed: (text: string) => void }): ReactNode {
  const rev = useStore((s) => s.wikiRev)
  const who = useWho()
  const { title } = page
  const read = useCallback(async () => await call('wikiHistory', { title }), [title])
  const { value: versions = [], ...reading } = useAnswer(read, rev, isRefusal)
  // A version on its way, and then the page as read that it went over: the second click would be refused, with the
  // first one done.
  const going = useRef<WikiPage | 'now'>(undefined)
  const restore = async (id: number): Promise<void> => {
    if (going.current === 'now' || going.current === page) {
      return
    }
    const goOn = goOnFromHere(() => serves('wikiRestore'))
    if (!goOn.current()) {
      return
    }
    going.current = 'now'
    try {
      await call('wikiRestore', { id, expectedHash: page.hash })
      going.current = page
    } catch (error) {
      going.current = undefined
      notDone(goOn, title, L('ui.wiki.notRestored', { title }), failed)(error)
      return
    }
    if (goOn.finish() === 'here') {
      failed('')
    }
  }
  return (
    <section className="wk-page__more">
      <h5>{L('ui.wiki.history')}</h5>
      <NotRead name={L('ui.wiki.history')} reading={reading} />
      <ol className="wk-history">
        {versions.map((v) => (
          <li key={v.id}>
            <Who by={v.by} size={18} />
            <span>
              <b>{who(v.by)}</b> {v.action === 'create' ? L('ui.wiki.wrote') : v.action === 'delete' ? L('ui.wiki.deleted') : L('ui.wiki.changed')}
              <small>
                {when(v.at)}
                {v.reason ? ` · ${v.reason}` : ''}
              </small>
            </span>
            {v.after !== null && v.after !== page.body && (
              <button className="text-btn" onClick={() => void restore(v.id)}>
                {L('ui.wiki.restore')}
              </button>
            )}
          </li>
        ))}
      </ol>
    </section>
  )
}

const readSources = async (): Promise<WikiSource[]> => (takesSources() ? await call('wikiSources') : [])

function WikiPageRead({ page, data }: { page: WikiPage; data: WikiData | null }): ReactNode {
  const rev = useStore((s) => s.wikiRev)
  const who = useWho()
  const [history, setHistory] = useState(false)
  const { value: sources = [] } = useAnswer(readSources, rev, isRefusal)
  const [error, setError] = useState('')
  const missing = new Set(page.missing.map((t) => t.toLowerCase()))
  const cited = takesSources() ? sourcesIn(page.body) : []
  const remove = (): void => {
    const goOn = goOnFromHere(() => serves('wikiRemove'))
    if (!goOn.current()) {
      return
    }
    const failed = notDone(goOn, page.title, L('ui.wiki.pageNotDeleted', { title: page.title }), setError)
    void confirmDialog({
      title: L('ui.wiki.deleteTitle', { title: page.title }),
      body: L('ui.wiki.itCanBeRestoredFromTheHistory'),
      confirm: L('ui.wiki.deleteTitle2', { title: page.title })
    }).then((ok) => {
      if (!ok) {
        goOn.finish()
        return
      }
      if (goOn.current()) void call('wikiRemove', { title: page.title, expectedHash: page.hash }).then(() => goOn.finish({ kind: 'wiki' }), failed)
    }).catch(failed)
  }
  const kindOf = (t: string): string => data?.pages.find((p) => p.title === t)?.kind ?? ''
  return (
    <article className="wk-page" style={{ ['--k' as string]: kindColor(page.kind) }}>
      <div className="wk-page__kicker">
        <KindPill kind={page.kind} />
        <span className="wk-page__meta">
          <Who by={page.updatedBy} size={18} />
          {L('ui.wiki.whoRel', { who: who(page.updatedBy), rel: rel(page.updatedAt) })}
        </span>
      </div>
      <h1 className="wk-page__title">{page.title}</h1>
      <div className="wk-doc md">
        <Markdown urlTransform={safeUrl} remarkPlugins={[remarkGfm]} components={mdLinks(missing)}>
          {wikiLinks(page.body)}
        </Markdown>
      </div>

      {page.backlinks.length > 0 && (
        <section className="wk-page__more">
          <h5>{L('ui.wiki.pagesThatCiteThisOne')}</h5>
          <div className="wk-page__chips">
            {page.backlinks.map((t) => (
              <button key={t} className="wk-pill" style={{ ['--k' as string]: kindColor(kindOf(t)) }} onClick={() => navigate({ kind: 'wiki', title: t })}>
                <i />
                {t}
              </button>
            ))}
          </div>
        </section>
      )}
      {cited.length > 0 && (
        <section className="wk-page__more">
          <h5>{L('ui.wiki.sources2')}</h5>
          {cited.map((c) => {
            const s = sources.find((x) => x.file === c.file)
            return (
              <button key={c.file} className="wk-page__source" onClick={() => navigate({ kind: 'wiki', source: c.file })}>
                {s ? <SourceBadge s={s} /> : <Icon name="book" size={13} />}
                <span>
                  <b>{s?.title ?? c.label}</b>
                  {s && <small>{rel(s.addedAt)}</small>}
                </span>
              </button>
            )
          })}
        </section>
      )}
      {error && <p className="field__error">{error}</p>}
      {history && <WikiHistory page={page} failed={setError} />}

      <footer className="wk-page__tools">
        <button className="btn btn--primary btn--sm" title={L('ui.wiki.editE')} onClick={() => navigate({ kind: 'wiki', title: page.title, edit: true })}>
          <Icon name="edit" size={13} /> {L('ui.wiki.edit')}
        </button>
        <button className="btn btn--ghost btn--sm" onClick={() => setHistory(!history)}>
          <Icon name="clock" size={13} /> {history ? L('ui.wiki.hideHistory') : L('ui.wiki.history')}
        </button>
        <span className="grow" />
        <button className="btn btn--ghost btn--sm wk-icon-btn" title={L('ui.wiki.delete')} onClick={remove}>
          <Icon name="trash" size={14} />
        </button>
      </footer>
    </article>
  )
}

function WikiPageView({ title, data }: { title: string; data: WikiData | null }): ReactNode {
  const rev = useStore((s) => s.wikiRev)
  const read = useCallback(async () => await call('wikiPage', { title }), [title])
  const { value: page, ...reading } = useAnswer(read, rev, isRefusal)
  return (
    <>
      <NotRead name={title} reading={reading} />
      {page && <WikiPageRead page={page} data={data} />}
      {page === null && (
        <div className="wk-read">
          <h1 className="wk-read__title">{title}</h1>
          <p className="muted">{L('ui.wiki.thisPageDoesntExistYet')}</p>
          <button className="btn btn--primary" onClick={() => navigate({ kind: 'wiki', title, edit: true })}>
            {L('ui.wiki.writeThisPage')}
          </button>
        </div>
      )}
    </>
  )
}

// ---------- the editor (a page, or the schema when there's no title at all) ----------

const UNREAD = { body: '', id: 0, kind: '', name: '', page: undefined, said: '', schema: undefined }

// To who left before the answer. What they are writing somewhere else in the wiki isn't lost to it.
const tellUnsaved = (id: number): void => {
  const text = unsavedText(id)
  if (text === undefined) {
    return
  }
  toast(saidOfText(text), {
    label: L('ui.wiki.backToText'),
    run: () => {
      if (isWritingWiki()) {
        toast(L('ui.wiki.textWaits', { title: titleOfText(text) }))
        return
      }
      const editor = askForText(id)
      if (editor !== undefined) {
        navigate(editor)
      }
    }
  })
}

function WikiEditor({ title }: { title?: string }): ReactNode {
  const schemaMode = title === undefined
  // Read once, and nothing is written or saved before it comes: without the copy it was made on (`expectedHash`), a page
  // that is there would be saved as a new one. What the person writes goes over it, never the other way.
  const read = useCallback(async () => await openWikiText(title), [title])
  const { value: there, ...reading } = useAnswer(read, 0)
  // Only offered: without the wiki's own kinds, the usual ones are here, and the field for any other.
  const readKinds = useCallback(async (): Promise<string[]> => {
    if (schemaMode) return []
    const wiki = await call('wiki')
    return wiki.kinds
  }, [schemaMode])
  const { onRetry: askKinds, value: named = [] } = useAnswer(readKinds, 0)
  const [draft, setDraft] = useState<Partial<WikiText>>({})
  // Of a save made here. Before one, what is said is why the text that opened wasn't saved.
  const [error, setError] = useState<string>()
  const { body, id, kind, name, page, said, schema } = { ...UNREAD, ...there, ...draft }
  const why = error ?? said
  // The same as the draft, for an answer that comes with the editor gone.
  const written = useRef(draft)
  // The last that the server saved from here: the second click on Save is refused, and nothing was lost.
  const landed = useRef<WikiText>(undefined)
  // Two clicks on Save refused for the same reason are one notice.
  const told = useRef('')
  const isWritten = Object.keys(draft).length > 0
  useEffect(() => (isWritten ? holdWriting(id) : undefined), [id, isWritten])
  if (!there && !reading.lost) return null
  const write = (part: Partial<WikiText>): void => {
    written.current = { ...written.current, ...part }
    setDraft((d) => ({ ...d, ...part }))
    rewriteUnsaved(id, part)
  }
  const kinds = [...new Set([...DEFAULT_KINDS(), ...named])]
  const retry = (): void => {
    reading.onRetry()
    askKinds()
  }
  const save = (): void => {
    const goOn = goOnFromHere((s) => schemaMode ? reportAdmin(s) && configures() : serves('wikiSave'))
    if (!goOn.current()) {
      return
    }
    setError('')
    const account = wikiAccount()
    const sent = { body, kind: schemaMode ? '' : kind || DEFAULT_KINDS()[2]!, name }
    const saved = (to: View): string => {
      landed.current = sent
      dropUnsaved(account, id)
      return goOn.finish(to)
    }
    const failed = (e: Error): void => {
      const where = goOn.finish()
      if (landed.current !== undefined && isSameText(landed.current, sent)) {
        return
      }
      // Whoever wrote it is gone, or can't write here any more: nothing of it stays.
      if (where === 'expired') {
        dropUnsaved(account, id)
        return
      }
      keepUnsaved(account, { ...sent, ...written.current, id, page: page ?? null, refused: !isUnsure(e), schema, sent, why: e.message })
      if (where === 'here') {
        setError(e.message)
      } else if (told.current !== e.message) {
        told.current = e.message
        tellUnsaved(id)
      }
    }
    const saveSchema = async (): Promise<void> => {
      await checkSchema(id)
      // The check takes a moment, and whoever wrote it may be gone by now.
      if (!goOn.current()) {
        throw new Error('Whoever wrote this is gone')
      }
      await call('wikiSaveSchema', { text: body })
    }
    if (schemaMode) {
      return void saveSchema().then(() => saved({ kind: 'wiki' }), failed)
    }
    void call('wikiSave', { title: name, body, kind: sent.kind, expectedHash: page?.hash ?? '', ...(page ? { rename: page.title } : {}) }).then(
      (p) => saved({ kind: 'wiki', title: p.title }),
      failed
    )
  }
  // Leaving by here gives up what wasn't saved.
  const back = (): void => {
    dropUnsaved(wikiAccount(), id)
    navigate(schemaMode || page === null ? { kind: 'wiki' } : { kind: 'wiki', title: page?.title ?? title })
  }
  return (
    <Sheet
      fill
      title={schemaMode ? L('ui.wiki.wikiSchema') : page === null ? L('ui.wiki.newPage') : L('ui.wiki.editing')}
      lede={schemaMode ? (onPostgres() ? L('ui.wiki.schemaInstructions') : L('ui.wiki.pageTypesAndWritingRules2')) : L('ui.wiki.useMarkdownAndPageTitleLinks')}
      back={{ label: L('ui.wiki.back'), onClick: back }}
      actions={
        <>
          <button className="btn btn--ghost btn--sm" onClick={back}>
            {L('ui.wiki.cancel')}
          </button>
          <button className="btn btn--primary btn--sm" disabled={!there || (!schemaMode && !name.trim())} onClick={save}>
            {L('ui.wiki.save2')}
          </button>
        </>
      }
    >
      <div className="wiki-editor">
        <NotRead name={title ?? L('ui.wiki.wikiSchema')} reading={{ ...reading, onRetry: retry }} />
        {there && !schemaMode && (
          <div className="wiki-editor__head" style={{ ['--k' as string]: kindColor(kind) }}>
            <input className="wiki-editor__title" placeholder={L('ui.wiki.titleEGMarkLee')} value={name} onChange={(e) => write({ name: e.target.value })} autoFocus={!title} />
            <div className="wiki-editor__kinds">
              {kinds.map((k) => (
                <button key={k} type="button" className={`wk-pill ${fold(k) === fold(kind) ? 'is-on' : ''}`} style={{ ['--k' as string]: kindColor(k) }} onClick={() => write({ kind: k })}>
                  <i />
                  {k}
                </button>
              ))}
              <input className="wiki-editor__kind" placeholder={L('ui.wiki.otherType')} value={kinds.some((k) => fold(k) === fold(kind)) ? '' : kind} onChange={(e) => write({ kind: e.target.value })} />
            </div>
          </div>
        )}
        {why && <p className="field__error">{why}</p>}
        {there && (
          <div className="wiki-editor__panes">
            <textarea className="wiki-editor__text" value={body} onChange={(e) => write({ body: e.target.value })} spellCheck placeholder={L('ui.wiki.startWithAOneSentenceSummary')} />
            <div className="wiki-editor__preview wk-doc md">
              {body.trim() ? (
                <Markdown urlTransform={safeUrl} remarkPlugins={[remarkGfm]} components={mdLinks()}>
                  {wikiLinks(body)}
                </Markdown>
              ) : (
                <p className="muted">{L('ui.wiki.previewAppearsHere')}</p>
              )}
            </div>
          </div>
        )}
      </div>
    </Sheet>
  )
}
