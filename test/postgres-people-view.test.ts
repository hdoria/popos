// What the people screen on PostgreSQL shows each reader and offers them (src/shared/people-view.ts), without a
// database: everyone reads who is here and their base role, and their own roles and permissions; only whoever
// oversees people or roles reads everyone else's. What a page offers follows the reader's permissions as they are
// now, never their base role alone, and the server decides again on every change.
import { describe, expect, it } from 'vitest'
import { type AccessView, MEMBER_DEFAULTS, PERMISSIONS, type PersonAdmin, type RoleView } from '../src/shared/administration'
import { abilities, isTheme, mayAct, mayChangeBaseRole, oversees, readableBy } from '../src/shared/people-view'

const all = [...PERMISSIONS]
const recruiting: RoleView = { id: 'r1', name: 'Recrutamento', permissions: ['invite_members'], holders: ['m'], createdAt: 1, updatedAt: 1 }
const managing: RoleView = { id: 'r2', name: 'Gestão', permissions: ['manage_members', 'manage_roles'], holders: ['g'], createdAt: 1, updatedAt: 1 }
const people: PersonAdmin[] = [
  { id: 'o', name: 'Ana', role: 'owner', roles: [], permissions: all },
  { id: 'a', name: 'Bia', role: 'admin', roles: [], permissions: all },
  { id: 'm', name: 'Caio', role: 'member', roles: ['r1'], permissions: [...MEMBER_DEFAULTS, 'invite_members'] },
  { id: 'g', name: 'Davi', role: 'member', roles: ['r2'], permissions: [...MEMBER_DEFAULTS, 'manage_members', 'manage_roles'] },
  { id: 'p', name: 'Eva', role: 'member', roles: [], permissions: [...MEMBER_DEFAULTS] }
]
const suspended: PersonAdmin[] = [{ id: 's', name: 'Fabi Suspensa', role: 'member', roles: ['r1'], permissions: [...MEMBER_DEFAULTS] }]
const everything = { people, suspended, roles: [managing, recruiting], members: [...MEMBER_DEFAULTS] }
const accessOf = (id: string): AccessView => {
  const p = people.find((x) => x.id === id)!
  return { id, role: p.role, roles: everything.roles.filter((r) => p.roles.includes(r.id)).map((r) => ({ id: r.id, name: r.name })), permissions: p.permissions }
}

describe('what each reader sees of the people', () => {
  it('gives whoever oversees people or roles everyone, with their roles and permissions', () => {
    expect(oversees(accessOf('o'))).toBe(true)
    expect(oversees(accessOf('g'))).toBe(true)
    expect(oversees(accessOf('m'))).toBe(false)
    expect(readableBy(accessOf('a'), everything)).toEqual(everything)
    expect(readableBy(accessOf('g'), everything)).toEqual(everything)
  })

  it('gives anyone else names and base roles, and only their own roles and permissions', () => {
    const seen = readableBy(accessOf('m'), everything)
    expect(seen.people.map((p) => [p.id, p.name, p.role])).toEqual(people.map((p) => [p.id, p.name, p.role]))
    for (const p of seen.people.filter((x) => x.id !== 'm')) {
      expect(p, p.id).not.toHaveProperty('permissions')
      expect(p, p.id).not.toHaveProperty('roles')
    }
    expect(seen.people.find((p) => p.id === 'm')).toEqual(people.find((p) => p.id === 'm'))
    // Their own role, without who else holds it; no other role.
    expect(seen.roles).toEqual([{ ...recruiting, holders: ['m'] }])
    expect(seen.members).toEqual([...MEMBER_DEFAULTS])
    // Nor that anyone is suspended.
    expect(seen).not.toHaveProperty('suspended')
    expect(JSON.stringify(readableBy(accessOf('p'), everything))).not.toMatch(/manage_members|Gestão|Recrutamento/)
  })
})

describe('what a page offers its reader', () => {
  it('offers invites to whoever holds invite_members, and invites for admins only to the owner', () => {
    expect(abilities(accessOf('o'))).toMatchObject({ invite: true, inviteAdmins: true, editRoles: true, editDefaults: true })
    expect(abilities(accessOf('a'))).toMatchObject({ invite: true, inviteAdmins: false, editRoles: true, editDefaults: false })
    // A member whose custom role gives invite_members invites, though their base role is member.
    expect(abilities(accessOf('m'))).toMatchObject({ invite: true, inviteAdmins: false, editRoles: false, editDefaults: false })
    expect(abilities(accessOf('p'))).toMatchObject({ invite: false, inviteAdmins: false, editRoles: false, editDefaults: false })
  })

  it('lets a role give only what its maker may give: the owner anything, anyone else what they hold that is not sensitive', () => {
    expect(abilities(accessOf('o')).grantable).toEqual(all)
    expect(abilities(accessOf('a')).grantable).toEqual(all.filter((p) => p !== 'manage_members' && p !== 'manage_roles'))
    expect(abilities(accessOf('g')).grantable).toEqual([...MEMBER_DEFAULTS])
    expect(abilities(accessOf('p')).grantable).toEqual([])
  })

  it('acts on someone only with the permission, never on oneself or the owner, and on the privileged only as the owner', () => {
    const target = (id: string): PersonAdmin => people.find((p) => p.id === id)!
    expect(mayAct(accessOf('o'), target('a'), 'manage_members')).toBe(true)
    expect(mayAct(accessOf('a'), target('a'), 'manage_members')).toBe(false)
    expect(mayAct(accessOf('a'), target('o'), 'manage_members')).toBe(false)
    expect(mayAct(accessOf('a'), target('p'), 'manage_members')).toBe(true)
    // A member who manages roles is privileged: only the owner acts on them.
    expect(mayAct(accessOf('a'), target('g'), 'manage_roles')).toBe(false)
    expect(mayAct(accessOf('g'), target('p'), 'manage_roles')).toBe(true)
    expect(mayAct(accessOf('m'), target('p'), 'manage_members')).toBe(false)
    // Someone whose permissions the reader can't see is not acted on.
    expect(mayAct(accessOf('g'), { id: 'p', name: 'Eva', role: 'member' }, 'manage_roles')).toBe(false)
  })

  it('changes a base role only as the owner, and never the owner’s', () => {
    const target = (id: string): PersonAdmin => people.find((p) => p.id === id)!
    expect(mayChangeBaseRole(accessOf('o'), target('a'))).toBe(true)
    expect(mayChangeBaseRole(accessOf('o'), target('p'))).toBe(true)
    expect(mayChangeBaseRole(accessOf('o'), target('o'))).toBe(false)
    expect(mayChangeBaseRole(accessOf('a'), target('p'))).toBe(false)
    expect(mayChangeBaseRole(accessOf('g'), target('p'))).toBe(false)
  })

  it('takes only the three themes', () => {
    expect(['system', 'light', 'dark'].every(isTheme)).toBe(true)
    expect(isTheme('sepia')).toBe(false)
    expect(isTheme(undefined)).toBe(false)
  })
})
