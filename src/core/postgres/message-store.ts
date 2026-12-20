// A new message and its unread rows written with Drizzle in the caller's transaction (drizzle.ts): the one place a
// message of a person or an agent is inserted. What to write is decided by messages.ts.
import { DrizzleQueryError, eq, sql } from 'drizzle-orm'
import type { PoolClient } from 'pg'
import { drizzleOn } from './drizzle'
import type { NewMessage, StoredMessage } from './messages'
import { messages, unread } from './schema'

// The message `id`, where a reply to it would go.
export async function storedMessage(c: PoolClient, id: string): Promise<StoredMessage | undefined> {
  const [row] = await database(drizzleOn(c).select({ conversationId: messages.conversationId, threadId: messages.threadId, at: messages.at }).from(messages).where(eq(messages.id, id)).limit(1))
  return row
}

// The message, and one unread row for each of `unreadBy`: two statements, however many people read it. The readers
// go as one array parameter, so an installation of any size stays within the protocol's limit on parameters.
export async function insertMessage(c: PoolClient, message: NewMessage, unreadBy: string[]): Promise<void> {
  const db = drizzleOn(c)
  await database(
    db.insert(messages).values({
      id: message.id,
      conversationId: message.conversationId,
      authorKind: message.author.kind,
      authorId: message.author.id,
      text: message.text,
      at: message.at,
      threadId: message.threadId ?? null
    })
  )
  if (unreadBy.length) await database(db.insert(unread).select(sql`SELECT unnest(${sql.param(unreadBy)}::text[]), ${message.id}`))
}

// A failed query as the database said it, as plain SQL fails: Drizzle's own error carries the query and its values,
// which hold what was written and who reads it.
async function database<T>(query: PromiseLike<T>): Promise<T> {
  try {
    return await query
  } catch (error) {
    throw error instanceof DrizzleQueryError && error.cause ? error.cause : error
  }
}
