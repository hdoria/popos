// A link is private to readers of both the chat message and the document. The document
// itself has its own bytes and follows its folder's access, even after the message goes.
import { and, asc, desc, eq, inArray, isNull, sql } from 'drizzle-orm'
import type { PoolClient } from 'pg'
import { L } from '../../shared/lang'
import { seen, type World } from './document-access'
import { documentAttachments, documents } from './documents-schema'
import { refuse } from './documents-rules'
import type { Tx } from './drizzle'
import { readableAttachments } from './history'
import { conversations, messageAttachments, messages } from './schema'

// Sent by a person, or made by an agent with its answer (made-files.ts).
const written = inArray(messages.authorKind, ['person', 'agent'])

export const attachmentGone = (): never => refuse(L('core.docs.thatFileIsNoLongerAvailable'))

// Changing a channel's membership locks this row for the duration of the change.
export async function lockSourceConversation(db: Tx, conversationId: string): Promise<void> {
  const [row] = await db.select({ id: conversations.id }).from(conversations).where(eq(conversations.id, conversationId)).for('share')
  if (!row) attachmentGone()
}

export interface AttachmentSource {
  id: string
  messageId: string
  conversationId: string
  at: number
  name: string
}

// Read the source once before extraction. At commit lock the attachment and message, and
// check that the same bytes still belong to the same message in the locked conversation.
export async function attachmentSource(c: PoolClient, db: Tx, actorId: string, id: string, expected?: AttachmentSource & { hash: string }): Promise<AttachmentSource> {
  const a = messageAttachments
  const query = db.select({ id: a.id, messageId: a.messageId, conversationId: messages.conversationId, at: messages.at, name: a.name })
    .from(a).innerJoin(messages, eq(messages.id, a.messageId))
    .where(and(eq(a.id, id), written, expected && and(
      eq(a.messageId, expected.messageId), eq(messages.conversationId, expected.conversationId),
      eq(messages.at, expected.at), eq(a.name, expected.name), sql`encode(sha256(${a.data}), 'hex') = ${expected.hash}`
    )))
  const rows = await (expected ? query.for('share') : query)
  return (await readableAttachments(c, actorId, rows))[0] ?? attachmentGone()
}

// Chat links point to the newest visible copy. For a save, only reuse a copy in the
// confirmed destination, even if a newer one exists elsewhere.
export function linkedDocuments(db: Tx, w: World, id?: string, folderId?: string) {
  const link = documentAttachments
  return db.selectDistinctOn([link.attachmentId], {
    attachmentId: link.attachmentId, docId: link.documentId, folderId: documents.folderId,
    conversationId: messages.conversationId, at: messages.at
  }).from(link)
    .innerJoin(documents, eq(documents.id, link.documentId))
    .innerJoin(messageAttachments, eq(messageAttachments.id, link.attachmentId))
    .innerJoin(messages, eq(messages.id, messageAttachments.messageId))
    .where(and(written, inArray(documents.folderId, [...seen(w)]),
      isNull(documents.trashedAt), folderId === undefined ? undefined : eq(documents.folderId, folderId),
      id === undefined ? undefined : eq(link.attachmentId, id)))
    .orderBy(asc(link.attachmentId), desc(documents.createdAt), asc(documents.id))
}
