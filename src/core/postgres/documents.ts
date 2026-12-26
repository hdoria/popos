// Documentos on PostgreSQL (docs/postgres-documents.md): each person's personal folder and the folders they make in it,
// and the team's folders, with the contract of the SQLite core (docs, docFolderSave, docAdd… in src/shared/rpc.ts;
// DocsTree, Doc and DocFolder in src/shared/docs.ts) made asynchronous. Who sees and who changes a team folder is the
// rule of src/shared/doc-access.ts, applied by document-access.ts to what the database says in the same transaction.
//
// A personal folder and everything in it are its person's alone: no role, the owner's or an admin's included, reads,
// finds or changes another's, and no answer tells it exists. A team folder is seen by the owner and the admins, and by
// whoever its access names, or the nearest folder above's. An owner or an admin may also let agents read a team folder
// (every agent, or some): reading only, never a personal folder, never a sector; anything more is refused, not kept.
// A team folder may ask for approval: what an editor saves there waits for an owner or an admin
// (document-approvals.ts). Whoever acts is read again from the database by the id the server's sign-in
// found, in the same transaction: someone removed is refused from the commit of their removal on. An id the actor may
// not see gets the same answer as one that never existed.
//
// Every write takes its turn under DOCS_LOCK, after the shared administration lock: an access taken away, a move and an
// upload never interleave, and two uploads each count what the other committed. Reads run on one snapshot. The text of
// a PDF, Word or Excel file is read before the transaction opens (`extract`), so no lock waits on it. Once a write
// commits, `told` gets everyone who saw what changed before it or sees it after (someone who just lost a folder too),
// and only then: a refusal, a rollback or a call that changed nothing tells no one.
import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { and, asc, count, desc, eq, gt, inArray, isNull, ne, notInArray, or, sql, sum, type SQL } from 'drizzle-orm'
import type { Pool, PoolClient } from 'pg'
import { actorOfPerson, docKind, folderPath, folderPathWithin, OUTSIDE, type AgentLevel, type Doc, type DocEvent, type DocFolder, type DocHit, type DocKind, type DocLevel, type DocsTree, type DocVersion, type FolderAccess, type InboxDoc } from '../../shared/docs'
import { AGENT_LIMITS } from '../../shared/agents'
import { L } from '../../shared/lang'
import type { Params } from '../../shared/rpc'
import type { Person, WikiSource } from '../../shared/types'
import { effectiveAccess, seenByAll } from '../../shared/doc-access'
import { addWikiFile, lockWiki, publishedSource } from './wiki-sources'
import { NAME_LOCK } from './person-names'
import { invites } from './schema'
import { recordActivity } from './activity'
import { forgetWordsSavedAs } from './proposal-words'
import { shareAdministration } from './administration'
import { presentPerson } from './agents'
import { attachmentData } from './attachment-store'
import { readableAttachments } from './history'
import { attachmentGone, attachmentSource, linkedDocuments, lockSourceConversation, type AttachmentSource } from './document-attachments'
import { asksApproval, changeNote, decides, EVENT_NOTE_MAX, NO_STATUS, settleUnder, statusOnMove, statusOnSave, waitingWhere } from './document-approvals'
import { audienceOf, depthOf, folderOf, isAdmin, isTeam, loadWorld, may, reachesAgent, seen, showsGrantOf, shownTo, subtree, viewersOf, type World } from './document-access'
import { conversationAt } from './chat'
import type { AiServices, AiSource } from './ai-services'
import { aiServices } from './ai-services'
import { catalogueMaterial, decideDate, keepProposal, personalRoot, startCatalogue, upcomingDates, withArrivals } from './document-arrivals'
import { documentArrivals, documentAttachments, documentEvents, documentFolderAccess, documentFolderAgentAccess, documentFolders, documents } from './documents-schema'
import { documentContains, documentSnippet } from './document-search'
import { bodyOf, cleanFileName, cleanName, cleanText, decodeUpload, DOC_LIMITS, docGone, fileKind, folderGone, idOf, invalid, notAKind, notAllowed, notShared, onlyAdmin, refuse, searchWords, sha256, summaryOf, uniqueName, unsupportedHere } from './documents-rules'
import type { Extract } from './documents-rules'
import { drizzleOn, type Tx } from './drizzle'
import { archiveCurrent, archivedContent, checkFormat, checkRevision, archivedBytes, validVersion, versionHistory, versionUpload } from './document-versions'
import { transaction } from './transaction'

// Every document write takes its turn under this lock, held to the end of its transaction. Whoever must read what
// Documentos says with no write between (an agent's reply checking its grants again) takes it shared: it waits for the
// write under way, and the next one waits for it.
export const DOCS_LOCK = 731_804_318
export const lockDocs = async (c: PoolClient): Promise<void> => void (await c.query('SELECT pg_advisory_xact_lock($1, 0)', [DOCS_LOCK]))
export const shareDocsLock = async (c: PoolClient): Promise<void> => void (await c.query('SELECT pg_advisory_xact_lock_shared($1, 0)', [DOCS_LOCK]))
const READ = 'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY'

// The top folder of somebody's personal ones, made the first time anything needs it. The caller holds the shared
// administration lock and knows that they are here.
export const keepPersonalRoot = async (db: Tx, owner: string, now: number, rule: number = DOC_LIMITS.rule): Promise<void> => {
  await db
    .insert(documentFolders)
    .values({ id: randomUUID(), owner, parentId: null, name: cleanName(L('core.docs.onlyMine')) || 'Personal', rule: cleanText(L('core.docs.yourPersonalFilesOnlyYou'), rule), createdAt: now, createdBy: owner })
    .onConflictDoNothing({ target: documentFolders.owner, where: isNull(documentFolders.parentId) })
}

// A file's row without its bytes or its text: what every list and every write reads.
const META = {
  id: documents.id,
  owner: documents.owner,
  team: documents.team,
  folderId: documents.folderId,
  name: documents.name,
  kind: documents.kind,
  mime: documents.mime,
  summary: documents.summary,
  version: documents.version,
  size: documents.size,
  hash: documents.hash,
  createdAt: documents.createdAt,
  createdBy: documents.createdBy,
  updatedAt: documents.updatedAt,
  updatedBy: documents.updatedBy,
  trashedAt: documents.trashedAt,
  status: documents.status,
  officialVersion: documents.officialVersion,
  statusBy: documents.statusBy,
  statusAt: documents.statusAt,
  statusNote: documents.statusNote,
  textless: sql<boolean>`coalesce(${documents.body}, '') = ''`
}
type DocRow = { [K in Exclude<keyof typeof META, 'textless'>]: (typeof documents.$inferSelect)[K] } & { textless: boolean }

const actorOf = (id: string | null): string => (id ? actorOfPerson(id) : OUTSIDE)

// The same folder projection applies to the tree and to every save result, including a no-op.
function visibleFolder(f: DocFolder, sees: (id: string) => boolean): DocFolder {
  return f.parentId && !sees(f.parentId) ? { ...f, parentId: null } : f
}

// A file as the contract has it: the current version and where it stands in approval, with none of the rest of the
// team's workflow (routines, filing).
export function docFromRow(row: DocRow): Doc {
  return {
    id: row.id,
    folderId: row.folderId,
    name: row.name,
    kind: row.kind,
    summary: row.summary,
    size: row.size,
    hash: row.hash,
    version: row.version,
    origin: {},
    createdBy: actorOf(row.createdBy),
    createdAt: row.createdAt,
    updatedBy: actorOf(row.updatedBy),
    updatedAt: row.updatedAt,
    trashedAt: row.trashedAt,
    status: row.status,
    officialVersion: row.officialVersion,
    statusBy: row.status === null ? null : actorOf(row.statusBy),
    statusAt: row.statusAt,
    statusNote: row.statusNote,
    routineId: null,
    catalogedAt: null,
    filing: null,
    ...(row.textless ? { textless: true as const } : {})
  }
}

// A file as the download serves it.
export interface DocFile {
  name: string
  kind: DocKind
  mime: string
  data: Buffer
}

// What a write did: the file or folder as it is now, and whether anything changed (only then is anyone told).
export interface Changed<T> {
  value: T
  changed: boolean
}

export interface DocumentsOptions {
  service?: AiSource
  limits?: Partial<Limits>
  // The text of a PDF, Word or Excel file (src/core/wiki-extract.ts extractFile); a failure keeps the file without text.
  extract?: Extract
  // After a write commits: the people whose view of Documentos changed (the ids, never what changed).
  told?: (personIds: string[]) => void
  // The same: whose card of a proposal went with its document, and where.
  cardGone?: (personId: string, conversationId: string) => void
}

const noExtract = async (): Promise<string> => ''
type Limits = Record<keyof typeof DOC_LIMITS, number>

// One write's answer and the folders whose viewers, before and after, are told.
interface Out<T> {
  value: T
  touched: string[]
}
const same = <T>(value: T): Out<T> => ({ value, touched: [] })

// An identical upload makes no revision, but its text fills a current file whose read had failed. Only the text and an
// empty summary change; version, status and dates stay. Text already there is kept as it was first read.
async function textOnceRead(db: Tx, d: DocRow, content: { body: string | null; summary: string }): Promise<DocRow | undefined> {
  if (!content.body) return undefined
  const [row] = await db.update(documents)
    .set({ body: content.body, summary: sql`CASE WHEN ${documents.summary} = '' THEN ${content.summary} ELSE ${documents.summary} END` })
    .where(and(eq(documents.id, d.id), eq(documents.version, d.version), or(isNull(documents.body), eq(documents.body, ''))))
    .returning(META)
  return row
}

// What a write runs with: its connection, Drizzle on it, and the actor's world as it was when the write took its turn.
interface Ctx {
  c: PoolClient
  db: Tx
  w: World
  me: string
}

interface Upload {
  arrival?: boolean
  name: string
  data: Buffer
  summary?: string
  source?: AttachmentSource & { audience?: string }
}
// What an upload is and says, read before anything is locked.
type UploadRead = Pick<typeof documents.$inferSelect, 'body' | 'hash' | 'kind' | 'mime' | 'summary'>

function checkUpload(w: World, folderId: string, copy?: { audience?: string }): void {
  if (!w.rows.has(folderId) || !may(w, folderId, 'view')) folderGone()
  if (!may(w, folderId, 'edit')) notAllowed()
  if (copy && isTeam(w, folderId) && copy.audience !== audienceOf(w)(folderId)) refuse(L('core.postgresDocuments.audienceChanged'))
}

export class PostgresDocuments {
  private readonly cataloguing = new Set<string>()
  private readonly services: AiServices
  private readonly limits: Limits
  private readonly extract: Extract
  private readonly told: (personIds: string[]) => void
  private readonly cardGone: DocumentsOptions['cardGone'] | undefined

  constructor(
    private readonly pool: Pool,
    o: DocumentsOptions = {}
  ) {
    this.services = aiServices(o.service)
    this.limits = { ...DOC_LIMITS, ...o.limits }
    this.extract = o.extract ?? noExtract
    this.told = o.told ?? (() => undefined)
    this.cardGone = o.cardGone
  }

  // What this person sees: their personal folders and the team's they may see (one whose parent they don't see stands
  // at the top for them), every file in those, the trashed ones too, and whether they may change each folder. Their
  // personal folder is made the first time they look.
  async tree(actorId: string, now = Date.now()): Promise<DocsTree> {
    const read = (): Promise<DocsTree | undefined> =>
      this.read(actorId, async ({ db, w, me }) => {
        if (!w.folders.some((f) => f.privateTo === me && f.parentId === null)) return undefined
        const ids = seen(w)
        const folders = w.folders.filter((f) => ids.has(f.id)).map((f) => shownTo(w, visibleFolder(f, (id) => ids.has(id))))
        const invited = await pendingMember(db, now)
        const forAll: string[] = []
        const can: DocsTree['can'] = {}
        const audience = audienceOf(w)
        for (const f of folders) {
          can[f.id] = may(w, f.id, 'edit') ? 'edit' : 'view'
          if (!f.privateTo && sharedWithEveryone(w, f.id, invited)) forAll.push(f.id)
          if (!f.privateTo && can[f.id] === 'edit') f.audience = audience(f.id)
        }
        const docs = await db
          .select(META)
          .from(documents)
          .where(inArray(documents.folderId, [...ids]))
          .orderBy(desc(documents.updatedAt), asc(documents.id))
        const files = docs.map(docFromRow)
        const dates = await withArrivals(db, w, files)
        return { folders, docs: files, dates, can, forAll }
      })
    const tree = await read()
    if (tree) return tree
    await this.ensureRoot(actorId, now)
    return (await read()) ?? notAllowed()
  }

  private async ensureRoot(actorId: string, now: number): Promise<void> {
    await transaction(this.pool, async (c) => {
      await shareAdministration(c)
      const actor = await this.actor(c, actorId)
      await keepPersonalRoot(drizzleOn(c), actor.id, now, this.limits.rule)
    })
  }

  // A new folder (no id) or one changed: its name, what it is for, where it is and who sees it.
  //  - At the top: a team folder, made by an owner or an admin only. Inside a personal folder: personal, never shared.
  //    Inside a team folder: the team's, for whoever may change that one.
  //  - A folder stays personal or the team's: it moves only among its own kind, a team folder by an owner or an admin.
  //  - Only owners and admins can change sharing or switch approval, on a team folder only. An unchanged grant or
  //    approval may accompany a rename. Switched off (or moved out from under a folder that asks), what waited or was
  //    approved there is a normal file again.
  //  - Agents only read, and only a team folder: every agent (`allAgents`) or some (`agents`). Writing or a sector is
  //    refused, never kept as if it held. Left out of the request (`allAgents` or `agents` absent), what is stored
  //    stays; an agent the actor doesn't see keeps its grant whatever they send.
  async saveFolder(actorId: string, input: unknown, now = Date.now()): Promise<Changed<DocFolder>> {
    if (!input || typeof input !== 'object' || Array.isArray(input)) invalid()
    const p = input as Record<string, unknown>
    if (p['needsApproval'] !== undefined && typeof p['needsApproval'] !== 'boolean') invalid()
    if (typeof p['name'] !== 'string' || typeof p['rule'] !== 'string') invalid()
    if (p['parentId'] !== null && typeof p['parentId'] !== 'string') invalid()
    const id = p['id'] === undefined ? undefined : (idOf(p['id']) ?? folderGone())
    const parentId = p['parentId'] === null ? null : (idOf(p['parentId']) ?? folderGone())
    const name = cleanName(p['name'] as string)
    const rule = cleanText(p['rule'] as string, this.limits.rule)
    const asked = accessAsked(p['access'], this.limits.grants)
    return this.write(actorId, async ({ db, w, me }) => {
      // Only people still here are named; someone removed since the page read the folder is left out, as on SQLite. So
      // is someone suspended, for whoever isn't told of it: their grant stays as stored (withAgents) and nothing says why.
      const stored = id === undefined ? null : (w.folders.find((x) => x.id === id)?.access ?? null)
      const access = asked ? withAgents(w, { ...asked, people: Object.fromEntries(Object.entries(asked.people).filter(([person]) => w.people.has(person) && showsGrantOf(w, person))) }, stored) : asked
      const askedApproval = p['needsApproval'] as boolean | undefined
      const siblingTaken = (parent: string | null, except?: string) => async (candidate: string) =>
        (
          await db
            .select({ id: documentFolders.id })
            .from(documentFolders)
            .where(
              and(
                parent === null ? and(isNull(documentFolders.parentId), eq(documentFolders.team, true)) : eq(documentFolders.parentId, parent),
                sql`lower(${documentFolders.name}) = lower(${candidate})`,
                except ? ne(documentFolders.id, except) : undefined
              )
            )
            .limit(1)
        ).length > 0

      if (id === undefined) {
        if (!name) return refuse(L('core.docsCore.giveTheFolderAName'))
        if (parentId === null) {
          if (!isAdmin(w.actor)) return onlyAdmin()
        } else if (!w.rows.has(parentId) || !may(w, parentId, 'edit')) return folderGone()
        const team = parentId === null || isTeam(w, parentId)
        if (!team && (access || askedApproval)) return notShared()
        if (team && (access || askedApproval) && !isAdmin(w.actor)) return onlyAdmin()
        await this.roomForFolder(db, w, team)
        if (parentId !== null && depthOf(w, parentId) + 1 > this.limits.depth) return refuse(L('core.postgresDocuments.tooDeep', { max: this.limits.depth }))
        const fid = randomUUID()
        await db.insert(documentFolders).values({
          id: fid,
          owner: team ? null : me,
          team,
          parentId,
          name: await uniqueName(name, siblingTaken(parentId)),
          rule,
          createdAt: now,
          createdBy: me,
          ownAccess: !!access,
          everyone: access?.everyone ?? null,
          allAgents: access?.allAgents === 'read' ? 'read' : null,
          needsApproval: team && askedApproval === true
        })
        if (access) {
          await this.setGrants(db, fid, {}, access.people, me, now)
          await this.setAgentGrants(db, w, fid, {}, access.agents, me, now)
        }
        return { value: await this.folderNow(db, w, fid), touched: [fid] }
      }

      const f = w.rows.get(id)
      if (!f || !may(w, id, 'view')) return folderGone()
      if (!may(w, id, 'edit')) return notAllowed()
      const current = shownTo(w, visibleFolder(w.folders.find((x) => x.id === id)!, (id) => may(w, id, 'view')))
      if (!f.team && (access || askedApproval)) return notShared()
      const approvalChange = f.team && askedApproval !== undefined && askedApproval !== f.needsApproval ? askedApproval : undefined
      if (approvalChange !== undefined && !isAdmin(w.actor)) return onlyAdmin()
      if (!f.team && f.parentId === null) {
        // The personal folder: only what it is for changes; it keeps its name and its place.
        if (rule === f.rule) return same(current)
        await db.update(documentFolders).set({ rule }).where(eq(documentFolders.id, f.id))
        return { value: await this.folderNow(db, w, f.id), touched: [f.id] }
      }
      if (!name) return refuse(L('core.docsCore.giveTheFolderAName'))
      // A folder shown at the top because its parent is out of sight stays where it is.
      const hidden = current.parentId !== f.parentId
      const to = parentId === null && hidden ? f.parentId : parentId
      const moving = to !== f.parentId
      if (moving) {
        if (to === null) {
          if (!f.team) return unsupportedHere()
        } else {
          if (!w.rows.has(to) || !may(w, to, 'view')) return folderGone()
          if (isTeam(w, to) !== f.team) return notAllowed()
          if (!may(w, to, 'edit')) return notAllowed()
        }
        // Moving a team folder changes who sees everything in it, as its access would.
        if (f.team && !isAdmin(w.actor)) return onlyAdmin()
        const under = subtree(w.folders, f.id)
        if (to !== null && under.has(to)) return refuse(L('core.docsCore.folderCantGoInsideItself'))
        const height = Math.max(...[...under].map((u) => depthOf(w, u))) - depthOf(w, f.id)
        if ((to === null ? 0 : depthOf(w, to) + 1) + height > this.limits.depth) return refuse(L('core.postgresDocuments.tooDeep', { max: this.limits.depth }))
      }
      const accessChange = f.team && access !== undefined && !sameAccess(access, stored) ? access : undefined
      if (accessChange !== undefined && !isAdmin(w.actor)) return onlyAdmin()
      const kept = await uniqueName(name, siblingTaken(to, f.id))
      if (kept === f.name && rule === f.rule && !moving && accessChange === undefined && approvalChange === undefined) return same(current)
      await db
        .update(documentFolders)
        .set({
          name: kept,
          rule,
          parentId: to,
          ...(accessChange !== undefined ? { ownAccess: accessChange !== null, everyone: accessChange?.everyone ?? null, allAgents: accessChange?.allAgents === 'read' ? ('read' as const) : null } : {}),
          ...(approvalChange !== undefined ? { needsApproval: approvalChange } : {})
        })
        .where(eq(documentFolders.id, f.id))
      if (accessChange !== undefined) {
        await this.setGrants(db, f.id, current.access?.people ?? {}, accessChange?.people ?? {}, me, now)
        await this.setAgentGrants(db, w, f.id, stored?.agents ?? {}, accessChange?.agents ?? null, me, now)
      }
      const folders = w.folders.map((x) => (x.id === f.id ? { ...x, name: kept, parentId: to, access: accessChange !== undefined ? accessChange : x.access, needsApproval: approvalChange ?? x.needsApproval } : x))
      if (moving || approvalChange === false) await settleUnder(db, folders, f.id)
      // What holds in it, its own or from above: a move can change that with no access sent.
      if (f.team && !sameAccess(effectiveAccess(w.folders, f.id).access, effectiveAccess(folders, f.id).access)) {
        await recordActivity(db, me, now, { kind: 'document.folder_access', target: f.id, detail: { name: pathOf(folders, f.id) } })
      }
      // Who sees anything under it may have changed: everyone who saw or sees any of it is told.
      return { value: await this.folderNow(db, w, f.id), touched: [...subtree(w.folders, f.id)] }
    })
  }

  // A folder with nothing left in it: no folders and no files, the trashed ones included. A personal folder by its
  // person (their personal folder at the top stays); a team folder by an owner, an admin or whoever made it, while they
  // may change it.
  async removeFolder(actorId: string, folderId: unknown): Promise<boolean> {
    const id = idOf(folderId) ?? folderGone()
    return (await this.write(actorId, async ({ db, w, me }) => {
      const f = w.rows.get(id)
      if (!f || !may(w, id, 'view')) return folderGone()
      if (!may(w, id, 'edit')) return notAllowed()
      if (!f.team && f.parentId === null) return refuse(L('core.docs.yourPersonalFolderStays'))
      if (f.team && !isAdmin(w.actor) && f.createdBy !== me) return refuse(L('core.docs.onlyAnAdminOrWhoeverMade'))
      const [inner] = await db.select({ id: documentFolders.id }).from(documentFolders).where(eq(documentFolders.parentId, id)).limit(1)
      const files = await db.select({ trashedAt: documents.trashedAt }).from(documents).where(eq(documents.folderId, id))
      if (inner || files.some((d) => d.trashedAt === null)) return refuse(L('core.docs.onlyAnEmptyFolderCanBeDeleted'))
      if (files.length) return refuse(L('core.docs.thisFolderStillHasFilesIn'))
      await db.delete(documentFolders).where(eq(documentFolders.id, id))
      return { value: true, touched: [id] }
    })).value
  }

  // A file kept in a folder this person may change, under its own name cleaned (or the next free one there). What it
  // is comes from its name and must agree with its bytes; its text is read here, before anything is locked. In a team
  // folder it is the team's from the start; in a personal one, its person's. `stopped`, here and below: aborted when
  // the server stops. A file whose text is not read yet is let go of there, and one already read is saved.
  async add(actorId: string, input: unknown, now = Date.now(), stopped?: AbortSignal): Promise<Doc> {
    if (!input || typeof input !== 'object' || Array.isArray(input)) invalid()
    const p = input as Record<string, unknown>
    const folderId = idOf(p['folderId']) ?? folderGone()
    if (typeof p['name'] !== 'string') invalid()
    if (p['summary'] !== undefined && typeof p['summary'] !== 'string') invalid()
    const name = cleanFileName(p['name'] as string) || notAKind()
    const data = decodeUpload(p['data'])
    return this.addFile(actorId, folderId, { name, data, summary: p['summary'] as string | undefined }, now, stopped)
  }

  // Store privately first. A declined, unavailable or failed suggestion leaves
  // the file where it is. No suggestion can publish it to a shared folder.
  async arrive(actor: string, p: Params<'docInboxAdd'>, now = Date.now(), stopped?: AbortSignal): Promise<Doc> {
    const askedAt = Date.now()
    const name = cleanFileName(p.name) || notAKind()
    const data = decodeUpload(p.data)
    const catalogued = p.consent === true && this.services.state() === 'available'
    if (catalogued) {
      if (this.cataloguing.has(actor) || this.cataloguing.size >= AGENT_LIMITS.aside) return refuse(L('core.documentCatalogue.busy'))
      this.cataloguing.add(actor)
    }
    const abort = new AbortController()
    try {
      await this.ensureRoot(actor, now)
      const folderId = await this.read(actor, async ({ w }) => personalRoot(w))
      const doc = await this.addFile(actor, folderId, { name, data, arrival: true }, now, stopped)
      if (!catalogued) return doc
      const still = async (sent: unknown): Promise<boolean> => {
        try {
          const again = await this.write(actor, async ({ c, db, w }) => same(await catalogueMaterial(c, db, w, doc)), undefined, askedAt)
          return isDeepStrictEqual(sent, again.value)
        } catch {
          return false
        }
      }
      const started = await this.write(actor, async ({ c, db, w }) =>
        same(await startCatalogue(c, db, w, doc, { services: this.services, signal: abort.signal, now, still })), undefined, askedAt)
      const proposal = await started.value?.response
      if (!proposal) return doc
      const kept = await this.write(actor, async ({ c, db, w }) =>
        same(await keepProposal(c, db, w, doc, proposal)), undefined, askedAt)
      if (kept.value) this.told([actor])
      return doc
    } finally {
      abort.abort()
      if (catalogued) this.cataloguing.delete(actor)
    }
  }

  datesFor(actor: string, now = Date.now()) {
    return this.read(actor, async ({ db, w }) => upcomingDates(db, w, now))
  }

  async dismissDate(actor: string, id: string): Promise<void> {
    await this.write(actor, async ({ c, db, w }) => same(await decideDate(c, db, w, idOf(id) ?? docGone(), undefined, Date.now())))
    this.told([actor])
  }

  async remind(actor: string, p: Params<'docRemind'>, now = Date.now()): Promise<{ routineId: string }> {
    const conversationId = idOf(p.conversationId) ?? invalid()
    if (p.consent !== true) return invalid()
    if (this.services.state() === 'unavailable') return refuse(L('core.postgresTasks.offline'))
    const result = await transaction(this.pool, async c => {
      await shareAdministration(c)
      const person = await this.actor(c, actor)
      const dm = await conversationAt(c, conversationId, 'FOR SHARE') ?? docGone()
      await lockDocs(c)
      return await decideDate(c, drizzleOn(c), await loadWorld(c, person), idOf(p.id) ?? docGone(), dm, now) ?? invalid()
    })
    this.told([actor])
    return result
  }

  async docByArtifact(actorId: string): Promise<Record<string, { docId: string; folderId: string }>> {
    return this.read(actorId, async ({ db, c, me, w }) => {
      const links = await readableAttachments(c, me, await linkedDocuments(db, w))
      return Object.fromEntries(links.map(({ attachmentId, docId, folderId }) => [attachmentId, { docId, folderId }]))
    })
  }

  // A retry can return a visible document without fetching or extracting any bytes.
  async saveFromArtifact(actorId: string, p: Params<'docSaveArtifact'>, now = Date.now(), stopped?: AbortSignal): Promise<Doc> {
    if (p?.consent !== true) return refuse(L('core.miniApps.needsConfirmation'))
    const artifactId = idOf(p.artifactId) ?? attachmentGone()
    if (artifactId.includes('\0')) return attachmentGone()
    const folderId = idOf(p.folderId) ?? folderGone()
    const { audience } = p
    const result = await this.read(actorId, async ({ c, db, w, me }) => {
      checkUpload(w, folderId, { audience })
      const source = await attachmentSource(c, db, me, artifactId)
      const kept = await this.keptDocument(db, w, artifactId, folderId)
      if (kept) return { kept }
      const name = cleanFileName(source.name) || notAKind()
      const data = (await attachmentData(c, artifactId)) ?? attachmentGone()
      return { upload: { name, data, source: { ...source, audience } } }
    })
    return result.kept ?? this.addFile(actorId, folderId, result.upload, now, stopped)
  }

  private async keptDocument(db: Tx, w: World, attachmentId: string, folderId: string): Promise<Doc | undefined> {
    const [link] = await linkedDocuments(db, w, attachmentId, folderId)
    return link && docFromRow(await this.doc(db, w, link.docId, 'view'))
  }

  private async addFile(actorId: string, folderId: string, upload: Upload, now: number, stopped?: AbortSignal): Promise<Doc> {
    const askedAt = Date.now()
    const content = await this.readUpload(upload, stopped)
    return (await this.write(actorId, async (x) => await this.keepFile(x, folderId, upload, content, now), upload.source, askedAt)).value
  }

  protected async readUpload(upload: Upload, stopped?: AbortSignal): Promise<UploadRead> {
    const { name, data } = upload
    if (data.length > this.limits.bytes) refuse(L('core.docsCore.fileIsOverMaxdocbytesMb', { maxDocBytes: Math.floor(this.limits.bytes / 1024 / 1024) }))
    const { kind, mime } = fileKind(name, data)
    const body = await bodyOf(kind, name, data, this.extract, stopped)
    const hash = sha256(data)
    const summary = cleanText(upload.summary ?? '', this.limits.summary) || summaryOf(body ?? '')
    return { body, hash, kind, mime, summary }
  }

  // Under the lock of every document write, with the world as it is then.
  protected async keepFile({ c, db, w, me }: Ctx, folderId: string, { arrival, data, name, source }: Upload, content: UploadRead, now: number): Promise<Out<Doc>> {
    checkUpload(w, folderId, source)
    if (source) {
      await attachmentSource(c, db, me, source.id, { ...source, hash: content.hash })
      const kept = await this.keptDocument(db, w, source.id, folderId)
      if (kept) return same(kept)
    }
    const team = isTeam(w, folderId)
    await this.roomForFiles(db, team ? null : me, 1, data.length)
    const id = randomUUID()
    const status = statusOnSave(w, folderId, me, 1, now)
    const [row] = await db
      .insert(documents)
      .values({ id, owner: team ? null : me, team, folderId, name: await this.freeName(db, folderId, name), ...content, size: data.length, data, createdAt: now, updatedAt: now, createdBy: me, updatedBy: me, ...status })
      .returning(META)
    if (arrival) {
      if (team || folderId !== personalRoot(w)) return invalid()
      await db.insert(documentArrivals).values({
        documentId: id, personId: me, version: 1, arrivedAt: now, note: L('core.documentCatalogue.kept')
      })
    }
    if (source) await db.insert(documentAttachments).values({ documentId: id, attachmentId: source.id })
    await db.insert(documentEvents).values({ documentId: id, at: now, action: 'created', byPerson: me, privateTo: team ? null : me })
    return { value: docFromRow(row!), touched: [folderId] }
  }

  // The name a new file gets in a folder: its own, or the next free one.
  protected async freeName(db: Tx, folderId: string, name: string): Promise<string> {
    return await uniqueName(name, this.nameTaken(db, folderId))
  }

  async addVersion(actorId: string, input: Params<'docAddVersion'>, now = Date.now(), stopped?: AbortSignal): Promise<Doc> {
    const id = idOf(input.id) ?? docGone()
    const askedAt = Date.now()
    const upload = await versionUpload(input, this.extract, stopped)
    return this.revise(actorId, id, now, input, { upload }, askedAt)
  }

  async restoreVersion(actorId: string, input: Params<'docRestoreVersion'>, now = Date.now()): Promise<Doc> {
    if (!validVersion(input.n)) return docGone()
    return this.revise(actorId, idOf(input.id) ?? docGone(), now, input, { n: input.n })
  }

  // Restoring creates another revision, so a mistaken restore never destroys a newer upload.
  private async revise(actorId: string, id: string, now: number,
    expected: { expectedVersion?: number; folderId?: string; audience?: string },
    source: { upload: Awaited<ReturnType<typeof versionUpload>> } | { n: number }, askedAt?: number): Promise<Doc> {
    const result = await this.write(actorId, async ({ db, w, me }) => {
      const d = await this.doc(db, w, id, 'edit')
      checkRevision(d, expected.expectedVersion, expected.folderId)
      if (expected.audience !== undefined && expected.audience !== audienceOf(w)(d.folderId)) return refuse(L('core.postgresDocuments.changed'))
      if ('upload' in source) {
        checkFormat(d, source.upload)
        // Only an upload can be a duplicate. An explicit restore records the decision. The same bytes read again may
        // give the text a failed first read left out; nothing else about the file moves.
        if (source.upload.content.hash === d.hash) {
          const read = await textOnceRead(db, d, source.upload.content)
          return read ? { value: docFromRow(read), touched: [d.folderId] } : same(docFromRow(d))
        }
      } else if (source.n === d.version) return refuse(L('core.docs.thatIsAlreadyTheCurrentVersion'))
      if (d.version >= 1000) return refuse(L('core.postgresDocuments.tooManyVersions'))
      const content = 'upload' in source ? source.upload.content : await archivedContent(db, id, source.n, me)
      if (!content) return docGone()
      if (content.size > this.limits.bytes) return refuse(L('core.docsCore.fileIsOverMaxdocbytesMb', { maxDocBytes: Math.floor(this.limits.bytes / 1024 / 1024) }))
      await this.roomForFiles(db, d.owner, 0, content.size)
      await archiveCurrent(db, id)
      const revision = d.version + 1
      const status = statusOnSave(w, d.folderId, me, revision, now, d)
      const [row] = await db.update(documents).set({ ...content, version: revision, updatedBy: me, updatedAt: now, ...status })
        .where(and(eq(documents.id, id), eq(documents.version, d.version))).returning(META)
      if (!row) return refuse(L('core.postgresDocuments.changed'))
      await db.delete(documentArrivals).where(eq(documentArrivals.documentId, id))
      await db.insert(documentEvents).values({
        documentId: id, revision, at: now, byPerson: me, privateTo: d.owner,
        action: 'upload' in source ? 'version' : 'reverted', detail: 'upload' in source ? '' : String(source.n)
      })
      return { value: docFromRow(row), touched: [d.folderId] }
    }, undefined, askedAt)
    return result.value
  }

  // Approves what waits (that version becomes the approved one) or sends it back with what to change (a draft again).
  // Only an owner or an admin, in a team folder that asks; `version` is the one they were looking at, and a newer one
  // that arrived since is not approved unseen. Everyone who sees the folder is told.
  async decide(actorId: string, input: { id: unknown; ok: unknown; note?: unknown; version: unknown }, now = Date.now()): Promise<Doc> {
    const id = idOf(input.id) ?? docGone()
    if (typeof input.ok !== 'boolean') invalid()
    if (!validVersion(input.version)) invalid()
    const note = input.ok ? '' : changeNote(input.note)
    return (await this.write(actorId, async ({ db, w, me }) => {
      const d = await this.doc(db, w, id, 'view')
      if (d.trashedAt !== null) return refuse(L('core.docsCore.thisDocumentIsInTheTrash'))
      if (!asksApproval(w, d.folderId) || !decides(w, d.folderId)) return refuse(L('core.docsStatus.onlyWhoeverLooksAfterThis'))
      if (d.status !== 'review') return refuse(L('core.docsStatus.thisDocumentIsntWaitingFor'))
      if (input.version !== d.version) return refuse(L('core.docsStatus.newVersionOfThisFileArrived'))
      if (!input.ok && !note) return refuse(L('core.docsStatus.sayWhatNeedsToChange'))
      const status = input.ok
        ? { status: 'official' as const, officialVersion: d.version, statusBy: me, statusAt: now, statusNote: '' }
        : { status: 'draft' as const, officialVersion: d.officialVersion, statusBy: me, statusAt: now, statusNote: note }
      const [row] = await db
        .update(documents)
        .set(status)
        .where(and(eq(documents.id, d.id), eq(documents.version, d.version), eq(documents.status, 'review')))
        .returning(META)
      if (!row) return refuse(L('core.docsStatus.newVersionOfThisFileArrived'))
      await db.insert(documentEvents).values({ documentId: d.id, at: now, byPerson: me, action: input.ok ? 'approved' : 'changes-asked', detail: input.ok ? String(d.version) : note.slice(0, EVENT_NOTE_MAX) })
      return { value: docFromRow(row), touched: [d.folderId] }
    })).value
  }

  // A draft, or one waiting, that counts as it is: official where approval is asked (by an owner or an admin), simply a
  // normal file elsewhere (by whoever may change it).
  async makeOfficial(actorId: string, input: { id: unknown; version: unknown }, now = Date.now()): Promise<Doc> {
    const id = idOf(input.id) ?? docGone()
    if (!validVersion(input.version)) invalid()
    return (await this.write(actorId, async ({ db, w, me }) => {
      const d = await this.doc(db, w, id, 'view')
      if (d.trashedAt !== null) return refuse(L('core.docsCore.thisDocumentIsInTheTrash'))
      if (d.status !== 'draft' && d.status !== 'review') return refuse(L('core.docsStatus.thisDocumentAlreadyCounts'))
      const asked = asksApproval(w, d.folderId)
      if (asked ? !decides(w, d.folderId) : !may(w, d.folderId, 'edit')) return refuse(L('core.docsStatus.youCantMakeThisOfficial'))
      if (input.version !== d.version) return refuse(L('core.docsStatus.newVersionOfThisFileArrived'))
      const status = asked ? { status: 'official' as const, officialVersion: d.version, statusBy: me, statusAt: now, statusNote: '' } : NO_STATUS
      const [row] = await db.update(documents).set(status)
        .where(and(eq(documents.id, d.id), eq(documents.version, d.version), eq(documents.status, d.status)))
        .returning(META)
      if (!row) return refuse(L('core.docsStatus.newVersionOfThisFileArrived'))
      await db.insert(documentEvents).values({ documentId: d.id, at: now, byPerson: me, privateTo: d.team ? null : me, action: 'made-official' })
      return { value: docFromRow(row), touched: [d.folderId] }
    })).value
  }

  // What waits for this person's yes, newest first: the files out of the trash waiting in the folders they decide,
  // each with the path of the folders they see down to it.
  async waitingFor(actorId: string, max = 30): Promise<InboxDoc[]> {
    return this.read(actorId, async ({ db, w }) => {
      const ids = seen(w)
      const where = waitingWhere(w, ids)
      if (!where.length) return []
      const rows = await db
        .select(META)
        .from(documents)
        .where(and(inArray(documents.folderId, where), eq(documents.status, 'review'), isNull(documents.trashedAt)))
        .orderBy(desc(documents.updatedAt), asc(documents.id))
        .limit(max)
      return rows.map((row) => ({ doc: docFromRow(row), folderPath: folderPathWithin(w.folders, row.folderId, ids) }))
    })
  }

  // A file to another folder and/or under another name of the same kind; a name taken there gets the next free one.
  // Needs a change of both folders. This is the only way a file changes hands: its person moving their personal file into
  // a team folder gives it to the team (what happened before stays theirs to read); a team file goes to someone's
  // personal folder only when no one else still here sees it.
  move(actorId: string, docId: unknown, folderId: unknown, newName?: unknown, now = Date.now(), expected?: Pick<Params<'docMove'>, 'version' | 'audience'>): Promise<Changed<Doc>> {
    return this.relocate(actorId, docId, idOf(folderId) ?? folderGone(), newName, now, expected)
  }

  unfile(actor: string, p: Params<'docUnfile'>, now = Date.now()): Promise<Changed<Doc>> {
    return this.relocate(actor, p.id, undefined, undefined, now, { ...p, unfile: true })
  }

  // Under another name of the same kind, in its folder.
  rename(actorId: string, docId: unknown, name: unknown, now = Date.now()): Promise<Changed<Doc>> {
    return this.relocate(actorId, docId, undefined, typeof name === 'string' ? name : invalid(), now)
  }

  // `to`: its folder when left out.
  private relocate(actorId: string, docId: unknown, to: string | undefined, newName: unknown, now: number, expected?: { version?: number; audience?: string; unfile?: boolean }): Promise<Changed<Doc>> {
    const id = idOf(docId) ?? docGone()
    if (newName !== undefined && typeof newName !== 'string') invalid()
    const asked = newName === undefined ? undefined : cleanFileName(newName as string) || invalid()
    // Never another kind: what a file is was checked against its bytes when it came.
    if (asked !== undefined && docKind(asked) === null) notAKind()
    return this.write(actorId, async ({ db, w, me }) => {
      const d = await this.doc(db, w, id, 'edit')
      if (d.trashedAt !== null) return refuse(L('core.docsCore.thisDocumentIsInTheTrash'))
      if (asked !== undefined && docKind(asked) !== d.kind) return notAKind()
      if (expected && expected.version === undefined) return invalid()
      if (expected && d.version !== expected.version) return refuse(L('core.postgresDocuments.changed'))
      if (expected?.unfile) {
        const [filed] = await db.select().from(documentArrivals).where(and(eq(documentArrivals.personId, me),
          eq(documentArrivals.documentId, id), eq(documentArrivals.version, d.version)))
        if (!filed) return docGone()
      }
      const into = expected?.unfile ? personalRoot(w) : to ?? d.folderId
      if (!w.rows.has(into) || !may(w, into, 'view')) return folderGone()
      if (!may(w, into, 'edit')) return notAllowed()
      const name = asked ?? d.name
      if (into === d.folderId && name === d.name) return same(docFromRow(d))
      const team = isTeam(w, into)
      if (team && expected && !expected.audience) return invalid()
      if (team && expected && expected.audience !== audienceOf(w)(into)) return refuse(L('core.postgresDocuments.audienceChanged'))
      if (team !== d.team) {
        if (!team) {
          // Into someone's personal folder: only when no one else still here sees it where it is.
          for (const p of viewersOf(w, [d.folderId])) if (p !== me) return refuse(L('core.docs.otherPeopleSeeThisDocument'))
        }
        await this.roomForFiles(db, team ? null : me, 1, d.size)
      }
      const kept = await uniqueName(name, this.nameTaken(db, into, d.id))
      const [row] = await db
        .update(documents)
        .set({ folderId: into, name: kept, updatedAt: now, updatedBy: me, owner: team ? null : me, team, ...statusOnMove(w, d, into, me, now) })
        .where(eq(documents.id, d.id))
        .returning(META)
      const privateTo = team ? null : me
      if (into !== d.folderId) await db.insert(documentEvents).values({ documentId: d.id, at: now, action: 'moved', byPerson: me, privateTo, folderId: into, revision: team && !d.team ? d.version : null })
      // From here on only its person reads its history: the team's log keeps that it went, and from where.
      if (d.team && !team) await recordActivity(db, me, now, { kind: 'document.to_personal', target: d.id, detail: { folder: pathOf(w.folders, d.folderId) } })
      if (kept !== d.name) await db.insert(documentEvents).values({ documentId: d.id, at: now, action: 'renamed', detail: kept, byPerson: me, privateTo })
      return { value: docFromRow(row!), touched: [d.folderId, into] }
    }, expected ? 'move' : undefined)
  }

  // Publishing a file copies its bytes to a team source. Check the editor and current audience
  // before looking up a previous publication, even when a page is just retrying the same request.
  async toWiki(actorId: string, input: Params<'docToWiki'>, now = Date.now()): Promise<Changed<WikiSource>> {
    if (!validVersion(input?.version)) return invalid()
    const id = idOf(input.id) ?? docGone()
    return this.write(actorId, async ({ db, w, me }) => {
      const d = await this.doc(db, w, id, 'edit')
      if (d.trashedAt !== null) return refuse(L('core.docsCore.thisDocumentIsInTheTrash'))
      if (!d.team || !sharedWithEveryone(w, d.folderId, await pendingMember(db, now))) return refuse(L('core.docs.onlyADocumentTheWholeTeam'))
      if (input.version !== d.version) return refuse(L('core.docsStatus.newVersionOfThisFileArrived'))
      if (d.status === 'review' || d.status === 'draft') return refuse(L('core.docs.thisDocumentIsStillWaiting'))
      const revision = { documentId: d.id, documentVersion: d.version }
      const existing = await publishedSource(db, revision)
      if (existing) return same(existing)
      const [file] = await db.select({ data: documents.data, body: documents.body }).from(documents).where(eq(documents.id, d.id))
      if (!file) return docGone()
      const source = await addWikiFile(db, w.actor, { name: d.name, data: file.data, text: file.body ?? '' }, now, revision)
      await db.insert(documentEvents).values({ documentId: id, at: now, action: 'sent-to-wiki', byPerson: me })
      return { value: source, touched: [d.folderId] }
    }, 'publish')
  }

  // To the trash, still in its folder; a name is free again there. One there already stays as it is.
  async trash(actorId: string, docId: unknown, now = Date.now()): Promise<Changed<Doc>> {
    const id = idOf(docId) ?? docGone()
    return this.write(actorId, async ({ db, w, me }) => {
      const d = await this.doc(db, w, id, 'edit')
      if (d.trashedAt !== null) return same(docFromRow(d))
      const [row] = await db.update(documents).set({ trashedAt: now }).where(eq(documents.id, d.id)).returning(META)
      await db.insert(documentEvents).values({ documentId: d.id, at: now, action: 'trashed', byPerson: me, privateTo: d.team ? null : me })
      return { value: docFromRow(row!), touched: [d.folderId] }
    })
  }

  // Back from the trash into its folder, under the next free name there if its own was taken meanwhile.
  async restore(actorId: string, docId: unknown, now = Date.now()): Promise<Changed<Doc>> {
    const id = idOf(docId) ?? docGone()
    return this.write(actorId, async ({ db, w, me }) => {
      const d = await this.doc(db, w, id, 'edit')
      if (d.trashedAt === null) return same(docFromRow(d))
      const name = await uniqueName(d.name, this.nameTaken(db, d.folderId, d.id))
      const [row] = await db.update(documents).set({ trashedAt: null, name }).where(eq(documents.id, d.id)).returning(META)
      await db.insert(documentEvents).values({ documentId: d.id, at: now, action: 'restored', detail: name === d.name ? '' : name, byPerson: me, privateTo: d.team ? null : me })
      return { value: docFromRow(row!), touched: [d.folderId] }
    })
  }

  // Out of the trash for good, with its history and the words of the proposal an agent made it by. Only a file in the
  // trash; the team's only by an owner or an admin, and the team's log keeps who deleted what, and from where.
  async purge(actorId: string, docId: unknown, now = Date.now()): Promise<void> {
    const id = idOf(docId) ?? docGone()
    const { value: cards } = await this.write(actorId, async ({ c, db, w, me }) => {
      const d = await this.doc(db, w, id, 'edit')
      if (d.trashedAt === null) return refuse(L('core.docs.sendTheFileToTheTrashBefore'))
      if (d.team && !isAdmin(w.actor)) return onlyAdmin()
      const forgotten = await forgetWordsSavedAs(c, [d.id])
      await db.delete(documents).where(eq(documents.id, d.id))
      if (d.team) await recordActivity(db, me, now, { kind: 'document.deleted', target: d.id, detail: { name: d.name, folder: pathOf(w.folders, d.folderId) } })
      return { value: forgotten, touched: [d.folderId] }
    })
    for (const { conversationId, requestedBy } of cards) {
      this.cardGone?.(requestedBy, conversationId)
    }
  }

  // What the file says, for the viewer: text, Markdown and CSV as written, the text read from the rest. A picture, or
  // a file whose text could not be read, has none to show (it still downloads).
  async text(actorId: string, docId: unknown, version?: unknown): Promise<{ text: string }> {
    const id = idOf(docId) ?? docGone()
    if (version !== undefined && !validVersion(version)) return docGone()
    return this.read(actorId, async ({ db, w }) => {
      const d = await this.doc(db, w, id, 'view')
      const rawText = d.kind === 'text' || d.kind === 'markdown' || d.kind === 'csv'
      if (version !== undefined && version !== d.version) {
        const prior = await archivedContent(db, id, version, actorId)
        if (!prior) return docGone()
        if (rawText) return { text: prior.data.toString('utf8') }
        return prior.body ? { text: prior.body } : refuse(L('core.postgresDocuments.noText'))
      }
      if (rawText) {
        const [raw] = await db.select({ data: documents.data }).from(documents).where(eq(documents.id, d.id))
        return { text: raw!.data.toString('utf8') }
      }
      const [row] = await db.select({ body: documents.body }).from(documents).where(eq(documents.id, d.id))
      return row?.body ? { text: row.body } : refuse(L('core.postgresDocuments.noText'))
    })
  }

  // Its visible versions and what happened to it, oldest first. What happened while it was someone's personal file only
  // that person reads; a move names the folder only to whoever sees it now.
  async history(actorId: string, docId: unknown): Promise<{ versions: DocVersion[]; events: DocEvent[] }> {
    const id = idOf(docId) ?? docGone()
    return this.read(actorId, async ({ db, w, me }) => {
      const d = await this.doc(db, w, id, 'view')
      const ids = seen(w)
      const rows = await db
        .select()
        .from(documentEvents)
        .where(and(eq(documentEvents.documentId, d.id), or(isNull(documentEvents.privateTo), eq(documentEvents.privateTo, me))))
        .orderBy(asc(documentEvents.id))
      const events = rows.map((e) => ({
        docId: d.id,
        at: e.at,
        by: actorOf(e.byPerson),
        action: e.action,
        detail: e.action === 'moved' && e.folderId !== null ? (ids.has(e.folderId) ? (w.rows.get(e.folderId)?.name ?? '') : '') : e.detail
      }))
      const revisions = new Map<number, DocEvent>()
      rows.forEach((row, i) => {
        // The first visible event for a revision is its origin for this reader. Someone who cannot
        // see the private upload sees when it was shared, even after a rename or a later revision.
        const n = row.action === 'created' ? 1 : row.revision
        if (n !== null && !revisions.has(n)) revisions.set(n, events[i]!)
      })
      const versions = await versionHistory(db, docFromRow(d), revisions, me)
      const visible = new Set(versions.map((v) => v.n))
      for (const event of events) {
        if (event.action === 'reverted' && !visible.has(Number(event.detail))) event.detail = ''
      }
      return { versions, events }
    })
  }

  // The files out of the trash this person sees whose name or text has every word of `q`, the latest first; in one
  // folder they see and every folder under it they see too, when `folderId` is set. Each with a bit of the text around
  // its first word.
  async search(actorId: string, q: unknown, folderId?: unknown): Promise<DocHit[]> {
    const words = searchWords(q)
    const scope = folderId === undefined ? undefined : (idOf(folderId) ?? folderGone())
    return this.read(actorId, async ({ db, w }) => {
      const ids = seen(w)
      let folders = [...ids]
      if (scope !== undefined) {
        if (!ids.has(scope)) return folderGone()
        folders = [...subtree(w.folders, scope)].filter((f) => ids.has(f))
      }
      if (!words.length || !folders.length) return []
      const first = words[0]!
      const each: SQL[] = words.map((x) => or(documentContains(documents.name, x), documentContains(documents.body, x))!)
      const rows = await db
        .select({ ...META, snippet: documentSnippet(documents.body, first) })
        .from(documents)
        .where(and(inArray(documents.folderId, folders), isNull(documents.trashedAt), ...each))
        .orderBy(desc(documents.updatedAt), asc(documents.id))
        .limit(this.limits.hits)
      return rows.map(({ snippet, ...row }) => ({ doc: docFromRow(row), snippet: snippet?.replace(/\s+/g, ' ').trim() || row.summary }))
    })
  }

  // A file this person sees, for the download (latest or a visible revision), or nothing: not one they see, not there, or
  // they are no longer here. Asked of the database on every request.
  async file(actorId: string, docId: string, version?: number): Promise<DocFile | undefined> {
    const id = idOf(docId)
    if (!id || (version !== undefined && !validVersion(version))) return undefined
    return transaction(
      this.pool,
      async (c) => {
        const actor = await presentPerson(c, actorId)
        if (!actor) return undefined
        const w = await loadWorld(c, actor)
        const db = drizzleOn(c)
        const [row] = await db
          .select({ folderId: documents.folderId, version: documents.version, name: documents.name, kind: documents.kind, mime: documents.mime })
          .from(documents)
          .where(eq(documents.id, id))
        if (!row || !w.rows.has(row.folderId) || !may(w, row.folderId, 'view')) return undefined
        const file = version !== undefined && version !== row.version
          ? await archivedContent(db, id, version, actorId)
          : (await db.select({ data: documents.data }).from(documents).where(eq(documents.id, id)))[0]
        if (!file) return undefined
        return { name: row.name, kind: row.kind, mime: row.mime, data: file.data }
      },
      READ
    )
  }

  // ---------- inside ----------

  // Whoever acts, while they are here.
  private async actor(c: PoolClient, actorId: string, askedAt?: number): Promise<Person> {
    return (await presentPerson(c, actorId, askedAt)) ?? notAllowed()
  }

  // One read on one snapshot, with the actor's world.
  private read<T>(actorId: string, fn: (x: Ctx) => Promise<T>): Promise<T> {
    return transaction(
      this.pool,
      async (c) => {
        const actor = await this.actor(c, actorId)
        return fn({ c, db: drizzleOn(c), w: await loadWorld(c, actor), me: actor.id })
      },
      READ
    )
  }

  // One write in its own transaction, after the ones before it; then, once committed, everyone who saw a touched folder
  // before it or sees one after it is told. `askedAt`: see presentPerson.
  private async write<T>(actorId: string, fn: (x: Ctx) => Promise<Out<T>>, mode?: 'publish' | 'move' | AttachmentSource, askedAt?: number): Promise<Changed<T>> {
    const done = await transaction(this.pool, async (c) => {
      await shareAdministration(c)
      const actor = await this.actor(c, actorId, askedAt)
      const db = drizzleOn(c)
      // Same order as agent reads. A join can change the folder or wiki audience.
      if (typeof mode === 'object') await lockSourceConversation(db, mode.conversationId)
      if (mode) await c.query('SELECT pg_advisory_xact_lock_shared($1)', [NAME_LOCK])
      if (mode === 'publish') await lockWiki(db)
      await lockDocs(c)
      const before = await loadWorld(c, actor)
      const out = await fn({ c, db, w: before, me: actor.id })
      if (!out.touched.length) return { value: out.value, changed: false, tell: [] as string[] }
      const after = await loadWorld(c, actor)
      return { value: out.value, changed: true, tell: [...new Set([...viewersOf(before, out.touched), ...viewersOf(after, out.touched)])] }
    })
    if (done.tell.length) this.told(done.tell)
    return { value: done.value, changed: done.changed }
  }

  // A file the actor sees (`view`) or may change (`edit`) where it is; the same answer as for one that isn't there.
  private async doc(db: Tx, w: World, id: string, need: DocLevel): Promise<DocRow> {
    const [d] = await db.select(META).from(documents).where(eq(documents.id, id))
    if (!d || !w.rows.has(d.folderId) || !may(w, d.folderId, 'view')) return docGone()
    if (need === 'edit' && !may(w, d.folderId, 'edit')) return notAllowed()
    return d
  }

  // A folder as it is now, read again after a write.
  private async folderNow(db: Tx, w: World, id: string): Promise<DocFolder> {
    const [row] = await db.select().from(documentFolders).where(eq(documentFolders.id, id))
    const grants = row!.ownAccess ? await db.select().from(documentFolderAccess).where(eq(documentFolderAccess.folderId, id)) : []
    const agentGrants = row!.ownAccess ? await db.select().from(documentFolderAgentAccess).where(eq(documentFolderAgentAccess.folderId, id)) : []
    const folder = folderOf(row!, grants, (person) => w.people.has(person), agentGrants, (agent) => w.agents.has(agent))
    return shownTo(w, visibleFolder(folder, (id) => may(w, id, 'view')))
  }

  // Keep the author and time of each grant or level change.
  private async setGrants(db: Tx, folderId: string, was: Record<string, DocLevel>, next: Record<string, DocLevel>, me: string, now: number): Promise<void> {
    // Everyone not named any more goes, someone removed meanwhile included.
    const kept = Object.keys(next)
    await db.delete(documentFolderAccess).where(and(eq(documentFolderAccess.folderId, folderId), kept.length ? notInArray(documentFolderAccess.personId, kept) : undefined))
    for (const [personId, level] of Object.entries(next)) {
      if (was[personId] === level) continue
      await db
        .insert(documentFolderAccess)
        .values({ folderId, personId, level, grantedBy: me, grantedAt: now })
        .onConflictDoUpdate({ target: [documentFolderAccess.folderId, documentFolderAccess.personId], set: { level, grantedBy: me, grantedAt: now } })
    }
  }

  // The agents that read a folder: `next` for those the actor sees; null, none at all (the folder follows the one
  // above). A grant of an agent out of the actor's sight, or set aside, stays as it is.
  private async setAgentGrants(db: Tx, w: World, folderId: string, was: Record<string, 'read' | 'write'>, next: Record<string, 'read' | 'write'> | null, me: string, now: number): Promise<void> {
    if (next === null) {
      await db.delete(documentFolderAgentAccess).where(eq(documentFolderAgentAccess.folderId, folderId))
      return
    }
    const gone = [...w.agents].filter((a) => reachesAgent(w, a) && !next[a])
    if (gone.length) await db.delete(documentFolderAgentAccess).where(and(eq(documentFolderAgentAccess.folderId, folderId), inArray(documentFolderAgentAccess.agentId, gone)))
    for (const [agentId, level] of Object.entries(next)) {
      if (was[agentId] === level || level !== 'read' || !reachesAgent(w, agentId)) continue
      await db
        .insert(documentFolderAgentAccess)
        .values({ folderId, agentId, level, grantedBy: me, grantedAt: now })
        .onConflictDoUpdate({ target: [documentFolderAgentAccess.folderId, documentFolderAgentAccess.agentId], set: { level, grantedBy: me, grantedAt: now } })
    }
  }

  // Room for one more folder: a person's own, or the team's.
  private async roomForFolder(db: Tx, w: World, team: boolean): Promise<void> {
    if (team) {
      const [n] = await db.select({ n: count() }).from(documentFolders).where(eq(documentFolders.team, true))
      if ((n?.n ?? 0) >= this.limits.teamFolders) refuse(L('core.postgresDocuments.tooManyFolders', { max: this.limits.teamFolders }))
      return
    }
    const mine = [...w.rows.values()].filter((r) => r.owner === w.actor.id).length
    if (mine >= this.limits.folders) refuse(L('core.postgresDocuments.tooManyFolders', { max: this.limits.folders }))
  }

  // Room for `files` more files of `bytes` in all: a person's (`owner`) or the team's (null). The trash counts.
  private async roomForFiles(db: Tx, owner: string | null, files: number, bytes: number): Promise<void> {
    const [held] = await db
      .select({ n: count(), bytes: sum(documents.size) })
      .from(documents)
      .where(owner === null ? eq(documents.team, true) : eq(documents.owner, owner))
    const maxFiles = owner === null ? this.limits.teamFiles : this.limits.files
    const maxBytes = owner === null ? this.limits.teamBytes : this.limits.totalBytes
    if ((held?.n ?? 0) + files > maxFiles) refuse(L('core.postgresDocuments.tooManyFiles', { max: maxFiles }))
    const history = await archivedBytes(db, owner)
    if (Number(held?.bytes ?? 0) + history + bytes > maxBytes) refuse(L('core.postgresDocuments.full', { mb: Math.floor(maxBytes / 1024 / 1024) }))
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

// A new member cannot already have a named grant. A pending invitation therefore
// requires a folder that all members can see. Administrators always see team folders.
async function pendingMember(db: Tx, now: number): Promise<boolean> {
  const [row] = await db.select({ role: invites.role }).from(invites)
    .where(and(eq(invites.role, 'member'), isNull(invites.usedAt), isNull(invites.revokedAt), gt(invites.expiresAt, now))).limit(1)
  return !!row
}

// Resolve inheritance once per folder rather than scanning the full tree
// for every member of the team.
function sharedWithEveryone(w: World, id: string, invited: boolean): boolean {
  const resolved = { id, parentId: null, ...effectiveAccess(w.folders, id) }
  if (invited && !resolved.access.everyone) return false
  return seenByAll([...w.people.values()], [resolved], id)
}

// A folder's path in words, for the team's log.
const pathOf = (folders: DocFolder[], id: string): string => folderPath(folders, id).join(' › ')

// Whether two accesses say the same: who sees, who edits, for everyone, and which agents read.
function sameAccess(a: FolderAccess | null, b: FolderAccess | null): boolean {
  if (a === null || b === null) return a === b
  if ((a.everyone ?? null) !== (b.everyone ?? null) || (a.allAgents ?? null) !== (b.allAgents ?? null)) return false
  const same = <T>(x: Record<string, T>, y: Record<string, T>): boolean => Object.keys(x).length === Object.keys(y).length && Object.keys(x).every((k) => x[k] === y[k])
  return same(a.people, b.people) && same(a.agents, b.agents)
}

// What a page asked for agents, settled against what the folder says now (`stored`, its own access or null): left out,
// what is stored stays; sent, it holds only for the agents the actor sees, and every other grant stays as stored. Nobody
// widens or drops an agent's reading by leaving it out.
function withAgents(w: World, asked: Asked, stored: FolderAccess | null): FolderAccess {
  const { agentsAsked, allAgentsAsked, ...access } = asked
  const allAgents = allAgentsAsked === undefined ? stored?.allAgents : (allAgentsAsked ?? undefined)
  const kept = Object.entries(stored?.agents ?? {}).filter(([id]) => agentsAsked === undefined || !reachesAgent(w, id))
  const sent = Object.entries(agentsAsked ?? {}).filter(([id]) => reachesAgent(w, id))
  const unseen = Object.entries(stored?.people ?? {}).filter(([id]) => !showsGrantOf(w, id))
  return { ...access, people: { ...access.people, ...Object.fromEntries(unseen) }, ...(allAgents ? { allAgents } : {}), agents: Object.fromEntries([...kept, ...sent]) }
}

const LEVELS: readonly DocLevel[] = ['view', 'edit']
const AGENT_LEVELS: readonly AgentLevel[] = ['read', 'write']

// What a page asked, before it is settled against what is stored (withAgents): `agentsAsked` and `allAgentsAsked`
// undefined when the request left them out.
type Asked = FolderAccess & { agentsAsked?: Record<string, 'read'>; allAgentsAsked?: 'read' | null }

// The access a page asked for: undefined (keep it), null (follow the folder above) or what it says for people,
// everyone and the agents that read. An agent that writes, or a sector, is refused: keeping it would pretend it holds.
function accessAsked(v: unknown, maxPeople: number): Asked | null | undefined {
  if (v === undefined || v === null) return v
  if (typeof v !== 'object' || Array.isArray(v)) return invalid()
  const a = v as Record<string, unknown>
  const record = (x: unknown): Record<string, unknown> => (x === undefined ? {} : x && typeof x === 'object' && !Array.isArray(x) ? (x as Record<string, unknown>) : invalid())
  const allAgentsAsked = a['allAgents'] === undefined ? undefined : a['allAgents'] === null ? null : a['allAgents'] === 'read' ? ('read' as const) : AGENT_LEVELS.includes(a['allAgents'] as AgentLevel) ? unsupportedHere() : invalid()
  if (Object.keys(record(a['sectors'])).length) return unsupportedHere()
  const agentsAsked: Record<string, 'read'> | undefined = a['agents'] === undefined ? undefined : {}
  const askedAgents = Object.entries(record(a['agents']))
  if (askedAgents.length > maxPeople) return refuse(L('core.postgresTasks.tooMany'))
  for (const [id, level] of askedAgents) {
    if (!idOf(id) || !AGENT_LEVELS.includes(level as AgentLevel)) return invalid()
    if (level !== 'read') return unsupportedHere()
    agentsAsked![id] = 'read'
  }
  const everyone = a['everyone'] ?? undefined
  if (everyone !== undefined && !LEVELS.includes(everyone as DocLevel)) return invalid()
  const people: Record<string, DocLevel> = {}
  const asked = Object.entries(record(a['people']))
  if (asked.length > maxPeople) return refuse(L('core.postgresTasks.tooMany'))
  for (const [id, level] of asked) {
    if (!idOf(id) || !LEVELS.includes(level as DocLevel)) return invalid()
    people[id] = level as DocLevel
  }
  return { ...(everyone ? { everyone: everyone as DocLevel } : {}), people, sectors: {}, agents: {}, agentsAsked, allAgentsAsked }
}
