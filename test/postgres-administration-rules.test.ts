// Who may change roles, people and invites (src/shared/administration.ts), without a database: the rules the
// PostgreSQL store applies to what it reads in each transaction, and that a page may use to hide what it can't do.
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { MIGRATIONS_DIR } from '../src/core/postgres/migrations'
import { grantRefusal, type Holder, isPermission, MEMBER_DEFAULTS, PERMISSIONS, permissionsFor, SENSITIVE, targetRefusal } from '../src/shared/administration'

const owner: Holder = { id: 'o', role: 'owner', permissions: [...PERMISSIONS] }
const admin: Holder = { id: 'a', role: 'admin', permissions: [...PERMISSIONS] }
const other: Holder = { id: 'a2', role: 'admin', permissions: [...PERMISSIONS] }
const member: Holder = { id: 'm', role: 'member', permissions: [...MEMBER_DEFAULTS] }
const inviter: Holder = { id: 'i', role: 'member', permissions: [...MEMBER_DEFAULTS, 'invite_members'] }
const manager: Holder = { id: 'g', role: 'member', permissions: [...MEMBER_DEFAULTS, 'manage_members', 'manage_roles', 'invite_members'] }

const read = (file: string): string => readFileSync(`${MIGRATIONS_DIR}${file}`, 'utf8')

describe('what a person may do', () => {
  it('gives the owner and admins every permission, and a member what everyone gets plus their roles', () => {
    expect(permissionsFor('owner', [], [])).toEqual([...PERMISSIONS])
    expect(permissionsFor('admin', [], [])).toEqual([...PERMISSIONS])
    expect(permissionsFor('member', [], ['create_channels'])).toEqual(['create_channels'])
    expect(permissionsFor('member', [['manage_agents'], ['invite_members', 'manage_agents']], ['create_channels'])).toEqual(['create_channels', 'invite_members', 'manage_agents'])
    expect(permissionsFor('member', [['manage_agents']], MEMBER_DEFAULTS)).toEqual(['post', 'talk_to_agents', 'dm_agents', 'create_channels', 'manage_agents'])
    expect(permissionsFor('member', [], [])).toEqual([])
  })

  it('reads only the permissions it knows, so a stored key it no longer lists grants nothing', () => {
    expect(permissionsFor('member', [['manage_agents', 'administrator' as never]], [])).toEqual(['manage_agents'])
    expect(isPermission('administrator')).toBe(false)
    expect(isPermission('manage_roles')).toBe(true)
  })

  it('counts acting on people and on permissions as sensitive', () => {
    expect([...SENSITIVE].sort()).toEqual(['manage_members', 'manage_roles'])
  })

  it('lets every member write, call agents in channels and in DMs, and create channels, as on a Tucano today', () => {
    expect(MEMBER_DEFAULTS).toEqual(['post', 'talk_to_agents', 'dm_agents', 'create_channels'])
    expect(MEMBER_DEFAULTS.some((p) => SENSITIVE.includes(p))).toBe(false)
  })

  it('has the migration hold the same permissions and member defaults as the code', () => {
    const lists = [...read('0087_agent_computers.sql').matchAll(/ARRAY\[([^\]]*)\]::text\[\]/g)].map((m) => m[1]!.split(',').map((x) => x.trim().replace(/'/g, '')))
    expect(lists).toEqual([[...PERMISSIONS], PERMISSIONS.filter((p) => !SENSITIVE.includes(p))])
    const seeded = /VALUES \('\{([^}]*)\}'/.exec(read('0005_roles_and_administration.sql'))![1]!.split(',')
    expect(seeded).toEqual([...MEMBER_DEFAULTS])
  })
})

describe('giving permissions', () => {
  it('lets the owner give anything', () => {
    expect(grantRefusal(owner, [...PERMISSIONS])).toBeUndefined()
  })

  it('keeps sensitive permissions for the owner to give or take', () => {
    expect(grantRefusal(admin, ['manage_members'])).toBe('owner-only')
    expect(grantRefusal(manager, ['manage_roles'])).toBe('owner-only')
  })

  it('never lets anyone give what they cannot do themselves', () => {
    expect(grantRefusal(manager, ['manage_agents'])).toBe('not-allowed')
    expect(grantRefusal(manager, ['invite_members', 'create_channels', 'dm_agents'])).toBeUndefined()
    expect(grantRefusal(admin, ['manage_agents', 'create_channels'])).toBeUndefined()
  })
})

describe('acting on a person', () => {
  it('never touches the owner, nor oneself', () => {
    expect(targetRefusal(owner, owner, 'manage_members')).toBe('self')
    expect(targetRefusal(admin, owner, 'manage_members')).toBe('owner-target')
    expect(targetRefusal(manager, manager, 'manage_members')).toBe('self')
  })

  it('needs the permission the change asks for', () => {
    expect(targetRefusal(inviter, member, 'manage_members')).toBe('not-allowed')
    expect(targetRefusal(manager, member, 'manage_members')).toBeUndefined()
    expect(targetRefusal(admin, member, 'manage_roles')).toBeUndefined()
  })

  it('leaves admins, and members who hold a sensitive permission, to the owner', () => {
    expect(targetRefusal(admin, other, 'manage_members')).toBe('owner-only')
    expect(targetRefusal(admin, manager, 'manage_members')).toBe('owner-only')
    expect(targetRefusal(owner, admin, 'manage_members')).toBeUndefined()
    expect(targetRefusal(owner, manager, 'manage_roles')).toBeUndefined()
  })

  it('finds no one where there is no one', () => {
    expect(targetRefusal(owner, undefined, 'manage_members')).toBe('not-found')
  })
})
