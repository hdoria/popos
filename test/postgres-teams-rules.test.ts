// Who may change a team, without a database (src/shared/teams.ts).
import { describe, expect, it } from 'vitest'
import { type Holder, MEMBER_DEFAULTS, type Permission, PERMISSIONS } from '../src/shared/administration'
import { paramsError } from '../src/shared/rpc-shapes'
import { teamPersonRefusal, teamRight } from '../src/shared/teams'
import type { Role } from '../src/shared/types'

const who = (id: string, role: Role = 'member', more: Permission[] = []): Holder => ({ id, role, permissions: role === 'member' ? [...MEMBER_DEFAULTS, ...more] : PERMISSIONS })
const target = (h: Holder, managing = false) => ({ ...h, managing })

describe('who may change a team', () => {
  it('is the owner and admins for everything, and a manager for people only', () => {
    expect(teamRight(who('o', 'owner'), false)).toBe('edit')
    expect(teamRight(who('a', 'admin'), true)).toBe('edit')
    expect(teamRight(who('m'), true)).toBe('people')
    expect(teamRight(who('m'), false)).toBeUndefined()
    // A role that manages members explains access; it doesn't change teams.
    expect(teamRight(who('m', 'member', ['manage_members']), false)).toBe('read')
    expect(teamRight(who('m', 'member', ['manage_roles', 'manage_agents', 'invite_members']), false)).toBeUndefined()
  })

  it('lets a manager move only ordinary members of that team', () => {
    const lead = who('lead')
    const may = (t: Parameters<typeof teamPersonRefusal>[2], action: 'add' | 'remove') => teamPersonRefusal(lead, 'people', t, action)
    for (const action of ['add', 'remove'] as const) {
      expect(may(target(who('x')), action)).toBeUndefined()
      expect(may(undefined, action)).toBe('not-found')
      expect(may(target(who('o', 'owner')), action)).toBe('owner-target')
      expect(may(target(who('a', 'admin')), action)).toBe('owner-only')
      expect(may(target(who('x', 'member', ['manage_members'])), action)).toBe('owner-only')
      expect(may(target(who('x'), true), action)).toBe('not-allowed')
    }
    // Someone who administers agents would administer the team's: not a manager's to decide, unless they do too.
    const bots = target(who('x', 'member', ['manage_agents']))
    expect(may(bots, 'add')).toBe('not-allowed')
    expect(may(bots, 'remove')).toBeUndefined()
    expect(teamPersonRefusal(who('lead', 'member', ['manage_agents']), 'people', bots, 'add')).toBeUndefined()
    expect(teamPersonRefusal(who('a', 'admin'), 'edit', bots, 'add')).toBeUndefined()
    expect(may(target(lead, true), 'remove')).toBeUndefined()
    expect(may(target(lead), 'add')).toBe('self')
    for (const right of ['read', undefined] as const) expect(teamPersonRefusal(lead, right, target(lead, true), 'remove')).toBe('not-allowed')
  })

  it('keeps privileged people the owner’s to move, whoever administers', () => {
    const admin = who('a', 'admin')
    expect(teamPersonRefusal(admin, 'edit', target(who('x'), true), 'remove')).toBeUndefined()
    expect(teamPersonRefusal(admin, 'edit', target(who('b', 'admin')), 'add')).toBe('owner-only')
    expect(teamPersonRefusal(admin, 'edit', target(who('x', 'member', ['manage_roles'])), 'add')).toBe('owner-only')
    expect(teamPersonRefusal(admin, 'edit', target(admin), 'add')).toBe('self')
    expect(teamPersonRefusal(admin, 'edit', target(who('o', 'owner')), 'add')).toBe('owner-target')
    expect(teamPersonRefusal(who('o', 'owner'), 'edit', target(who('b', 'admin')), 'add')).toBeUndefined()
  })
})

it('refuses a malformed team request at the door', () => {
  expect(paramsError('setTeamPeople', { id: 't', add: ['a'], remove: [] })).toBeUndefined()
  for (const params of [{ id: 't', add: ['a'] }, { id: 't', add: 'a', remove: [] }, { id: 1, add: [], remove: [] }]) expect(paramsError('setTeamPeople', params)).toBeTruthy()
  expect(paramsError('setTeamGrants', { id: 't', addAgents: [], removeAgents: [], addChannels: [null], removeChannels: [] })).toBeTruthy()
})
