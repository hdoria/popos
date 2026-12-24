import { randomUUID } from 'node:crypto'
import type { PoolClient } from 'pg'
import type { Message } from '../../shared/types'

// What the installation says in a conversation, as part of its history. It counts as unread only for whom the caller
// marks it.
export async function systemLine(c: PoolClient, conversationId: string, text: string, at: number): Promise<Message> {
  const id = randomUUID()
  await c.query("INSERT INTO messages (id, conversation_id, author_kind, text, at) VALUES ($1, $2, 'system', $3, $4)", [id, conversationId, text, at])
  return { id, conversationId, author: { kind: 'system' }, text, at }
}

// Under the administration lock or during an offline restore. A handover can only name an active
// reader. If the keeper is gone and the intended successor joined after the copy, the longest
// standing reader takes over. Someone suspended still looks after theirs, and takes one over only when nobody else is left. Never add a reader, even when the channel would otherwise be empty.
export async function ensureKeeper(c: PoolClient, id: string, now: number, successor?: string): Promise<{ name: string } | undefined> {
  const { rows } = await c.query<{ name: string }>(
    `WITH readers AS (
       SELECT cp.person_id, cp.joined_at, p.name, p.active FROM conversation_people cp JOIN people p ON p.id = cp.person_id
        WHERE cp.conversation_id = $1 AND p.removed_at IS NULL
     ), candidate AS (
       SELECT person_id, name FROM readers ORDER BY (person_id = $2) DESC, active DESC, joined_at, person_id LIMIT 1
     )
     UPDATE conversations ch SET created_by = candidate.person_id, kept_at = $3
       FROM candidate WHERE ch.id = $1 AND ch.closed AND NOT ch.pair AND ch.kind = 'channel'
        AND (candidate.person_id = $2 OR NOT EXISTS (SELECT 1 FROM readers WHERE person_id = ch.created_by))
     RETURNING candidate.name`,
    [id, successor ?? null, now]
  )
  return rows[0]
}
