// The people screen on PostgreSQL (#34): what each reader may read of who is here, and what a page offers them.
// Everyone reads the people and their base roles, and their own roles and permissions; only whoever oversees
// people or roles (manage_members, manage_roles: the owner and admins hold both) reads everyone else's. What a page
// offers follows the reader's permissions as the server last said them, never their base role alone. The server
// decides again on every change (src/core/postgres/administration.ts).
import { type AccessView, grantRefusal, type Holder, PERMISSIONS, type Permission, type PersonAdmin, reactivationRefusal, type RoleView, targetRefusal } from './administration'
import type { Role } from './types'

export const THEMES = ['system', 'light', 'dark'] as const
export type Theme = (typeof THEMES)[number]
export const isTheme = (v: unknown): v is Theme => typeof v === 'string' && (THEMES as readonly string[]).includes(v)

// Personal sidebar keys on the server. Archived starts closed, so its mark means open.
const PERSONAL_FOLDS = new Set(['section:channels', 'section:people-talks', 'section:agents', '+sector:archived'])
export const isPersonalFold = (key: string): boolean => PERSONAL_FOLDS.has(key)

// A person as a reader sees them: their roles and permissions only when the reader may read them.
export type PersonView = Pick<PersonAdmin, 'id' | 'name' | 'role'> & Partial<Pick<PersonAdmin, 'roles' | 'permissions'>>

export interface PeopleAndRoles {
  // The reader's own, from the same reading as the lists.
  access: AccessView
  people: PersonView[]
  suspended?: PersonAdmin[] // accounts without access until reactivated, only for whoever oversees
  roles: RoleView[] // every role for whoever oversees; for anyone else only their own, with no other holder
  members: Permission[] // what every member holds without a role
}

export const oversees = (a: Pick<Holder, 'permissions'>): boolean => a.permissions.includes('manage_members') || a.permissions.includes('manage_roles')

export function readableBy(reader: Pick<Holder, 'id' | 'permissions'>, all: { people: PersonAdmin[]; suspended?: PersonAdmin[]; roles: RoleView[]; members: Permission[] }): Omit<PeopleAndRoles, 'access'> {
  if (oversees(reader)) return { people: all.people, suspended: all.suspended ?? [], roles: all.roles, members: all.members }
  const own = all.people.find((p) => p.id === reader.id)
  return {
    people: all.people.map((p) => (p.id === reader.id ? p : { id: p.id, name: p.name, role: p.role })),
    roles: all.roles.filter((r) => own?.roles.includes(r.id)).map((r) => ({ ...r, holders: [reader.id] })),
    members: all.members
  }
}

// What a page offers its reader.
export interface Abilities {
  invite: boolean
  inviteAdmins: boolean
  editRoles: boolean
  grantable: Permission[] // what a role this reader makes or edits may give
  editDefaults: boolean
}

export function abilities(a: AccessView): Abilities {
  const roles = a.permissions.includes('manage_roles')
  return {
    invite: a.permissions.includes('invite_members'),
    inviteAdmins: a.role === 'owner',
    editRoles: roles,
    grantable: roles ? PERMISSIONS.filter((p) => !grantRefusal(a, [p])) : [],
    editDefaults: a.role === 'owner'
  }
}

// Whether the reader may act on this person with this permission: never on themselves or the owner, and on
// someone privileged only as the owner. Someone whose permissions the reader can't read is not acted on.
export function mayAct(a: AccessView, target: PersonView, need: 'manage_members' | 'manage_roles'): boolean {
  if (!target.permissions) return false
  return !targetRefusal(a, { id: target.id, role: target.role, permissions: target.permissions }, need)
}

export function mayReactivate(a: AccessView, target: PersonView): boolean {
  return !!target.permissions && !reactivationRefusal(a, { id: target.id, role: target.role, permissions: target.permissions })
}

export const mayChangeBaseRole = (a: AccessView, target: { id: string; role: Role }): boolean => a.role === 'owner' && target.role !== 'owner' && target.id !== a.id
