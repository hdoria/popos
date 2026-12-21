// Revisions belong to the file, not the person who uploaded them. The store authorizes
// the current folder before every call, in the same transaction as these reads and writes.
import { and, asc, eq, isNull, or, sum } from 'drizzle-orm'
import type { Doc, DocEvent, DocVersion } from '../../shared/docs'
import { L } from '../../shared/lang'
import type { Params } from '../../shared/rpc'
import { documentVersions } from './document-versions-schema'
import { documents } from './documents-schema'
import { bodyOf, cleanFileName, decodeUpload, docGone, fileKind, invalid, notAKind, refuse, sha256, summaryOf } from './documents-rules'
import type { Tx } from './drizzle'

export const validVersion = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v > 0 && v <= 2_147_483_647

// An archive keeps its original audience and quota even if the current file moves.
export async function archivedBytes(db: Tx, owner: string | null): Promise<number> {
  const v = documentVersions
  const [held] = await db.select({ bytes: sum(v.size) }).from(v)
    .where(owner === null ? isNull(v.privateTo) : eq(v.privateTo, owner))
  return Number(held?.bytes ?? 0)
}

export async function versionUpload(input: Params<'docAddVersion'>, extract: (name: string, data: Buffer) => Promise<string>) {
  if (!validVersion(input.expectedVersion) || typeof input.name !== 'string' || !input.folderId) return invalid()
  const name = cleanFileName(input.name) || notAKind()
  const data = decodeUpload(input.data)
  const { kind, mime } = fileKind(name, data)
  const body = await bodyOf(kind, name, data, extract)
  return { kind, mime, content: { data, size: data.length, hash: sha256(data), body, summary: summaryOf(body ?? '') } }
}

const readable = (id: string, person: string) => and(
  eq(documentVersions.documentId, id),
  or(isNull(documentVersions.privateTo), eq(documentVersions.privateTo, person))
)

export async function archivedContent(db: Tx, id: string, n: number, person: string) {
  const v = documentVersions
  const [row] = await db.select({ data: v.data, size: v.size, hash: v.hash, body: v.body, summary: v.summary })
    .from(v).where(and(readable(id, person), eq(v.n, n)))
  return row
}

export function checkFormat(doc: Pick<Doc, 'kind'> & { mime: string }, upload: { kind: string; mime: string }): void {
  if (doc.kind !== upload.kind || doc.mime !== upload.mime) refuse(L('core.postgresDocuments.sameFormat'))
}

export function checkRevision(doc: Pick<Doc, 'version' | 'trashedAt' | 'folderId'>, expected?: number, folder?: string): void {
  if (doc.trashedAt !== null) docGone()
  if ((expected !== undefined && expected !== doc.version) || (folder !== undefined && folder !== doc.folderId)) {
    refuse(L('core.postgresDocuments.changed'))
  }
  if (doc.version >= 1000) refuse(L('core.postgresDocuments.tooManyVersions'))
}

// Copy the prior bytes inside PostgreSQL. The store writes the new current row and its
// audit event under the same lock. A rollback also discards this copy.
export async function archiveCurrent(db: Tx, id: string): Promise<void> {
  await db.insert(documentVersions).select(db.select({
    documentId: documents.id, privateTo: documents.owner, n: documents.version, size: documents.size, hash: documents.hash,
    data: documents.data, body: documents.body, summary: documents.summary
  }).from(documents).where(eq(documents.id, id)))
}

export async function versionHistory(db: Tx, doc: Doc, revisions: ReadonlyMap<number, DocEvent>, person: string): Promise<DocVersion[]> {
  const v = documentVersions
  const prior = await db.select({ n: v.n, size: v.size, hash: v.hash }).from(v)
    .where(readable(doc.id, person)).orderBy(asc(v.n))
  const visible = new Set(prior.map((v) => v.n))
  return [...prior, { n: doc.version, size: doc.size, hash: doc.hash }].map(({ n, size, hash }) => {
    const event = revisions.get(n)
    const note = event?.action === 'reverted' && visible.has(Number(event.detail)) ? L('core.docs.backToVersionN', { n: Number(event.detail) }) : ''
    return { id: n, docId: doc.id, n, size, hash, note, by: event?.by ?? doc.createdBy, at: event?.at ?? doc.createdAt }
  })
}
