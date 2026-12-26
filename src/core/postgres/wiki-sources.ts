// Only an explicit link import contacts a site. Reading a saved source never fetches it again.
import { randomUUID } from 'node:crypto'
import { isIP } from 'node:net'
import { and, count, desc, eq, or, sql } from 'drizzle-orm'
import type { Pool } from 'pg'
import { leftOut } from '../../shared/destinations'
import { L } from '../../shared/lang'
import { blockedAddress } from '../../shared/net'
import type { Params, Result } from '../../shared/rpc'
import type { Person, WikiSource } from '../../shared/types'
import { adminError, isAdmin } from '../policy-people'
import { blockedRefusal, destinationRules, tellBlocked } from './destinations'
import { bodyOf, cleanFileName, decodeUpload, DOC_LIMITS, fileKind } from './documents-rules'
import type { Tx } from './drizzle'
import type { Reach } from './page-reach'
import { readWithin } from './page-reach'
import { Refusal } from './refusal'
import { activity } from './schema'
import { PostgresWiki, WIKI_LOCK } from './wiki'
import { refuseSourceChanges } from './wiki-changes'
import { textOf } from './wiki-changes-rules'
import { wikiChanges } from './wiki-changes-schema'
import { cleanTitle, clip, invalid, refuse, WIKI_LIMITS } from './wiki-rules'
import { wikiInstructions, wikiSources as sources } from './wiki-sources-schema'

type Extract = (name: string, data: Buffer) => Promise<string>
// led: the places it was asked of, redirects included, by their origins. blocked: where the team's list stopped it, the
// address asked for or one it redirected to.
export type LinkRead = { title: string; text: string; led?: string[] } | { blocked: string }
export interface WikiSourcesOptions {
  extract?: Extract
  // As an agent's page is read (ReadPage in web-use.ts). `who`: the person whose link it is.
  readLink?: (url: string, reach: Reach, signal: AbortSignal, who: string) => Promise<LinkRead | undefined>
}
// A link being read.
interface LinkReading {
  // As write() asks when it is saved: whoever is no longer here is refused.
  reach: Reach
  // Ends it.
  stop: AbortController
}
type Revision = { documentId: string; documentVersion: number }
type Contribution = Pick<typeof sources.$inferSelect, 'kind' | 'title' | 'body' | 'data'> & { url?: string }
const META = { id: sources.id, file: sources.file, title: sources.title, kind: sources.kind, url: sources.url, addedAt: sources.addedAt, addedBy: sources.addedBy }
type Meta = Pick<typeof sources.$inferSelect, keyof typeof META>

function view({ url, ...row }: Meta, changes: number): WikiSource {
  const origin = url ? { url } : row.kind === 'file' ? { original: `fontes/arquivos/${row.id}/${row.title}` } : {}
  return { ...row, origin, status: 'done', changes }
}

// The UI opens an id after a write, or a [[fontes/...]] target from the source list and page citations.
function matches(id: string) {
  if (typeof id !== 'string' || id.length > 400 || id.includes('\0')) return invalid()
  return or(eq(sources.id, id), eq(sources.file, id))
}

export function wikiNote(input: Params<'wikiAddNote'>): Contribution {
  const body = textOf(input?.text, WIKI_LIMITS.body).trim()
  const given = input.title ?? ''
  if (typeof given !== 'string' || given.length > 200 || /[\0\ud800-\udfff]/u.test(given)) return refuse(L('core.index.thatTitleHasCharactersThat'))
  const first = cleanTitle(body.split('\n', 1)[0]!.replace(/^#+\s*/, ''))
  const title = clip(cleanTitle(given), 200, 800) || clip(first, 60, 240) || L('core.index.note')
  return { title, body, kind: 'note', data: null }
}

// The worker also checks DNS answers, the allowed destinations and every redirect through safeFetch. Only the
// address used for the request belongs in the team copy. Fragments can contain private state.
export function publicUrl(raw: string): URL | undefined {
  if (!/^https?:\/\//i.test(raw) || /[\u0000-\u001f\u007f\\]/.test(raw)) return undefined
  const url = URL.parse(raw)
  if (!url || url.username || url.password) return undefined
  url.hash = ''
  const host = url.hostname.replace(/^\[|\]$/g, '')
  return url.href.length > 4000 || (isIP(host) && blockedAddress(host)) ? undefined : url
}

const publicLink = (value: unknown): URL => publicUrl(textOf(value, 4000).trim()) ?? invalid()

function readableFile(name: string, data: Buffer) {
  if (typeof name !== 'string' || name.length > 300 || /[\u0000-\u001f\u007f\ud800-\udfff]/u.test(name)) return refuse(L('core.index.thatFileNameHasCharacters'))
  const title = cleanFileName(cleanTitle(name))
  if (!title) return refuse(L('core.index.thatFileNameHasCharacters'))
  if (!Buffer.isBuffer(data) || !data.length || data.length > DOC_LIMITS.bytes) return invalid()
  const { kind } = fileKind(title, data)
  if (kind === 'image' || kind === 'html') return refuse(L('core.wikiExtract.iCantReadExtFilesYetPdfWord', { ext: title.slice(title.lastIndexOf('.')) }))
  return { title, kind }
}

function fileSource(title: string, data: Buffer, text: string | null): Contribution {
  if (!text?.trim()) return refuse(L('core.postgresDocuments.noText'))
  const body = textOf(text, WIKI_LIMITS.body).trim()
  if (body.length > DOC_LIMITS.text && [...body].length > DOC_LIMITS.text) return invalid()
  return { title, body, kind: 'file', data }
}

// Check the original bytes and read them before opening a transaction. A failed or empty
// extraction saves nothing. A worker that is busy returns its own refusal.
export async function wikiFile(input: Params<'wikiAddFile'>, extract: Extract): Promise<Contribution> {
  const data = decodeUpload(input?.data)
  const { title, kind } = readableFile(input.name, data)
  // UTF-8 needs at most four bytes per character. fileKind already validated the whole
  // upload. Keep the full original, but avoid spreading a 10 MiB text into a character array.
  const plain = kind === 'text' || kind === 'markdown' || kind === 'csv'
  const read = plain ? data.subarray(0, DOC_LIMITS.text * 4) : data
  return fileSource(title, data, await bodyOf(kind, title, read, extract))
}

// A transaction that also needs Documentos takes this lock first, in the order of agent-knowledge.ts.
export async function lockWiki(db: Tx): Promise<void> {
  await db.execute(sql`SELECT pg_advisory_xact_lock(${WIKI_LOCK})`)
}

// The caller has checked the person and audience under the administration and chat locks.
export async function addWikiNote(db: Tx, person: Person, input: Params<'wikiAddNote'>, now: number): Promise<WikiSource> {
  const note = wikiNote(input)
  await lockWiki(db)
  return insertSource(db, person, note, now)
}

// Called only after verifying edit access, the current revision and its audience under both locks.
// Return the same public metadata as a listing, without loading a second copy of the bytes.
export async function publishedSource(db: Tx, revision: Revision): Promise<WikiSource | undefined> {
  const [found] = await db.select({ ...META, changes: db.$count(wikiChanges, eq(wikiChanges.sourceId, sources.id)) })
    .from(sources).where(and(eq(sources.documentId, revision.documentId), eq(sources.documentVersion, revision.documentVersion)))
  if (!found) return undefined
  const { changes, ...row } = found
  return view(row, changes)
}

// Documentos has already extracted the text and checked the audience under the same locks.
// Copy both representations so a later move, replacement or purge never changes an existing citation.
export async function addWikiFile(db: Tx, person: Person, input: { name: string; text: string; data: Buffer }, now: number, revision?: Revision): Promise<WikiSource> {
  const { title } = readableFile(input.name, input.data)
  const file = fileSource(title, input.data, input.text)
  await lockWiki(db)
  return insertSource(db, person, file, now, revision)
}

export function checkSourceSpace(used: { n: number; bytes: number }, source: Contribution): void {
  if (used.n >= DOC_LIMITS.teamFiles) refuse(L('core.postgresWiki.tooManySources', { max: DOC_LIMITS.teamFiles }))
  const bytes = Buffer.byteLength(source.body) + Buffer.byteLength(source.url ?? '') + (source.data?.length ?? 0)
  if (used.bytes + bytes > DOC_LIMITS.teamBytes) refuse(L('core.postgresWiki.noSpace'))
}

async function insertSource(db: Tx, person: Person, source: Contribution, now: number, revision?: Revision): Promise<WikiSource> {
  const [used] = await db.select({
    n: count(),
    bytes: sql<number>`coalesce(sum(octet_length(${sources.body}) + coalesce(octet_length(${sources.url}), 0) + coalesce(octet_length(${sources.data}), 0)), 0)`.mapWith(Number)
  }).from(sources)
  checkSourceSpace(used!, source)

  // Keep the id in the link so even a deleted citation cannot start pointing to a later
  // contribution made in the same minute with the same title.
  const id = randomUUID()
  const stamp = new Date(now).toISOString().slice(0, 16).replace('T', ' ').replace(':', '')
  const label = clip(source.title.replace(/[\\/:*?"<>|#\[\]]/g, '-'))
  const file = `fontes/${stamp} ${label} ${id}`
  const [row] = await db.insert(sources).values({ ...source, ...revision, id, file, addedBy: person.id, addedAt: now }).returning(META)
  return view(row!, 0)
}

export async function wikiInstructionsFor(db: Tx): Promise<string> {
  const [row] = await db.select({ body: wikiInstructions.body }).from(wikiInstructions)
  return row?.body ?? L('core.postgresWiki.instructions')
}

// What there is to save of a page that was read. Undefined: nothing.
function linkSource(url: URL, page: LinkRead | undefined): Contribution | undefined {
  if (!page || 'blocked' in page || !page.text.trim()) {
    return undefined
  }
  const title = clip(cleanTitle(page.title), 200, 800) || clip(url.hostname, 200, 800)
  return { kind: 'link', title, body: textOf(page.text, WIKI_LIMITS.body).trim(), url: url.href, data: null }
}

// Said to whoever still waited for a page when the server stopped.
function refuseIfStopped(stopped?: AbortSignal): void {
  if (stopped?.aborted === true) {
    refuse(L('core.postgresWiki.linkCutShort'))
  }
}

async function stopIfGone({ reach, stop }: LinkReading): Promise<void> {
  try {
    await reach()
  } catch (error) {
    // What could not be asked now is asked before the page is opened.
    if (error instanceof Refusal) {
      stop.abort(error)
    }
  }
}

export class PostgresWikiSources extends PostgresWiki {
  // By the person whose link it is.
  private readonly readingLinks = new Map<string, LinkReading>()

  constructor(pool: Pool, private readonly options: WikiSourcesOptions = {}) {
    super(pool)
  }

  list(actorId: string): Promise<WikiSource[]> {
    return this.read(actorId, async (db) => {
      const rows = await db.select({ ...META, changes: db.$count(wikiChanges, eq(wikiChanges.sourceId, sources.id)) })
        .from(sources).orderBy(desc(sources.addedAt), desc(sources.id)).limit(100)
      return rows.map(({ changes, ...row }) => view(row, changes))
    })
  }

  source(actorId: string, id: string): Promise<Result<'wikiSource'>> {
    return this.read(actorId, async (db) => {
      const [source] = await db.select({ ...META, body: sources.body, changes: db.$count(wikiChanges, eq(wikiChanges.sourceId, sources.id)) })
        .from(sources).where(matches(id))
      if (!source) return null
      const { body, changes, ...row } = source
      return { ...view(row, changes), text: `# ${row.title}\n\n${body}\n` }
    })
  }

  original(actorId: string, id: string): Promise<Result<'wikiOpenOriginal'>> {
    return this.read(actorId, async (db) => {
      const [row] = await db.select({ title: sources.title, data: sources.data }).from(sources).where(matches(id))
      return row?.data ? { name: row.title, data: row.data.toString('base64') } : null
    })
  }

  async addNote(actorId: string, input: Params<'wikiAddNote'>, now = Date.now()): Promise<WikiSource> {
    const note = wikiNote(input)
    return this.write(actorId, (db, person) => insertSource(db, person, note, now))
  }

  async addFile(actorId: string, input: Params<'wikiAddFile'>, now = Date.now()): Promise<WikiSource> {
    const askedAt = Date.now()
    const file = await wikiFile(input, this.options.extract ?? (async () => ''))
    return this.write(actorId, (db, person) => insertSource(db, person, file, now), askedAt)
  }

  // `stopped`: aborted when the server stops. A link still being read ends there, wherever it is; one already read is
  // saved.
  async addLink(actorId: string, input: Params<'wikiAddLink'>, now = Date.now(), stopped?: AbortSignal): Promise<WikiSource> {
    const askedAt = Date.now()
    const url = publicLink(input?.url)
    const reach: Reach = async () => {
      const rules = await this.read(actorId, destinationRules, askedAt)
      return leftOut(rules, url) === undefined ? rules : undefined
    }
    // Whoever is not here, or asks for a place left out, is told so now and not once their turn comes. The connection is
    // released before the reader starts, and write() checks them and the list again.
    const list = await reach()
    refuseIfStopped(stopped)
    if (this.readingLinks.has(actorId)) return refuse(L('core.postgresWiki.linksBusy'))
    const reading: LinkReading = { reach, stop: new AbortController() }
    this.readingLinks.set(actorId, reading)
    const cut = stopped === undefined ? reading.stop.signal : AbortSignal.any([reading.stop.signal, stopped])
    let page: LinkRead | undefined
    try {
      page = list && (await readWithin(reach, async (asked) => await this.pageAt(url, asked, cut, actorId)))
      reading.stop.signal.throwIfAborted()
      refuseIfStopped(stopped)
    } finally {
      this.readingLinks.delete(actorId)
    }
    const source = linkSource(url, page)
    const saved = await this.write(actorId, async (db, person) => {
      // The list may have changed since the reader had it, for any of the places the page came from.
      const blocked = page && 'blocked' in page ? page.blocked : leftOut(await destinationRules(db), url, page?.led)
      if (blocked !== undefined) {
        await tellBlocked(db, { actor: actorId, at: now, place: blocked, target: 'wiki' })
        return { blocked }
      }
      return source ? await insertSource(db, person, source, now) : refuse(L('core.postgresWiki.pageUnreadable'))
    }, askedAt)
    if ('blocked' in saved) {
      throw blockedRefusal(saved.blocked)
    }
    return saved
  }

  // Why a page could not be read stays here: the words may be the site's.
  private async pageAt(url: URL, reach: Reach, signal: AbortSignal, who: string): Promise<LinkRead | undefined> {
    try {
      return await this.options.readLink?.(url.href, reach, signal, who)
    } catch (error) {
      if (error instanceof Refusal) {
        throw error
      }
      return undefined
    }
  }

  // Who may be here changed. A link read for someone who is not any more is let go of at once, wherever it is, and what
  // its reader had goes to the next one.
  accessMoved(): void {
    for (const reading of this.readingLinks.values()) {
      void stopIfGone(reading)
    }
  }

  removeSource(actorId: string, id: string, now = Date.now()): Promise<boolean> {
    return this.write(actorId, async (db, person) => {
      if (!isAdmin(person)) return refuse(adminError())
      const [found] = await db.select({ id: sources.id }).from(sources).where(matches(id))
      if (!found) return false
      await refuseSourceChanges(db, found.id, now)
      await db.delete(sources).where(eq(sources.id, found.id))
      await db.insert(activity).values({ id: randomUUID(), personId: person.id, at: now, kind: 'wiki.source_removed', target: found.id })
      return true
    })
  }

  async schema(actorId: string): Promise<string> {
    // transaction() treats a bare string as a refusal.
    const result = await this.read(actorId, async (db) => ({ body: await wikiInstructionsFor(db) }))
    return result.body
  }

  async saveSchema(actorId: string, text: string, now = Date.now()): Promise<boolean> {
    textOf(text, WIKI_LIMITS.body, true)
    return this.write(actorId, async (db, person) => {
      if (!isAdmin(person)) return refuse(adminError())
      if ((await wikiInstructionsFor(db)) === text) return false
      const values = { body: text, updatedAt: now, updatedBy: person.id }
      await db.insert(wikiInstructions).values({ id: 1, ...values }).onConflictDoUpdate({ target: wikiInstructions.id, set: values })
      return true
    })
  }
}
