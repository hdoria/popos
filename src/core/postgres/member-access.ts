// A member's view of the team, independent of custom roles and closed-channel membership.
// Validate before using the shared visibility rules. Unknown modes must never default to 'all'.
import { and, eq, isNull, sql } from 'drizzle-orm'
import { EVERYTHING, seesAgent, seesChannel } from '../../shared/access'
import type { Person, PersonAccess } from '../../shared/types'
import type { Tx } from './drizzle'
import { agents, conversations, people } from './schema'

// What a person sees now, their teams included (0053_teams.sql): the one way to read access, in a Drizzle select on
// people. In plain SQL, effective_access(id, access). The stored selection alone is only for whoever edits it.
export const accessNow = sql<PersonAccess | null>`effective_access(${people.id}, ${people.access})`

function ids(list: unknown): list is string[] {
  if (!Array.isArray(list)) return false
  const seen = new Set<string>()
  for (const id of list) {
    if (typeof id !== 'string' || !id || id.length > 200 || id.trim() !== id || id.includes('\0') || seen.has(id)) return false
    seen.add(id)
  }
  return true
}

export function isMemberAccess(value: unknown): value is PersonAccess {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const a = value as Partial<PersonAccess>
  const fields = Object.keys(EVERYTHING)
  return Object.keys(value).length === fields.length && fields.every((k) => Object.hasOwn(value, k))
    && Array.isArray(a.sectors) && !a.sectors.length && ids(a.agents) && ids(a.channels)
    && (a.mode === 'picked' || (a.mode === 'all' && !a.agents.length && !a.channels.length))
}

type Choices = { agents: Set<string>; channels: Set<string> }
const sameIds = (left: string[], right: string[]): boolean => {
  const seen = new Set(left)
  return seen.size === right.length && right.every((id) => seen.has(id))
}

export const sameAccess = (a: PersonAccess, b: PersonAccess): boolean =>
  a.mode === b.mode && sameIds(a.agents, b.agents) && sameIds(a.channels, b.channels)

// A channel can have closed, or an agent been archived, since the previous grant, and an agent
// the person imported can still be in test. None of them is an editable choice. Preserve those
// stored grants without accepting them from the caller.
export function replaceSelection(next: PersonAccess, choices: Choices, current = EVERYTHING, was?: PersonAccess): PersonAccess | 'invalid' | 'changed' {
  if (was && !sameAccess(was, {
    mode: current.mode, sectors: [],
    agents: current.agents.filter((id) => choices.agents.has(id)),
    channels: current.channels.filter((id) => choices.channels.has(id))
  })) return 'changed'
  if (next.mode === 'all') return EVERYTHING
  if (next.agents.some((id) => !choices.agents.has(id)) || next.channels.some((id) => !choices.channels.has(id))) return 'invalid'
  return {
    mode: 'picked', sectors: [],
    agents: [...next.agents, ...current.agents.filter((id) => !choices.agents.has(id))],
    channels: [...next.channels, ...current.channels.filter((id) => !choices.channels.has(id))]
  }
}

// Read only the ids in play. The same installation lock protects the edit, invite or join
// and changes to agent availability and channel membership. No DM, pair or closed channel.
export async function memberAccessIn(db: Tx, actor: Pick<Person, 'role' | 'access'>, next: unknown, current: PersonAccess = EVERYTHING, was?: unknown) {
  if (!isMemberAccess(next) || (was !== undefined && !isMemberAccess(was))) return 'invalid' as const
  const agentIds = [...next.agents, ...current.agents]
  const channelIds = [...next.channels, ...current.channels]
  const active = !agentIds.length ? [] : await db.select({ id: agents.id }).from(agents)
    .where(and(isNull(agents.archivedAt), eq(agents.testing, false), sql`${agents.id} = ANY(${sql.param(agentIds)}::text[])`))
  const open = !channelIds.length ? [] : await db.select({ id: conversations.id }).from(conversations)
    .where(and(eq(conversations.kind, 'channel'), eq(conversations.pair, false), eq(conversations.closed, false),
      eq(conversations.archived, false), sql`${conversations.id} = ANY(${sql.param(channelIds)}::text[])`))
  return replaceSelection(next, {
    agents: new Set(active.map((a) => a.id).filter((id) => seesAgent(actor, [], id))),
    channels: new Set(open.map((c) => c.id).filter((id) => seesChannel(actor, id)))
  }, current, was)
}
