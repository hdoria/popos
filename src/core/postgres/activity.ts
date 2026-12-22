// What the team's log keeps about Documentos and routines, written in the transaction of the change it describes.
// The owner and the admins read it (team-history.ts). They see every team folder, so a detail names only what is in
// one: never a personal folder, nor the name of a file that went into one. Of a routine they read only whose it is.
import { randomUUID } from 'node:crypto'
import type { DocumentActivity, RoutineActivity } from '../../shared/administration'
import type { Tx } from './drizzle'
import { activity } from './schema'

export async function recordActivity(db: Tx, personId: string, at: number, { kind, target, detail }: DocumentActivity | RoutineActivity): Promise<void> {
  await db.insert(activity).values({ id: randomUUID(), at, personId, kind, target, detail: JSON.stringify(detail) })
}
