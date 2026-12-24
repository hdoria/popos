// Suggestions and dates belong to the uploader. They never become document metadata
// visible to another reader, including when the document moves to a team folder.
import { randomUUID } from 'node:crypto'
import { and, asc, eq, inArray, isNull } from 'drizzle-orm'
import type { PoolClient } from 'pg'
import { folderPathWithin, type Doc, type DocDate, type InboxDocDate } from '../../shared/docs'
import { dateAt, isoDay, type Conversation } from '../../shared/types'
import { L } from '../../shared/lang'
import { permissionsIn } from './administration'
import { ownerIdIn } from './agents'
import { isTeam, may, seen, type World } from './document-access'
import { catalogueDocument, type CatalogueProposal } from './document-catalogue'
import { docGone, invalid } from './documents-rules'
import { documentArrivals, documentDates, documents } from './documents-schema'
import type { Tx } from './drizzle'
import type { AiServices } from './ai-services'
import { measuredService } from './ai-services'
import { canManageRoutine, insertRoutine, requireRoutineRoom } from './routines'
import { routines } from './schema'
import { cleanRoutine } from './routine-rules'

export const personalRoot = (w: World): string =>
  w.folders.find(f => f.privateTo === w.actor.id && f.parentId === null)?.id ?? docGone()

const sameFile = (doc: Doc, w: World) => and(
  eq(documents.id, doc.id), eq(documents.owner, w.actor.id), eq(documents.folderId, doc.folderId),
  eq(documents.name, doc.name), eq(documents.version, doc.version), isNull(documents.trashedAt)
)

// What goes of the file, while its uploader may send it.
export async function catalogueMaterial(c: PoolClient, db: Tx, w: World, doc: Doc) {
  if (!(await permissionsIn(c, w.actor.id)).includes('talk_to_agents')) {
    return null
  }
  const [current] = await db.select({ text: documents.body }).from(documents).where(sameFile(doc, w))
  if (!current?.text) {
    return null
  }
  const visible = seen(w)
  const folders = w.folders.filter(f => isTeam(w, f.id) && may(w, f.id, 'edit')).slice(0, 40)
    .map(f => ({ id: f.id, path: folderPathWithin(w.folders, f.id, visible).join('/') }))
  return { name: doc.name, text: current.text, folders }
}
type Material = Awaited<ReturnType<typeof catalogueMaterial>>

// The upload has already committed when analysis begins. The caller
// releases the transaction before waiting, then checks the same file again.
export async function startCatalogue(c: PoolClient, db: Tx, w: World, doc: Doc, o: { services: AiServices; signal: AbortSignal; now: number; still: (sent: Material) => Promise<boolean> }) {
  const sent = await catalogueMaterial(c, db, w, doc)
  if (!sent) {
    return
  }
  // Without an answer the file stays where it is, like one that got no suggestion.
  const service = await measuredService(o.services, db, { personId: w.actor.id, purpose: 'document-catalogue' })
  if (typeof service === 'string') {
    return
  }
  const response = catalogueDocument(service, { consent: true, ...sent, now: o.now, still: async () => await o.still(sent) }, o.signal)
    .catch(() => undefined)
  return { response }
}

export async function keepProposal(c: PoolClient, db: Tx, w: World, doc: Doc, proposal: CatalogueProposal) {
  if (!(await permissionsIn(c, w.actor.id)).includes('talk_to_agents')) return false
  const [current] = await db.select({ id: documents.id }).from(documents).where(sameFile(doc, w))
  if (!current) return false
  const target = proposal.folderId
  const [updated] = await db.update(documentArrivals).set({
    note: proposal.summary || L('core.documentCatalogue.kept'),
    suggestedFolderId: target && isTeam(w, target) && may(w, target, 'edit') ? target : null,
    suggestedName: proposal.name ?? null
  }).where(and(eq(documentArrivals.documentId, doc.id), eq(documentArrivals.version, doc.version),
    eq(documentArrivals.personId, w.actor.id))).returning({ id: documentArrivals.documentId })
  if (!updated) return false
  if (proposal.dates.length) await db.insert(documentDates).values(proposal.dates.map(d => ({
    id: randomUUID(), documentId: doc.id, day: d.date, description: d.what
  })))
  return true
}

const mine = (personId: string) => and(eq(documentArrivals.personId, personId),
  eq(documentArrivals.version, documents.version), isNull(documents.trashedAt))
const source = eq(documentArrivals.documentId, documents.id)
const dated = eq(documentDates.documentId, documentArrivals.documentId)
const openDate = eq(documentDates.dismissed, false)

export async function withArrivals(db: Tx, w: World, docs: Doc[]): Promise<DocDate[]> {
  if (!docs.length) return []
  const byId = new Map(docs.map(d => [d.id, d]))
  const loaded = inArray(documentArrivals.documentId, [...byId.keys()])
  const arrivals = await db.select({ row: documentArrivals }).from(documentArrivals)
    .innerJoin(documents, source).where(and(mine(w.actor.id), loaded))
  if (!arrivals.length) return []
  for (const { row } of arrivals) {
    const d = byId.get(row.documentId)
    if (!d || !may(w, d.folderId, 'edit')) continue
    const target = row.suggestedFolderId
    const kept = !isTeam(w, d.folderId)
    d.filing = {
      state: kept ? 'kept' : 'filed', by: w.actor.id, at: row.arrivedAt,
      ...(kept ? { note: row.note } : {}),
      ...(kept && target && may(w, target, 'edit') ? { suggestedFolderId: target } : {}),
      ...(kept && row.suggestedName ? { suggestedName: row.suggestedName } : {})
    }
  }
  const rows = await db.select({ row: documentDates }).from(documentDates)
    .innerJoin(documentArrivals, dated).where(and(eq(documentArrivals.personId, w.actor.id), loaded, openDate))
    .orderBy(asc(documentDates.day), asc(documentDates.id))
  return rows.filter(({ row }) => byId.get(row.documentId)?.filing).map(({ row }) => ({
    id: row.id, date: row.day, docId: row.documentId, what: row.description,
    state: row.routineId ? 'reminded' : 'open', routineId: row.routineId
  }))
}

export async function upcomingDates(db: Tx, w: World, now: number): Promise<InboxDocDate[]> {
  const today = dateAt(isoDay(now), '12:00')
  const rows = await db.select({ row: documentDates,
    doc: { id: documents.id, name: documents.name, kind: documents.kind, folderId: documents.folderId }
  }).from(documentDates).innerJoin(documentArrivals, dated).innerJoin(documents, source)
    .where(and(mine(w.actor.id), openDate, isNull(documentDates.routineId)))
    .orderBy(asc(documentDates.day), asc(documentDates.id))
  const out: InboxDocDate[] = []
  if (!rows.length) return out
  const visible = seen(w)
  for (const { row, doc } of rows) {
    const daysLeft = Math.round((dateAt(row.day, '12:00') - today) / 86_400_000)
    if (daysLeft < 0 || daysLeft > 365 || !may(w, doc.folderId, 'edit')) continue
    const date: DocDate = { id: row.id, date: row.day, docId: doc.id, what: row.description, state: 'open', routineId: null }
    out.push({ date, doc, folderPath: folderPathWithin(w.folders, doc.folderId, visible), daysLeft })
    if (out.length === 20) break
  }
  return out
}

// Lock order is administration, DM, documents, the date, the agent's routines. The reviewed date and label
// are quoted as data. Never include the name, path, summary or original file.
export async function decideDate(c: PoolClient, db: Tx, w: World, id: string, dm: Conversation | undefined, now: number) {
  const [found] = await db.select({ row: documentDates, folder: documents.folderId }).from(documentDates)
    .innerJoin(documentArrivals, dated).innerJoin(documents, source)
    .where(and(mine(w.actor.id), openDate, eq(documentDates.id, id))).for('update', { of: documentDates })
  if (!found || !may(w, found.folder, 'edit')) return docGone()
  const { row } = found
  if (!dm) {
    if (row.routineId) return invalid()
    await db.update(documentDates).set({ dismissed: true }).where(eq(documentDates.id, id))
    return
  }
  const target = { agentId: dm.name, conversationId: dm.id, scope: 'me' as const, owner: w.actor.id }
  if (dm.kind !== 'dm' || dm.owner !== w.actor.id || !(await canManageRoutine(c, w.actor, await ownerIdIn(c), dm, target))) return docGone()
  if (row.routineId) {
    const [saved] = await db.select({ id: routines.id }).from(routines).where(and(
      eq(routines.id, row.routineId), eq(routines.owner, w.actor.id), eq(routines.conversationId, dm.id)))
    return saved ? { routineId: saved.id } : invalid()
  }
  await requireRoutineRoom(db, dm.name)
  const prompt = L('core.documentCatalogue.reminderPrompt', { date: row.day, label: JSON.stringify(row.description) })
  const r = cleanRoutine({ ...target, name: L('core.documentCatalogue.reminder'), prompt,
    schedule: { date: row.day, days: [], time: '09:00', once: true }, enabled: true }, now)
  const saved = await insertRoutine(db, w.actor.id, r, now)
  await db.update(documentDates).set({ routineId: saved.id }).where(eq(documentDates.id, id))
  return { routineId: saved.id }
}
