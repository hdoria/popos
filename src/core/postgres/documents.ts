// Documentos on PostgreSQL (docs/postgres-documents.md): each person's own folders and files, with the contract of the
// SQLite core (docs, docFolderSave, docAdd… in src/shared/rpc.ts; DocsTree, Doc and DocFolder in src/shared/docs.ts),
// made asynchronous and kept to what PostgreSQL has: a personal folder per person and the folders they make in it.
//
// Everything is its person's alone: every read and write names the caller as owner, so no role, the owner's or an
// admin's included, reads, finds or changes another's. Whoever acts is read again from the database by the id the
// server's sign-in found, in the same transaction: someone removed is refused from the commit of their removal on, and
// their files with them. An id that isn't one of the caller's gets the same answer as one that never existed.
//
// A person's writes take turns under DOCS_LOCK and their id, after the shared administration lock: two uploads at once
// each count what the other committed, and a rename never lands on a file purged meanwhile. The text of a PDF, Word or
// Excel file is read before the transaction opens (`extract`), so no lock waits on it.
import { randomUUID } from 'node:crypto'
import { and, asc, count, desc, eq, ilike, inArray, isNull, ne, or, sql, sum, type SQL } from 'drizzle-orm'
import type { Pool, PoolClient } from 'pg'
import { actorOfPerson, docKind, type Doc, type DocEvent, type DocFolder, type DocHit, type DocKind, type DocsTree, type DocVersion } from '../../shared/docs'
import { L } from '../../shared/lang'
import type { Person } from '../../shared/types'
import { shareAdministration } from './administration'
import { presentPerson } from './agents'
import { documentEvents, documentFolders, documents } from './documents-schema'
import { bodyOf, cleanFileName, cleanName, cleanText, decodeUpload, DOC_LIMITS, docGone, fileKind, folderGone, idOf, invalid, likeAnywhere, notAKind, refuse, searchWords, sha256, summaryOf, uniqueName, unsupportedHere } from './documents-rules'
import { drizzleOn, type Tx } from './drizzle'
import { transaction } from './transaction'

// Each person's document writes take turns under this lock and the hash of their id.
const DOCS_LOCK = 731_804_318
const lockDocs = async (c: PoolClient, owner: string): Promise<void> => void (await c.query('SELECT pg_advisory_xact_lock($1, hashtext($2))', [DOCS_LOCK, owner]))
const READ = 'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY'

type FolderRow = typeof documentFolders.$inferSelect
// A file's row without its bytes or its text: what every list and every write reads.
const META = {
  id: documents.id,
  owner: documents.owner,
  folderId: documents.folderId,
  name: documents.name,
  kind: documents.kind,
  mime: documents.mime,
  summary: documents.summary,
  size: documents.size,
  hash: documents.hash,
  createdAt: documents.createdAt,
  updatedAt: documents.updatedAt,
  trashedAt: documents.trashedAt
}
type DocRow = { [K in keyof typeof META]: (typeof documents.$inferSelect)[K] }

// A folder as the contract has it: always private to its person, never shared, never asking for approval.
export function folderFromRow(row: FolderRow): DocFolder {
  return { id: row.id, parentId: row.parentId, name: row.name, rule: row.rule, access: null, privateTo: row.owner, needsApproval: false, createdBy: actorOfPerson(row.owner), createdAt: row.createdAt }
}

// A file as the contract has it: one version, made and changed by its person, with none of the team's workflow.
export function docFromRow(row: DocRow): Doc {
  const by = actorOfPerson(row.owner)
  return {
    id: row.id,
    folderId: row.folderId,
    name: row.name,
    kind: row.kind,
    summary: row.summary,
    size: row.size,
    hash: row.hash,
    version: 1,
    origin: {},
    createdBy: by,
    createdAt: row.createdAt,
    updatedBy: by,
    updatedAt: row.updatedAt,
    trashedAt: row.trashedAt,
    status: null,
    officialVersion: null,
    statusBy: null,
    statusAt: null,
    statusNote: '',
    routineId: null,
    catalogedAt: null,
    filing: null
  }
}

// A file as the download serves it.
export interface DocFile {
  name: string
  kind: DocKind
  mime: string
  data: Buffer
}

// What a write did: the file or folder as it is now, and whether anything changed (only then are pages told).
export interface Changed<T> {
  value: T
  changed: boolean
}

export interface DocumentsOptions {
  limits?: Partial<Limits>
  // The text of a PDF, Word or Excel file (src/core/wiki-extract.ts extractFile); a failure keeps the file without text.
  extract?: (name: string, data: Buffer) => Promise<string>
}

const noExtract = async (): Promise<string> => ''
type Limits = Record<keyof typeof DOC_LIMITS, number>

export class PostgresDocuments {
  private readonly limits: Limits
  private readonly extract: (name: string, data: Buffer) => Promise<string>

  constructor(
    private readonly pool: Pool,
    o: DocumentsOptions = {}
  ) {
    this.limits = { ...DOC_LIMITS, ...o.limits }
    this.extract = o.extract ?? noExtract
  }

  // What this person sees: their folders, their files (the trashed ones too) and that they may change all of it. Their
  // personal folder is made the first time they look.
  async tree(actorId: string, now = Date.now()): Promise<DocsTree> {
    const read = (): Promise<DocsTree | undefined> =>
      transaction(
        this.pool,
        async (c) => {
          const actor = await this.actor(c, actorId)
          const db = drizzleOn(c)
          const folders = await db.select().from(documentFolders).where(eq(documentFolders.owner, actor.id)).orderBy(asc(documentFolders.createdAt), asc(documentFolders.id))
          if (!folders.some((f) => f.parentId === null)) return undefined
          const docs = await db.select(META).from(documents).where(eq(documents.owner, actor.id)).orderBy(desc(documents.updatedAt), asc(documents.id))
          const can: DocsTree['can'] = {}
          for (const f of folders) can[f.id] = 'edit'
          return { folders: folders.map(folderFromRow), docs: docs.map(docFromRow), dates: [], can, forAll: [] }
        },
        READ
      )
    const tree = await read()
    if (tree) return tree
    await transaction(this.pool, async (c) => {
      await shareAdministration(c)
      const actor = await this.actor(c, actorId)
      await drizzleOn(c)
        .insert(documentFolders)
        .values({ id: randomUUID(), owner: actor.id, parentId: null, name: cleanName(L('core.docs.onlyMine')) || 'Personal', rule: cleanText(L('core.docs.yourPersonalFilesOnlyYou'), this.limits.rule), createdAt: now })
        .onConflictDoNothing({ target: documentFolders.owner, where: isNull(documentFolders.parentId) })
    })
    return (await read()) ?? refuse(L('core.postgresTasks.notAllowed'))
  }

  // A new folder inside one of this person's (no id), or one of theirs changed: its name, what it is for and where it
  // is. The personal folder keeps its name and its place. None is ever shared or asks for approval.
  async saveFolder(actorId: string, input: unknown, now = Date.now()): Promise<Changed<DocFolder>> {
    if (!input || typeof input !== 'object' || Array.isArray(input)) invalid()
    const p = input as Record<string, unknown>
    if (p['access'] !== undefined && p['access'] !== null) refuse(L('core.docs.personalFolderCannotBeShared'))
    if (p['needsApproval'] === true) refuse(L('core.docs.personalFolderCannotBeShared'))
    if (typeof p['name'] !== 'string' || typeof p['rule'] !== 'string') invalid()
    if (p['parentId'] !== null && typeof p['parentId'] !== 'string') invalid()
    const id = p['id'] === undefined ? undefined : (idOf(p['id']) ?? folderGone())
    const parentId = p['parentId'] === null ? null : (idOf(p['parentId']) ?? folderGone())
    const name = cleanName(p['name'] as string)
    const rule = cleanText(p['rule'] as string, this.limits.rule)
    return this.write(actorId, async (c, db, owner) => {
      const folders = await db.select().from(documentFolders).where(eq(documentFolders.owner, owner))
      const byId = new Map(folders.map((f) => [f.id, f]))
      const depth = (fid: string): number => {
        let n = 0
        for (let f = byId.get(fid); f?.parentId && n <= folders.length; f = byId.get(f.parentId)) n++
        return n
      }
      const siblingTaken = (parent: string, except?: string) => async (candidate: string) =>
        (await db.select({ id: documentFolders.id }).from(documentFolders).where(and(eq(documentFolders.parentId, parent), sql`lower(${documentFolders.name}) = lower(${candidate})`, except ? ne(documentFolders.id, except) : undefined)).limit(1)).length > 0
      if (id === undefined) {
        // Only inside a folder of theirs: the top holds only each person's personal folder here.
        if (parentId === null) return unsupportedHere()
        if (!byId.has(parentId)) return folderGone()
        if (!name) return refuse(L('core.docsCore.giveTheFolderAName'))
        if (folders.length >= this.limits.folders) return refuse(L('core.postgresDocuments.tooManyFolders', { max: this.limits.folders }))
        if (depth(parentId) + 1 > this.limits.depth) return refuse(L('core.postgresDocuments.tooDeep', { max: this.limits.depth }))
        const [row] = await db
          .insert(documentFolders)
          .values({ id: randomUUID(), owner, parentId, name: await uniqueName(name, siblingTaken(parentId)), rule, createdAt: now })
          .returning()
        return { value: folderFromRow(row!), changed: true }
      }
      const f = byId.get(id) ?? folderGone()
      if (f.parentId === null) {
        // The personal folder: only what it is for changes.
        if (rule === f.rule) return { value: folderFromRow(f), changed: false }
        const [row] = await db.update(documentFolders).set({ rule }).where(and(eq(documentFolders.id, f.id), eq(documentFolders.owner, owner))).returning()
        return { value: folderFromRow(row!), changed: true }
      }
      if (!name) return refuse(L('core.docsCore.giveTheFolderAName'))
      if (parentId === null) return unsupportedHere()
      if (!byId.has(parentId)) return folderGone()
      if (parentId !== f.parentId) {
        // Not inside itself, nor deeper than a folder may go with everything under it.
        const under = subtree(folders, f.id)
        if (under.has(parentId)) return refuse(L('core.docsCore.folderCantGoInsideItself'))
        const height = Math.max(...[...under].map((u) => depth(u))) - depth(f.id)
        if (depth(parentId) + 1 + height > this.limits.depth) return refuse(L('core.postgresDocuments.tooDeep', { max: this.limits.depth }))
      }
      const kept = await uniqueName(name, siblingTaken(parentId, f.id))
      if (kept === f.name && rule === f.rule && parentId === f.parentId) return { value: folderFromRow(f), changed: false }
      const [row] = await db
        .update(documentFolders)
        .set({ name: kept, rule, parentId })
        .where(and(eq(documentFolders.id, f.id), eq(documentFolders.owner, owner)))
        .returning()
      return { value: folderFromRow(row!), changed: true }
    })
  }

  // One of this person's folders, when nothing is left in it: no folders and no files, the trashed ones included.
  // Their personal folder stays.
  async removeFolder(actorId: string, folderId: unknown): Promise<boolean> {
    const id = idOf(folderId) ?? folderGone()
    return this.write(actorId, async (_c, db, owner) => {
      const [f] = await db.select().from(documentFolders).where(and(eq(documentFolders.id, id), eq(documentFolders.owner, owner)))
      if (!f) return folderGone()
      if (f.parentId === null) return refuse(L('core.docs.yourPersonalFolderStays'))
      const [inner] = await db.select({ id: documentFolders.id }).from(documentFolders).where(and(eq(documentFolders.parentId, id), eq(documentFolders.owner, owner))).limit(1)
      const files = await db.select({ trashedAt: documents.trashedAt }).from(documents).where(and(eq(documents.folderId, id), eq(documents.owner, owner)))
      if (inner || files.some((d) => d.trashedAt === null)) return refuse(L('core.docs.onlyAnEmptyFolderCanBeDeleted'))
      if (files.length) return refuse(L('core.docs.thisFolderStillHasFilesIn'))
      await db.delete(documentFolders).where(and(eq(documentFolders.id, id), eq(documentFolders.owner, owner)))
      return true
    })
  }

  // A file kept in one of this person's folders, under its own name cleaned (or the next free one there). What it is
  // comes from its name and must agree with its bytes; its text is read here, before anything is locked.
  async add(actorId: string, input: unknown, now = Date.now()): Promise<Doc> {
    if (!input || typeof input !== 'object' || Array.isArray(input)) invalid()
    const p = input as Record<string, unknown>
    const folderId = idOf(p['folderId']) ?? folderGone()
    if (typeof p['name'] !== 'string') invalid()
    if (p['summary'] !== undefined && typeof p['summary'] !== 'string') invalid()
    const name = cleanFileName(p['name'] as string) || notAKind()
    const data = decodeUpload(p['data'])
    if (data.length > this.limits.bytes) refuse(L('core.docsCore.fileIsOverMaxdocbytesMb', { maxDocBytes: Math.floor(this.limits.bytes / 1024 / 1024) }))
    const { kind, mime } = fileKind(name, data)
    const body = await bodyOf(kind, name, data, this.extract)
    const summary = cleanText((p['summary'] as string | undefined) ?? '', this.limits.summary) || summaryOf(body ?? '')
    return this.write(actorId, async (_c, db, owner) => {
      await this.folder(db, owner, folderId)
      const [held] = await db
        .select({ n: count(), bytes: sum(documents.size) })
        .from(documents)
        .where(eq(documents.owner, owner))
      if ((held?.n ?? 0) >= this.limits.files) return refuse(L('core.postgresDocuments.tooManyFiles', { max: this.limits.files }))
      if (Number(held?.bytes ?? 0) + data.length > this.limits.totalBytes) return refuse(L('core.postgresDocuments.full', { mb: Math.floor(this.limits.totalBytes / 1024 / 1024) }))
      const id = randomUUID()
      const [row] = await db
        .insert(documents)
        .values({ id, owner, folderId, name: await uniqueName(name, this.nameTaken(db, folderId)), kind, mime, summary, size: data.length, hash: sha256(data), data, body, createdAt: now, updatedAt: now })
        .returning(META)
      await db.insert(documentEvents).values({ documentId: id, at: now, action: 'created' })
      return docFromRow(row!)
    })
  }

  // One of this person's files to another of their folders and/or under another name of the same kind. A name taken
  // there gets the next free one.
  move(actorId: string, docId: unknown, folderId: unknown, newName?: unknown, now = Date.now()): Promise<Changed<Doc>> {
    return this.relocate(actorId, docId, idOf(folderId) ?? folderGone(), newName, now)
  }

  // Under another name of the same kind, in its folder.
  rename(actorId: string, docId: unknown, name: unknown, now = Date.now()): Promise<Changed<Doc>> {
    return this.relocate(actorId, docId, undefined, typeof name === 'string' ? name : invalid(), now)
  }

  // `to`: its folder when left out.
  private relocate(actorId: string, docId: unknown, to: string | undefined, newName: unknown, now: number): Promise<Changed<Doc>> {
    const id = idOf(docId) ?? docGone()
    if (newName !== undefined && typeof newName !== 'string') invalid()
    const asked = newName === undefined ? undefined : cleanFileName(newName as string) || invalid()
    // Never another kind: what a file is was checked against its bytes when it came.
    if (asked !== undefined && docKind(asked) === null) notAKind()
    return this.write(actorId, async (_c, db, owner) => {
      const d = await this.doc(db, owner, id)
      if (d.trashedAt !== null) return refuse(L('core.docsCore.thisDocumentIsInTheTrash'))
      if (asked !== undefined && docKind(asked) !== d.kind) return notAKind()
      const into = to ?? d.folderId
      const folder = await this.folder(db, owner, into)
      const name = asked ?? d.name
      if (into === d.folderId && name === d.name) return { value: docFromRow(d), changed: false }
      const kept = await uniqueName(name, this.nameTaken(db, into, d.id))
      const [row] = await db
        .update(documents)
        .set({ folderId: into, name: kept, updatedAt: now })
        .where(and(eq(documents.id, d.id), eq(documents.owner, owner)))
        .returning(META)
      if (into !== d.folderId) await db.insert(documentEvents).values({ documentId: d.id, at: now, action: 'moved', detail: folder.name })
      if (kept !== d.name) await db.insert(documentEvents).values({ documentId: d.id, at: now, action: 'renamed', detail: kept })
      return { value: docFromRow(row!), changed: true }
    })
  }

  // To the trash, still in its folder; a name is free again there. One there already stays as it is.
  async trash(actorId: string, docId: unknown, now = Date.now()): Promise<Changed<Doc>> {
    const id = idOf(docId) ?? docGone()
    return this.write(actorId, async (_c, db, owner) => {
      const d = await this.doc(db, owner, id)
      if (d.trashedAt !== null) return { value: docFromRow(d), changed: false }
      const [row] = await db.update(documents).set({ trashedAt: now }).where(and(eq(documents.id, d.id), eq(documents.owner, owner))).returning(META)
      await db.insert(documentEvents).values({ documentId: d.id, at: now, action: 'trashed' })
      return { value: docFromRow(row!), changed: true }
    })
  }

  // Back from the trash into its folder, under the next free name there if its own was taken meanwhile.
  async restore(actorId: string, docId: unknown, now = Date.now()): Promise<Changed<Doc>> {
    const id = idOf(docId) ?? docGone()
    return this.write(actorId, async (_c, db, owner) => {
      const d = await this.doc(db, owner, id)
      if (d.trashedAt === null) return { value: docFromRow(d), changed: false }
      const name = await uniqueName(d.name, this.nameTaken(db, d.folderId, d.id))
      const [row] = await db.update(documents).set({ trashedAt: null, name }).where(and(eq(documents.id, d.id), eq(documents.owner, owner))).returning(META)
      await db.insert(documentEvents).values({ documentId: d.id, at: now, action: 'restored', detail: name === d.name ? '' : name })
      return { value: docFromRow(row!), changed: true }
    })
  }

  // Out of the trash for good, with its history. Only a file in the trash.
  async purge(actorId: string, docId: unknown): Promise<void> {
    const id = idOf(docId) ?? docGone()
    await this.write(actorId, async (_c, db, owner) => {
      const d = await this.doc(db, owner, id)
      if (d.trashedAt === null) return refuse(L('core.docs.sendTheFileToTheTrashBefore'))
      await db.delete(documents).where(and(eq(documents.id, d.id), eq(documents.owner, owner)))
    })
  }

  // What the file says, for the viewer: text, Markdown and CSV as written, the text read from the rest. A picture, or
  // a file whose text could not be read, has none to show (it still downloads).
  async text(actorId: string, docId: unknown, version?: unknown): Promise<{ text: string }> {
    const id = idOf(docId) ?? docGone()
    if (version !== undefined && version !== 1) docGone()
    return transaction(
      this.pool,
      async (c) => {
        const owner = (await this.actor(c, actorId)).id
        const db = drizzleOn(c)
        const [d] = await db.select({ kind: documents.kind, body: documents.body }).from(documents).where(and(eq(documents.id, id), eq(documents.owner, owner)))
        if (!d) return docGone()
        if (d.kind === 'text' || d.kind === 'markdown' || d.kind === 'csv') {
          const [raw] = await db.select({ data: documents.data }).from(documents).where(and(eq(documents.id, id), eq(documents.owner, owner)))
          return { text: raw!.data.toString('utf8') }
        }
        return d.body ? { text: d.body } : refuse(L('core.postgresDocuments.noText'))
      },
      READ
    )
  }

  // Its one version and what happened to it, oldest first.
  async history(actorId: string, docId: unknown): Promise<{ versions: DocVersion[]; events: DocEvent[] }> {
    const id = idOf(docId) ?? docGone()
    return transaction(
      this.pool,
      async (c) => {
        const owner = (await this.actor(c, actorId)).id
        const db = drizzleOn(c)
        const d = await this.doc(db, owner, id)
        const by = actorOfPerson(owner)
        const events = await db.select().from(documentEvents).where(eq(documentEvents.documentId, d.id)).orderBy(asc(documentEvents.id))
        return {
          versions: [{ id: 1, docId: d.id, n: 1, at: d.createdAt, by, note: '', size: d.size, hash: d.hash }],
          events: events.map((e) => ({ docId: d.id, at: e.at, by, action: e.action, detail: e.detail }))
        }
      },
      READ
    )
  }

  // This person's files out of the trash whose name or text has every word of `q`, the latest first; in one of their
  // folders and every folder under it when `folderId` is set. Each with a bit of the text around its first word.
  async search(actorId: string, q: unknown, folderId?: unknown): Promise<DocHit[]> {
    const words = searchWords(q)
    const scope = folderId === undefined ? undefined : (idOf(folderId) ?? folderGone())
    return transaction(
      this.pool,
      async (c) => {
        const owner = (await this.actor(c, actorId)).id
        const db = drizzleOn(c)
        let folders: string[] | undefined
        if (scope !== undefined) {
          const all = await db.select().from(documentFolders).where(eq(documentFolders.owner, owner))
          if (!all.some((f) => f.id === scope)) return folderGone()
          folders = [...subtree(all, scope)]
        }
        if (!words.length) return []
        const first = words[0]!
        const each: SQL[] = words.map((w) => or(ilike(documents.name, likeAnywhere(w)), ilike(documents.body, likeAnywhere(w)))!)
        const rows = await db
          .select({ ...META, snippet: sql<string | null>`substring(${documents.body} from greatest(1, strpos(lower(${documents.body}), ${first}) - 60) for 200)` })
          .from(documents)
          .where(and(eq(documents.owner, owner), isNull(documents.trashedAt), folders ? inArray(documents.folderId, folders) : undefined, ...each))
          .orderBy(desc(documents.updatedAt), asc(documents.id))
          .limit(this.limits.hits)
        return rows.map(({ snippet, ...row }) => ({ doc: docFromRow(row), snippet: snippet?.replace(/\s+/g, ' ').trim() || row.summary }))
      },
      READ
    )
  }

  // A file of this person's for the download (`version`: only its one), or nothing: not theirs, not there, or they
  // are no longer here. Asked of the database on every request.
  async file(actorId: string, docId: string, version?: number): Promise<DocFile | undefined> {
    const id = idOf(docId)
    if (!id || (version !== undefined && version !== 1)) return undefined
    return transaction(
      this.pool,
      async (c) => {
        const actor = await presentPerson(c, actorId)
        if (!actor) return undefined
        const [row] = await drizzleOn(c)
          .select({ name: documents.name, kind: documents.kind, mime: documents.mime, data: documents.data })
          .from(documents)
          .where(and(eq(documents.id, id), eq(documents.owner, actor.id)))
        return row
      },
      READ
    )
  }

  // ---------- inside ----------

  // Whoever acts, while they are here.
  private async actor(c: PoolClient, actorId: string): Promise<Person> {
    return (await presentPerson(c, actorId)) ?? refuse(L('core.postgresTasks.notAllowed'))
  }

  // One write of this person's, in its own transaction, after theirs that came before.
  private write<T>(actorId: string, fn: (c: PoolClient, db: Tx, owner: string) => Promise<T>): Promise<T> {
    return transaction(this.pool, async (c) => {
      await shareAdministration(c)
      const actor = await this.actor(c, actorId)
      await lockDocs(c, actor.id)
      return fn(c, drizzleOn(c), actor.id)
    })
  }

  private async folder(db: Tx, owner: string, id: string): Promise<FolderRow> {
    const [f] = await db.select().from(documentFolders).where(and(eq(documentFolders.id, id), eq(documentFolders.owner, owner)))
    return f ?? folderGone()
  }

  private async doc(db: Tx, owner: string, id: string): Promise<DocRow> {
    const [d] = await db.select(META).from(documents).where(and(eq(documents.id, id), eq(documents.owner, owner)))
    return d ?? docGone()
  }

  // Whether a name is in use in a folder, by a file out of the trash other than `except`.
  private nameTaken(db: Tx, folderId: string, except?: string): (candidate: string) => Promise<boolean> {
    return async (candidate) =>
      (
        await db
          .select({ id: documents.id })
          .from(documents)
          .where(and(eq(documents.folderId, folderId), isNull(documents.trashedAt), sql`lower(${documents.name}) = lower(${candidate})`, except ? ne(documents.id, except) : undefined))
          .limit(1)
      ).length > 0
  }
}

// A folder and every folder under it.
function subtree(folders: Pick<FolderRow, 'id' | 'parentId'>[], id: string): Set<string> {
  const out = new Set([id])
  for (let grew = true; grew; ) {
    grew = false
    for (const f of folders) if (f.parentId && out.has(f.parentId) && !out.has(f.id)) (out.add(f.id), (grew = true))
  }
  return out
}
