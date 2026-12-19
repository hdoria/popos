// Whether a person's name is free in an installation on PostgreSQL, for joining (people.ts) and renaming
// (administration.ts), with the rules of People.nameTaken (src/core/people.ts).
import type { Pool, PoolClient } from 'pg'
import { nameKey, personHandles } from '../people'

// Any fixed number, not the migrations' (src/core/postgres/migrations.ts): joins and renames take turns on it to check
// that a name is free and then take it, so two people never end up with the same name.
export const NAME_LOCK = 7_318_043_211

// Whether this name would read as someone else's here: a person, or one removed who may come back. `except`: the
// person being renamed, whose own name doesn't count.
export async function nameTaken(db: Pool | PoolClient, name: string, except?: string): Promise<boolean> {
  const k = nameKey(name)
  if (!k) return false
  const h = personHandles({ name }).full
  const { rows } = await db.query<{ id: string; name: string }>('SELECT id, name FROM people')
  return rows.some((p) => p.id !== except && (nameKey(p.name) === k || (!!h && personHandles(p).full === h)))
}
