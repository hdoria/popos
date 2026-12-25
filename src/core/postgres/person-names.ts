// Joins, profile edits and agent changes hold NAME_LOCK from the check through commit.
// Removed people keep their names. Agents reserve their name and handle until deletion.
import { isNull } from 'drizzle-orm'
import type { PoolClient } from 'pg'
import { nameKey, personHandles } from '../people-rules'
import { drizzleOn } from './drizzle'
import { agents, people } from './schema'

export const NAME_LOCK = 7_318_043_211

function conflicts(person: string, agent: { name: string; handle: string | null }): boolean {
  if (agent.handle === null) return false
  const key = nameKey(person)
  return (!!key && (key === nameKey(agent.name) || key === nameKey(agent.handle))) || personHandles({ name: person }).full === agent.handle
}

// Whether an agent called this could be taken for this person. People can be mentioned by first name
// too: an agent doesn't take that shortcut either.
export const looksLikePerson = (person: string, agent: { name: string; handle: string }): boolean =>
  conflicts(person, agent) || personHandles({ name: person }).first === agent.handle

// Two agents whose names give the same one read as the same.
export const agentNameKey = (name: string): string => nameKey(name) || name

export async function nameTaken(c: PoolClient, name: string, except?: string): Promise<boolean> {
  const key = nameKey(name)
  const handle = personHandles({ name }).full
  const db = drizzleOn(c)
  const members = await db.select({ id: people.id, name: people.name }).from(people)
  if (members.some((p) => p.id !== except && ((!!key && nameKey(p.name) === key) || (!!handle && personHandles(p).full === handle)))) return true
  const bots = await db.select({ name: agents.name, handle: agents.handle }).from(agents).where(isNull(agents.deletedAt))
  return bots.some((agent) => conflicts(name, agent))
}

export async function matchesPerson(c: PoolClient, name: string, handle: string): Promise<boolean> {
  const members = await drizzleOn(c).select({ name: people.name }).from(people)
  return members.some((p) => looksLikePerson(p.name, { name, handle }))
}
