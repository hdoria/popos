// What the teams screen works out from the lists it reads (docs/postgres-teams.md). Nothing here decides who may do
// what: src/shared/teams.ts does, and the server applies it again.
import type { AccessGrant, EffectiveAccess } from '../../../shared/teams'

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

// What someone sees from this team alone, read from where each part comes from (`effectiveAccess`).
export const onlyFrom = (read: EffectiveAccess, teamId: string): { agents: string[]; channels: string[] } => {
  const alone = (grants: AccessGrant[]): string[] => grants.filter((g) => g.origins.every((o) => o.from === 'team' && o.id === teamId)).map((g) => g.id)
  return { agents: alone(read.agents), channels: alone(read.channels) }
}

// A name as the server keeps it, to know one's own change again.
export const keptName = (name: string): string => name.normalize('NFKC').replace(/\s+/g, ' ').trim()
