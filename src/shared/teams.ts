// Teams of people (docs/postgres-teams.md): who may change a team and whom they may put in it. A team adds agents and
// open channels to the selection of whoever is in it, and never takes any away: the owner, admins and members on
// 'all' see everything already. Nothing here is about an agent's sector (src/shared/org.ts), which groups agents.
// The PostgreSQL store (src/core/postgres/teams.ts) applies these rules to what it reads in each transaction.
import { type Holder, privileged, type RefusalCode, targetRefusal } from './administration'

export const MAX_TEAMS = 100
export const MAX_TEAM_NAME = 60
// People, agents or channels put in or taken out at once.
export const MAX_TEAM_CHANGE = 1_000

// 'edit': everything about the team, for the owner and admins. 'people': adding and removing its people, for whoever
// manages it. 'read': whoever manages members sees teams, which explain what people see, and changes none.
export type TeamRight = 'edit' | 'people' | 'read'

// An admin edits every team, so the mark is only ever on a member: a promotion takes it off.
export function teamRight(actor: Holder, manages: boolean): TeamRight | undefined {
  if (actor.role !== 'member') return 'edit'
  if (manages) return 'people'
  return actor.permissions.includes('manage_members') ? 'read' : undefined
}

// Why `actor` may not put this person in a team or take them out. `managing`: the person manages that team now.
// Whoever is in a team may take themselves out when they could take others: it only lowers what they see, and only an
// admin puts them back. Putting oneself in is refused, as any change to one's own access is.
export function teamPersonRefusal(actor: Holder, right: TeamRight | undefined, target: (Holder & { managing: boolean }) | undefined, action: 'add' | 'remove'): RefusalCode | undefined {
  if (right !== 'edit' && right !== 'people') return 'not-allowed'
  if (target?.id === actor.id && action === 'remove') return undefined
  if (right === 'edit') return targetRefusal(actor, target, 'manage_members')
  if (!target) return 'not-found'
  if (target.id === actor.id) return 'self'
  if (target.role === 'owner') return 'owner-target'
  if (privileged(target)) return 'owner-only'
  // Whoever manages agents administers each one they see, its instructions included. A manager who may not do that
  // doesn't decide that someone else does.
  if (action === 'add' && target.permissions.includes('manage_agents') && !actor.permissions.includes('manage_agents')) return 'not-allowed'
  // Taking a manager out also ends their managing, which is an admin's to decide.
  return target.managing ? 'not-allowed' : undefined
}

export interface TeamView {
  id: string
  name: string
  people: { id: string; manager: boolean }[]
  agents: string[] // active ones
  channels: string[] // open ones
  right: TeamRight // what the reader may do here
  createdAt: number
  updatedAt: number
}

// Where a person's access to an agent or a channel comes from. 'role': the owner or an admin; 'all': a member no one
// limited; 'direct': the selection made for them; 'team': one of their teams.
export type AccessOrigin = { from: 'role' } | { from: 'all' } | { from: 'direct' } | { from: 'team'; id: string; name: string }
export interface AccessGrant {
  id: string
  origins: AccessOrigin[]
}
export interface EffectiveAccess {
  personId: string
  agents: AccessGrant[]
  channels: AccessGrant[]
}

// Who loses what if some of a team's people leave it, or it stops giving something: each person, and how many of them
// lose each agent and channel.
export interface TeamLoss {
  id: string
  people: number
}
export interface TeamLosses {
  people: string[]
  agents: TeamLoss[]
  channels: TeamLoss[]
}
