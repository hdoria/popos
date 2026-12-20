// A message's attachments written and read with Drizzle in the caller's transaction (drizzle.ts): written with
// their message (chat.ts), their details put on the messages a reader gets (opening.ts, history.ts), and one
// attachment's bytes read for its download, once the reader's access to it was checked (history.ts). Only that last
// read ever selects `data`. What to write is decided by attachments.ts.
import { asc, eq, sql } from 'drizzle-orm'
import type { PoolClient } from 'pg'
import type { Message } from '../../shared/types'
import { type AttachmentInfo, type NewAttachment, toArtifact } from './attachments'
import { drizzleOn } from './drizzle'
import { database } from './message-store'
import { messageAttachments, messages } from './schema'

// The attachments of a message just written, in the order they were sent, as its readers get them.
export async function insertAttachments(c: PoolClient, message: Pick<Message, 'id' | 'conversationId' | 'at'>, list: NewAttachment[]): Promise<AttachmentInfo[]> {
  if (!list.length) return []
  await database(
    drizzleOn(c)
      .insert(messageAttachments)
      .values(list.map((a, ordinal) => ({ id: a.id, messageId: message.id, ordinal, kind: a.kind, name: a.name, mime: a.mime, size: a.data.length, data: a.data, createdAt: message.at })))
  )
  return list.map((a) => ({ id: a.id, messageId: message.id, conversationId: message.conversationId, kind: a.kind, name: a.name, size: a.data.length, createdAt: message.at }))
}

// These messages, each with the details of its attachments (never their bytes), in one query. A reader gets only
// messages they may read, so only their attachments.
export async function withAttachments(c: PoolClient, list: Message[]): Promise<Message[]> {
  const ids = list.filter((m) => m.author.kind === 'person').map((m) => m.id)
  if (!ids.length) return list
  const rows = await database(
    drizzleOn(c)
      .select({ id: messageAttachments.id, messageId: messageAttachments.messageId, kind: messageAttachments.kind, name: messageAttachments.name, size: messageAttachments.size, createdAt: messageAttachments.createdAt })
      .from(messageAttachments)
      // One array parameter, however many messages an opening brings (PostgreSQL takes at most 65535 parameters).
      .where(sql`${messageAttachments.messageId} = ANY(${sql.param(ids)}::text[])`)
      .orderBy(asc(messageAttachments.messageId), asc(messageAttachments.ordinal))
  )
  if (!rows.length) return list
  const byMessage = new Map<string, AttachmentInfo[]>()
  const conversationOf = new Map(list.map((m) => [m.id, m.conversationId]))
  for (const r of rows) byMessage.set(r.messageId, [...(byMessage.get(r.messageId) ?? []), { ...r, conversationId: conversationOf.get(r.messageId)! }])
  return list.map((m) => {
    const own = byMessage.get(m.id)
    return own ? { ...m, attachments: own.map(toArtifact) } : m
  })
}

// One attachment's details, with where and when its message was written: what deciding who may read it needs.
export async function attachmentAt(c: PoolClient, id: string): Promise<(AttachmentInfo & { mime: string; at: number }) | undefined> {
  const [row] = await database(
    drizzleOn(c)
      .select({ id: messageAttachments.id, messageId: messageAttachments.messageId, conversationId: messages.conversationId, kind: messageAttachments.kind, name: messageAttachments.name, mime: messageAttachments.mime, size: messageAttachments.size, createdAt: messageAttachments.createdAt, at: messages.at })
      .from(messageAttachments)
      .innerJoin(messages, eq(messages.id, messageAttachments.messageId))
      .where(eq(messageAttachments.id, id))
      .limit(1)
  )
  return row
}

// One attachment's bytes.
export async function attachmentData(c: PoolClient, id: string): Promise<Buffer | undefined> {
  const [row] = await database(drizzleOn(c).select({ data: messageAttachments.data }).from(messageAttachments).where(eq(messageAttachments.id, id)).limit(1))
  return row?.data
}
