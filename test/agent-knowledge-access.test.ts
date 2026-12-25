import { describe, expect, it } from 'vitest'
import { noAccess } from '../src/shared/docs'
import { canReadFolder, readableVersion } from '../src/core/postgres/agent-knowledge-access'

const me = { id: 'member', role: 'member' } as const
const other = { id: 'reader', role: 'member' } as const
const dm = { kind: 'dm', personal: false } as const
const a = { id: 'a' }
const b = { id: 'b' }
const folders = [
  { id: 'mine', parentId: null, privateTo: me.id, access: null },
  { id: 'nested', parentId: 'mine', privateTo: null, access: null },
  { id: 'team', parentId: null, privateTo: null, access: { ...noAccess(), agents: { a: 'read' as const }, people: { member: 'view' as const } } },
  { id: 'child', parentId: 'team', privateTo: null, access: null },
  { id: 'closed', parentId: 'team', privateTo: null, access: noAccess() }
]

it('requires an agent grant and the requester’s current access, including inheritance', () => {
  expect(canReadFolder(me, a, dm, folders, 'child')).toBe(true)
  expect(canReadFolder(other, a, dm, folders, 'child')).toBe(false)
  expect(canReadFolder(me, b, dm, folders, 'team')).toBe(false)
  const bySector = [{ id: 'x', parentId: null, privateTo: null, access: { ...noAccess(), sectors: { a: 'read' as const }, everyone: 'view' as const } }]
  expect(canReadFolder(me, a, dm, bySector, 'x')).toBe(false)
  expect(canReadFolder(me, a, dm, folders, 'closed')).toBe(false)
  expect(canReadFolder({ ...me, role: 'admin' }, b, dm, folders, 'team')).toBe(false)
  expect(canReadFolder(me, a, dm, folders, 'gone')).toBe(false)
})

describe('an agent in test', () => {
  it('is left out of what is open to every agent, and reads what names it', () => {
    const open = [
      { id: 'all', parentId: null, privateTo: null, access: { ...noAccess(), everyone: 'view' as const, allAgents: 'read' as const } },
      { id: 'below', parentId: 'all', privateTo: null, access: null },
      { id: 'named', parentId: null, privateTo: null, access: { ...noAccess(), everyone: 'view' as const, allAgents: 'read' as const, agents: { a: 'read' as const } } }
    ]
    const reads = (agent: { id: string; testing?: true }) => open.filter(f => canReadFolder(me, agent, dm, open, f.id)).map(f => f.id)
    expect(reads(a)).toStrictEqual(['all', 'below', 'named'])
    expect(reads({ ...a, testing: true })).toStrictEqual(['named'])
    expect(reads({ ...b, testing: true })).toStrictEqual([])
  })
})

it('checks everyone who will see the answer, even in a channel with a single reader', () => {
  for (const readers of [[], [other], [me, other]]) {
    expect(canReadFolder(me, a, { kind: 'channel', readers }, folders, 'child')).toBe(false)
  }
  expect(canReadFolder(me, a, { kind: 'channel', readers: [me] }, folders, 'child')).toBe(true)
  expect(canReadFolder(me, a, { kind: 'channel', readers: [me] }, folders, 'nested')).toBe(false)
})

it('opens personal folders only in the owner’s own DM with explicit consent', () => {
  const consent = { kind: 'dm', personal: true } as const
  expect(canReadFolder(me, a, consent, folders, 'nested')).toBe(true)
  expect(canReadFolder(me, a, dm, folders, 'nested')).toBe(false)
  expect(canReadFolder({ ...other, role: 'owner' }, a, consent, folders, 'mine')).toBe(false)
})

it('selects a version before any name, search match or text can be returned', () => {
  const version = (status: null | 'draft' | 'review' | 'official', officialVersion: number | null) =>
    readableVersion({ status, version: 4, officialVersion, trashedAt: null })
  expect(version(null, null)).toBe(4)
  expect(version('official', 4)).toBe(4)
  expect(version('review', 2)).toBe(2)
  expect(version('draft', 1)).toBe(1)
  expect(version('draft', null)).toBeUndefined()
  expect(version('review', null)).toBeUndefined()
  expect(version('review', 4)).toBeUndefined()
  expect(version('official', 3)).toBeUndefined()
  expect(readableVersion({ status: null, version: 1, officialVersion: null, trashedAt: 1 })).toBeUndefined()
})
