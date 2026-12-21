import type { PoolClient } from 'pg'

// Under the administration lock or during an offline restore. A handover can only name an active
// reader. If the keeper is gone and the intended successor joined after the copy, the longest
// standing reader takes over. Never add a reader, even when the channel would otherwise be empty.
export async function ensureKeeper(c: PoolClient, id: string, now: number, successor?: string): Promise<void> {
  await c.query(
    `WITH readers AS (
       SELECT cp.person_id, cp.joined_at FROM conversation_people cp JOIN people p ON p.id = cp.person_id
        WHERE cp.conversation_id = $1 AND p.removed_at IS NULL
     ), candidate AS (
       SELECT person_id FROM readers ORDER BY (person_id = $2) DESC, joined_at, person_id LIMIT 1
     )
     UPDATE conversations ch SET created_by = candidate.person_id, kept_at = $3
       FROM candidate WHERE ch.id = $1 AND ch.closed AND NOT ch.pair AND ch.kind = 'channel'
        AND (candidate.person_id = $2 OR NOT EXISTS (SELECT 1 FROM readers WHERE person_id = ch.created_by))`,
    [id, successor ?? null, now]
  )
}
