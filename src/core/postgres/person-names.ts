// Joins, profile edits and agent changes hold NAME_LOCK from the check through commit.
// Removed people keep their names. An archived agent still owns its handle.
import type { PoolClient } from 'pg'
import { nameKey, personHandles } from '../people-rules'
import { drizzleOn } from './drizzle'
import { agents, people } from './schema'

export const NAME_LOCK = 7_318_043_211

function conflicts(person: string, agent: { name: string; handle: string }): boolean {
  const key = nameKey(person)
  return (!!key && (key === nameKey(agent.name) || key === nameKey(agent.handle))) || personHandles({ name: person }).full === agent.handle
}

export async function nameTaken(c: PoolClient, name: string, except?: string): Promise<boolean> {
  const key = nameKey(name)
  const handle = personHandles({ name }).full
  const db = drizzleOn(c)
  const members = await db.select({ id: people.id, name: people.name }).from(people)
  if (members.some((p) => p.id !== except && ((!!key && nameKey(p.name) === key) || (!!handle && personHandles(p).full === handle)))) return true
  const bots = await db.select({ name: agents.name, handle: agents.handle }).from(agents)
  return bots.some((agent) => conflicts(name, agent))
}

export async function matchesPerson(c: PoolClient, name: string, handle: string): Promise<boolean> {
  const members = await drizzleOn(c).select({ name: people.name }).from(people)
  // People can be mentioned by first name too. Keep an agent from taking that shortcut.
  return members.some((p) => conflicts(p.name, { name, handle }) || personHandles(p).first === handle)
}
