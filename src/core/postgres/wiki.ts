// The team wiki on PostgreSQL (docs/postgres-wiki.md): the pages everyone signed in to an installation reads and
// writes, with the contract of the SQLite core (wiki, wikiPage, wikiSearch, wikiSave, wikiRemove, wikiHistory and
// wikiRestore in src/shared/rpc.ts; WikiPage, WikiHit and WikiVersion in src/shared/types.ts), made asynchronous and
// shared with everyone. Members can edit pages directly. A suggestion from a source changes a page only
// when an owner or administrator approves it.
//
// Whoever acts is read again from the database by the id the server's sign-in found, in the same transaction: a
// person removed is refused from the commit of their removal on. Every present person (the owner, an admin, a
// member, a member who sees only some agents and channels) reads and writes the same wiki, as on SQLite, where
// such a member reads every page written by hand.
//
// Writes take turns under WIKI_LOCK, after the shared administration lock: a save made on an older copy is refused
// (`expectedHash`), two creations of one title make one page and the other gets "already a page called…", and a
// rename never lands on a page made meanwhile. The key's primary key holds the same in the database.
import { and, asc, desc, eq, inArray, like, ne, or, sql, type SQL } from 'drizzle-orm'
import type { Pool, PoolClient } from 'pg'
import { L, locale } from '../../shared/lang'
import type { Result } from '../../shared/rpc'
import type { Person, WikiHit, WikiPage, WikiPageInfo, WikiVersion } from '../../shared/types'
import { shareAdministration } from './administration'
import { presentPerson } from './agents'
import { drizzleOn, type Tx } from './drizzle'
import { transaction } from './transaction'
import {
  cleanBody,
  cleanTitle,
  conflict,
  foldedOf,
  hashOf,
  invalid,
  kindOf,
  likeAnywhere,
  linksIn,
  metaOf,
  notAllowed,
  otherKind,
  ownFront,
  pageKey,
  refuse,
  searchWords,
  snippetOf,
  summaryOf,
  titleOf,
  versionGone,
  WIKI_LIMITS
} from './wiki-rules'
import { wikiPages, wikiVersions } from './wiki-schema'
import { wikiSources } from './wiki-sources-schema'
import { wikiChanges } from './wiki-changes-schema'
import { countWikiFindings } from './wiki-review-schema'

// The one wiki's writes take turns under this lock.
export const WIKI_LOCK = 731_804_322
const READ = 'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY'

type PageRow = typeof wikiPages.$inferSelect
type VersionRow = typeof wikiVersions.$inferSelect
// A page's row without its text: what lists and the map read.
const LISTED = { key: wikiPages.key, title: wikiPages.title, kind: wikiPages.kind, summary: wikiPages.summary, links: wikiPages.links, linkKeys: wikiPages.linkKeys, updatedAt: wikiPages.updatedAt, updatedBy: wikiPages.updatedBy }
type ListedRow = { [K in keyof typeof LISTED]: PageRow[K] }

export type WikiOverview = Result<'wiki'>
type Graph = WikiOverview['graph']
type Recent = WikiOverview['recent'][number]

// What a write did: its value, and whether anything changed (only then are pages told).
export interface Changed<T> {
  value: T
  changed: boolean
}

interface Put {
  title: string
  body: string
  kind?: string
  expectedHash?: string
  rename?: string
  // The body as it came: false for an earlier version put back, whose frontmatter was taken out when it was saved.
  front: boolean
  restored: boolean
}

export class PostgresWiki {
  constructor(private readonly pool: Pool) {}

  // Read counts in the same snapshot as the pages and history.
  async overview(actorId: string): Promise<WikiOverview> {
    return this.read(actorId, async (db) => {
      const pages = await db.select(LISTED).from(wikiPages).orderBy(asc(sql`lower(${wikiPages.title})`), asc(wikiPages.title))
      const log = await db
        .select({ at: wikiVersions.at, action: wikiVersions.action, title: wikiVersions.title, renamedFrom: wikiVersions.renamedFrom, name: sql<string>`(SELECT name FROM people WHERE id = ${wikiVersions.personId})` })
        .from(wikiVersions)
        .orderBy(desc(wikiVersions.at), desc(wikiVersions.id))
        .limit(WIKI_LIMITS.log)
      const recent = await db.select().from(wikiVersions).orderBy(desc(wikiVersions.at), desc(wikiVersions.id)).limit(WIKI_LIMITS.recent)
      const list = pages.map(infoOf)
      return {
        dir: '',
        pages: list,
        kinds: kindsOf(list),
        log: log.map(logLine),
        pending: await db.$count(wikiChanges, inArray(wikiChanges.state, ['pending', 'conflict'])),
        findings: await countWikiFindings(db),
        server: true,
        graph: graphOf(pages),
        recent: recent.map((v): Recent => {
          const { before: _b, after: _a, ...rest } = versionOf(v)
          return rest
        }),
        sources: await db.$count(wikiSources)
      }
    })
  }

  // A page by its title (any spelling of it), or null.
  async page(actorId: string, title: unknown): Promise<WikiPage | null> {
    if (typeof title !== 'string') invalid()
    return this.read(actorId, async (db) => {
      const [row] = await db.select().from(wikiPages).where(eq(wikiPages.key, pageKey(title as string)))
      return row ? pageOf(db, row) : null
    })
  }

  // The pages whose title or text has every word of `q` (or, when none has them all, any of them), accents and case
  // aside, those with the words in their title first, then the latest; each with the bit of text around them.
  async search(actorId: string, q: unknown): Promise<WikiHit[]> {
    const words = searchWords(q)
    return this.read(actorId, async db => (await searchWiki(db, words)).map(({ title, kind, snippet }) => ({ title, kind, snippet })))
  }

  // Creates or changes a page (contract: wikiSave). `expectedHash`: the copy the change was made on; a page that
  // moved on since, or was deleted, is refused. `rename`: the title the page had, to give it this one.
  async save(actorId: string, input: unknown, now = Date.now()): Promise<Changed<WikiPage>> {
    if (!input || typeof input !== 'object' || Array.isArray(input)) invalid()
    const p = input as Record<string, unknown>
    for (const k of ['kind', 'expectedHash', 'rename'] as const) if (p[k] !== undefined && typeof p[k] !== 'string') invalid()
    if (typeof p['title'] !== 'string' || typeof p['body'] !== 'string') invalid()
    const title = titleOf(p['title'] as string)
    const rename = typeof p['rename'] === 'string' ? cleanTitle(p['rename']) || undefined : undefined
    return this.write(actorId, (db, person) =>
      this.put(db, person, { title, body: p['body'] as string, ...(p['kind'] !== undefined ? { kind: p['kind'] as string } : {}), ...(p['expectedHash'] !== undefined ? { expectedHash: p['expectedHash'] as string } : {}), ...(rename ? { rename } : {}), front: true, restored: false }, now)
    )
  }

  // Deletes a page (any spelling of its title); its history stays. A title with no page changes nothing.
  async remove(actorId: string, title: unknown, now = Date.now(), expectedHash?: string): Promise<boolean> {
    if (typeof title !== 'string') invalid()
    const key = pageKey(title as string)
    if (!cleanTitle(title as string)) return false
    return this.write(actorId, async (db, person) => {
      const [row] = await db.select().from(wikiPages).where(eq(wikiPages.key, key))
      if (!row) return false
      if (expectedHash !== undefined && row.hash !== expectedHash) return conflict()
      await db.delete(wikiPages).where(eq(wikiPages.key, key))
      await db.insert(wikiVersions).values({ key, title: row.title, kind: row.kind, at: now, personId: person.id, action: 'delete', bodyBefore: row.body, bodyAfter: null })
      return true
    })
  }

  // What happened to a page (any spelling of its title, renames and deletions included), newest first.
  async history(actorId: string, title: unknown): Promise<WikiVersion[]> {
    if (typeof title !== 'string') invalid()
    return this.read(actorId, async (db) => {
      const rows = await db
        .select()
        .from(wikiVersions)
        .where(eq(wikiVersions.key, pageKey(title as string)))
        .orderBy(desc(wikiVersions.at), desc(wikiVersions.id))
        .limit(WIKI_LIMITS.history)
      return rows.map(versionOf)
    })
  }

  // Puts an earlier version's text back on its page, as it is called now (or under its old title, for a page
  // deleted since): an edit like any other, kept in the history. A deletion gives back the text it took.
  async restore(actorId: string, id: unknown, now = Date.now(), expectedHash?: string): Promise<Changed<WikiPage>> {
    if (typeof id !== 'number' || !Number.isSafeInteger(id) || id < 1) versionGone()
    return this.write(actorId, async (db, person) => {
      const [v] = await db.select().from(wikiVersions).where(eq(wikiVersions.id, id as number))
      if (!v) return versionGone()
      const body = v.action === 'delete' ? v.bodyBefore : v.bodyAfter
      if (body === null) return refuse(L('core.wiki.thereIsNoTextToRestoreIn'))
      const [current] = await db.select().from(wikiPages).where(eq(wikiPages.key, v.key))
      if (expectedHash !== undefined && (current?.hash ?? '') !== expectedHash) return conflict()
      if (current) return this.put(db, person, { title: current.title, body, expectedHash: current.hash, front: false, restored: true }, now)
      // Gone since: back under the last title it had (a version from before a rename has the older one), and kind.
      const [last] = await db.select({ title: wikiVersions.title, kind: wikiVersions.kind }).from(wikiVersions).where(eq(wikiVersions.key, v.key)).orderBy(desc(wikiVersions.id)).limit(1)
      return this.put(db, person, { title: last?.title ?? v.title, body, kind: v.kind, front: false, restored: true }, now)
    })
  }

  // ---------- inside ----------

  protected async put(db: Tx, person: Person, p: Put, now: number): Promise<Changed<WikiPage>> {
    const title = p.title
    const [old] = await db.select().from(wikiPages).where(eq(wikiPages.key, pageKey(p.rename ?? title)))
    if (old && p.expectedHash === '') return refuse(L('core.wiki.theresAlreadyAPageCalled', { title }))
    if (old && p.expectedHash !== undefined && old.hash !== p.expectedHash) return conflict()
    if (!old && p.expectedHash) return conflict()
    const key = pageKey(title)
    if (key !== old?.key) {
      const [other] = await db.select({ key: wikiPages.key }).from(wikiPages).where(eq(wikiPages.key, key))
      if (other) return refuse(L('core.wiki.theresAlreadyAPageCalled', { title }))
    }
    // Another spelling of a page that is there ("foo" for "Foo") is not a blind overwrite of it.
    if (old && !p.rename && p.expectedHash === undefined && old.title !== title) return refuse(L('core.wiki.theresAlreadyAPageCalled2', { there: old.title }))
    const own = p.front ? ownFront(p.body) : null
    const kind = kindOf(p.kind) ?? kindOf(own?.kind) ?? old?.kind ?? otherKind()
    const body = cleanBody(own ? own.body : p.body)
    if (body.length > WIKI_LIMITS.body) return refuse(L('shared.rpcShapes.textTooBigKeyUpToMax2Characters', { key: 'body', max: WIKI_LIMITS.body.toLocaleString('pt-BR'), max2: WIKI_LIMITS.body.toLocaleString('en-US') }))
    const meta = capped({ ...(own?.meta ?? {}), ...(old?.meta ?? {}) })
    if (old && old.key === key && old.title === title && old.kind === kind && old.body === body && sameMeta(old.meta, meta)) return { value: await pageOf(db, old), changed: false }
    if (!old) {
      const [{ n } = { n: 0 }] = await db.select({ n: sql<number>`count(*)::int` }).from(wikiPages)
      if (n >= WIKI_LIMITS.pages) return refuse(L('core.postgresWiki.tooManyPages', { max: WIKI_LIMITS.pages }))
    }
    const links = linksIn(body)
    const values = { key, title, kind, body, summary: summaryOf(body), meta, folded: foldedOf(title, body), links, linkKeys: links.map(pageKey), hash: hashOf({ title, kind, meta, body }), updatedAt: now, updatedBy: person.id }
    let row: PageRow
    if (old) {
      ;[row] = (await db.update(wikiPages).set(values).where(eq(wikiPages.key, old.key)).returning()) as [PageRow]
      // Its history goes with it to its new name.
      if (old.key !== key) await db.update(wikiVersions).set({ key }).where(eq(wikiVersions.key, old.key))
    } else {
      ;[row] = (await db.insert(wikiPages).values({ ...values, createdAt: now, createdBy: person.id }).returning()) as [PageRow]
    }
    await db.insert(wikiVersions).values({ key, title, kind, at: now, personId: person.id, action: old ? 'edit' : 'create', bodyBefore: old?.body ?? null, bodyAfter: body, renamedFrom: old && old.title !== title ? old.title : null, restored: p.restored })
    return { value: await pageOf(db, row), changed: true }
  }

  // Whoever acts, while they are here.
  private async actor(c: PoolClient, actorId: string, askedAt?: number): Promise<Person> {
    return (await presentPerson(c, actorId, askedAt)) ?? notAllowed()
  }

  // `askedAt`: see presentPerson.
  protected read<T>(actorId: string, fn: (db: Tx, person: Person) => Promise<T>, askedAt?: number): Promise<T> {
    return transaction(
      this.pool,
      async (c) => {
        const person = await this.actor(c, actorId, askedAt)
        return fn(drizzleOn(c), person)
      },
      READ
    )
  }

  // One write, in its own transaction, after the ones that came before. `askedAt`: see presentPerson.
  protected write<T>(actorId: string, fn: (db: Tx, person: Person) => Promise<T>, askedAt?: number): Promise<T> {
    return transaction(this.pool, async (c) => {
      await shareAdministration(c)
      const person = await this.actor(c, actorId, askedAt)
      await c.query('SELECT pg_advisory_xact_lock($1)', [WIKI_LOCK])
      return fn(drizzleOn(c), person)
    })
  }
}

// ---------- shapes ----------

function infoOf(r: Pick<ListedRow, 'title' | 'kind' | 'summary' | 'updatedAt' | 'updatedBy'>): WikiPageInfo {
  return { title: r.title, kind: r.kind, summary: r.summary, updatedAt: r.updatedAt, updatedBy: r.updatedBy }
}

async function pageOf(db: Tx, row: PageRow): Promise<WikiPage> {
  const there = row.linkKeys.length ? new Set((await db.select({ key: wikiPages.key }).from(wikiPages).where(inArray(wikiPages.key, row.linkKeys))).map((r) => r.key)) : new Set<string>()
  const backlinks = await db
    .select({ title: wikiPages.title })
    .from(wikiPages)
    .where(and(sql`${row.key} = ANY(${wikiPages.linkKeys})`, ne(wikiPages.key, row.key)))
    .orderBy(asc(wikiPages.title))
  return {
    ...infoOf(row),
    body: row.body,
    meta: metaOf(row.meta, row.kind, row.createdAt, row.updatedAt),
    hash: row.hash,
    links: row.links,
    missing: row.links.filter((t) => !there.has(pageKey(t))),
    backlinks: backlinks.map((b) => b.title),
    file: ''
  }
}

function versionOf(v: VersionRow): WikiVersion {
  return {
    id: v.id,
    title: v.title,
    at: v.at,
    by: v.personId,
    action: v.action,
    before: v.bodyBefore,
    after: v.bodyAfter,
    ...(v.restored ? { reason: L('core.wiki.restoredAnEarlierVersion') } : {})
  }
}

// A line of the log, as the SQLite wiki's registro.md has it: when, who, what.
function logLine(v: { at: number; action: VersionRow['action']; title: string; renamedFrom: string | null; name: string | null }): string {
  const when = new Date(v.at).toLocaleString(locale(), { dateStyle: 'short', timeStyle: 'short' })
  const byName = v.name ?? '?'
  const what =
    v.action === 'create'
      ? L('core.wiki.bynameCreatedTitle', { byName, title: v.title })
      : v.action === 'delete'
        ? L('core.wiki.bynameDeletedTitle', { byName, title: v.title })
        : v.renamedFrom
          ? L('core.wiki.bynameRenamedRenameToTitle', { byName, rename: v.renamedFrom, title: v.title })
          : L('core.wiki.bynameEditedTitle', { byName, title: v.title })
  return `${when} · ${what}`
}

// The kinds in use, Other last.
function kindsOf(pages: WikiPageInfo[]): string[] {
  const other = otherKind()
  return [...new Set(pages.map((p) => p.kind))].sort((a, b) => (a === other ? 1 : b === other ? -1 : a.localeCompare(b, locale())))
}

// The map: every page, and every page linked to that nobody wrote yet (named as the first link to it writes it),
// with a line for each pair that links, once.
function graphOf(pages: ListedRow[]): Graph {
  const byKey = new Map(pages.map((p) => [p.key, p.title]))
  const ghosts = new Map<string, string>()
  const edges: [string, string][] = []
  const seen = new Set<string>()
  for (const p of pages) {
    p.linkKeys.forEach((k, i) => {
      let b = byKey.get(k)
      if (!b) {
        b = ghosts.get(k) ?? p.links[i] ?? k
        ghosts.set(k, b)
      }
      const pair = [p.title, b].sort().join('\n')
      if (p.title === b || seen.has(pair)) return
      seen.add(pair)
      edges.push([p.title, b])
    })
  }
  const degree = new Map<string, number>()
  for (const [a, b] of edges) degree.set(a, (degree.get(a) ?? 0) + 1).set(b, (degree.get(b) ?? 0) + 1)
  return {
    nodes: [...pages.map((p) => ({ title: p.title, kind: p.kind, links: degree.get(p.title) ?? 0 })), ...[...ghosts.values()].map((t) => ({ title: t, kind: '', links: degree.get(t) ?? 0, missing: true }))],
    edges
  }
}

function capped(meta: Record<string, string>): Record<string, string> {
  return Object.fromEntries(Object.entries(meta).slice(0, WIKI_LIMITS.metaKeys))
}
function sameMeta(a: Record<string, string>, b: Record<string, string>): boolean {
  const ka = Object.keys(a)
  return ka.length === Object.keys(b).length && ka.every((k) => a[k] === b[k])
}

// The same search for a signed-in person and a tool under the caller's transaction.
type IndexedHit = WikiHit & { key: string; hash: string }
export async function searchWiki(db: Tx, words: string[], limit: number = WIKI_LIMITS.hits): Promise<IndexedHit[]> {
  if (!words.length) return []
  const hits = async (all: boolean): Promise<IndexedHit[]> => {
    const each: SQL[] = words.map((w) => like(wikiPages.folded, likeAnywhere(w)))
    // A title never holds a line break, so the folded text's first line is its title.
    const inTitle = words.map((w) => sql`(CASE WHEN split_part(${wikiPages.folded}, chr(10), 1) LIKE ${likeAnywhere(w)} THEN 1 ELSE 0 END)`)
    const rows = await db
      .select({ key: wikiPages.key, hash: wikiPages.hash, title: wikiPages.title, kind: wikiPages.kind, titled: sql<number>`(${sql.join(inTitle, sql` + `)})` })
      .from(wikiPages)
      .where(all ? and(...each) : or(...each))
      .orderBy(desc(sql`(${sql.join(inTitle, sql` + `)})`), desc(wikiPages.updatedAt), asc(wikiPages.key))
      .limit(limit)
    if (!rows.length) return []
    const bodies = new Map((await db.select({ key: wikiPages.key, body: wikiPages.body }).from(wikiPages).where(inArray(wikiPages.key, rows.map((r) => r.key)))).map((r) => [r.key, r.body]))
    return rows.map((r) => ({ key: r.key, hash: r.hash, title: r.title, kind: r.kind, snippet: snippetOf(bodies.get(r.key) ?? '', words) }))
  }
  const all = await hits(true)
  return all.length || words.length === 1 ? all : hits(false)
}
