// What the teams screen works out from the lists it reads (docs/postgres-teams.md). Nothing here decides who may do
// what: src/shared/teams.ts does, and the server applies it again.
import { restricted, seesChannel, visibleAgentIds } from '../../../shared/access'
import type { TeamView } from '../../../shared/teams'
import type { Agent, Person } from '../../../shared/types'

// What someone ticked and unticked, against the list as it is now. Never a whole list: another administrator's
// change made meanwhile stays, and what they already did is no longer a change of this one.
export interface Delta {
  add: string[]
  remove: string[]
}
export const NO_CHANGE: Delta = { add: [], remove: [] }
export const changes = (d: Delta): number => d.add.length + d.remove.length

const toggled = (list: string[], id: string): string[] => (list.includes(id) ? list.filter((x) => x !== id) : [...list, id])
export const flip = (d: Delta, current: readonly string[], id: string): Delta =>
  current.includes(id) ? { ...d, remove: toggled(d.remove, id) } : { ...d, add: toggled(d.add, id) }

// `available`: what can still be granted. One archived or closed while it was ticked would refuse the whole change.
export const rebase = (d: Delta, current: readonly string[], available: readonly string[]): Delta => ({
  add: d.add.filter((id) => !current.includes(id) && available.includes(id)),
  remove: d.remove.filter((id) => current.includes(id))
})
export const ticked = (d: Delta, current: readonly string[], id: string): boolean => (current.includes(id) ? !d.remove.includes(id) : d.add.includes(id))

const plain = (s: string): string => s.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase()
export const found = (name: string, q: string): boolean => plain(name).includes(plain(q.trim()))

export interface Loss {
  id: string
  people: number
}
export interface Losses {
  people: string[]
  agents: Loss[]
  channels: Loss[]
}

// Who loses what if these people leave the team, or if it goes: only members with a selection, and only what neither
// that selection nor another of their teams gives. For the owner and admins, who are sent everyone's selection.
export function losses(team: TeamView, teams: readonly TeamView[], people: readonly Person[], agents: Agent[], leaving?: string): Losses {
  const others = teams.filter((t) => t.id !== team.id)
  const losing = new Set<string>()
  const lost = { agents: new Map<string, number>(), channels: new Map<string, number>() }
  for (const { id } of team.people) {
    const person = people.find((p) => p.id === id)
    if (!person || !restricted(person) || (leaving && leaving !== id)) continue
    const rest = others.filter((t) => t.people.some((p) => p.id === id))
    const direct = visibleAgentIds(person, agents)!
    const count = (kind: 'agents' | 'channels', given: string): void => {
      losing.add(id)
      lost[kind].set(given, (lost[kind].get(given) ?? 0) + 1)
    }
    for (const a of team.agents) if (!direct.has(a) && !rest.some((t) => t.agents.includes(a))) count('agents', a)
    for (const c of team.channels) if (!seesChannel(person, c) && !rest.some((t) => t.channels.includes(c))) count('channels', c)
  }
  const list = (m: Map<string, number>): Loss[] => [...m].map(([id, n]) => ({ id, people: n }))
  return { people: [...losing], agents: list(lost.agents), channels: list(lost.channels) }
}
