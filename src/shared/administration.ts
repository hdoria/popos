// What people may do in an installation beyond its base roles (docs/postgres-administration.md): the permissions a
// custom role combines, what each person holds, and who may give or take them. The PostgreSQL store
// (src/core/postgres/administration.ts) applies these rules to what it reads in each transaction; a page may use them
// to hide what its person can't do, never to decide.
//
// No permission opens a conversation: a closed channel, a conversation between two people and a DM stay their
// people's alone, whatever anyone's role.
import type { Role } from './types'

// In the order screens list them.
// Chat first: writing in conversations, calling agents in a channel, writing to an agent in a DM, creating channels,
// having agents run code on a computer (docs/agent-computers.md); then administration.
export const PERMISSIONS = ['post', 'talk_to_agents', 'dm_agents', 'create_channels', 'use_computers', 'invite_members', 'manage_agents', 'manage_members', 'manage_roles'] as const
export type Permission = (typeof PERMISSIONS)[number]

// Acting on people or on what others may do: only the owner gives or takes these, and only the owner acts on someone
// who holds one (or is an admin, who holds them all).
export const SENSITIVE: readonly Permission[] = ['manage_members', 'manage_roles']

// What every member holds in a new installation, as any member of a Tucano may today: writing, calling agents in
// channels and in DMs, creating channels. Only the owner changes it, and never to a sensitive permission.
export const MEMBER_DEFAULTS: readonly Permission[] = ['post', 'talk_to_agents', 'dm_agents', 'create_channels']

export const MAX_ROLES = 50
export const MAX_ROLE_NAME = 40
export const MAX_PENDING_INVITES = 100

export const isPermission = (v: unknown): v is Permission => typeof v === 'string' && (PERMISSIONS as readonly string[]).includes(v)
export const isSensitive = (p: Permission): boolean => SENSITIVE.includes(p)

// A person as the rules read them: their base role and everything they may do now.
export interface Holder {
  id: string
  role: Role
  permissions: readonly Permission[]
}

// What a person may do: the owner and admins everything; a member what every member holds and each of their roles
// gives. A stored key this code no longer lists gives nothing.
export function permissionsFor(role: Role, roles: readonly (readonly string[])[], members: readonly string[]): Permission[] {
  if (role === 'owner' || role === 'admin') return [...PERMISSIONS]
  const held = new Set([...members, ...roles.flat()])
  return PERMISSIONS.filter((p) => held.has(p))
}

// Someone only the owner acts on: an admin, or a member holding a sensitive permission.
export const privileged = (h: Holder): boolean => h.role !== 'member' || h.permissions.some(isSensitive)

export type RefusalCode =
  | 'not-allowed' // the actor lacks the permission, or is no longer here
  | 'owner-only' // only the owner may do this
  | 'self' // no one changes their own role, roles, name or access here
  | 'owner-target' // no one changes the owner
  | 'not-found' // no such person, role or open invite
  | 'invalid' // what was asked makes no sense (an unknown permission, roles for an admin…)
  | 'name-taken'
  | 'name-long'
  // Not an address people can sign in with.
  | 'email-invalid'
  // Someone here signs in with it already.
  | 'email-taken'
  | 'limit'
  | 'changed' // what was edited changed since whoever edits it read it

export class AdministrationRefusal extends Error {
  override name = 'AdministrationRefusal'
  constructor(
    readonly code: RefusalCode,
    message: string
  ) {
    super(message)
  }
}

// Whether `actor` may give or take these permissions: the owner anything; anyone else only what they hold
// themselves, never a sensitive one.
export function grantRefusal(actor: Holder, permissions: readonly Permission[]): RefusalCode | undefined {
  if (actor.role === 'owner') return undefined
  if (permissions.some(isSensitive)) return 'owner-only'
  if (permissions.some((p) => !actor.permissions.includes(p))) return 'not-allowed'
  return undefined
}

// Whether `actor` may change `target` with the permission `need`: never oneself or the owner, and someone privileged
// only by the owner.
export function targetRefusal(actor: Holder, target: Holder | undefined, need: Permission): RefusalCode | undefined {
  if (!target) return 'not-found'
  if (target.id === actor.id) return 'self'
  if (target.role === 'owner') return 'owner-target'
  if (!actor.permissions.includes(need)) return 'not-allowed'
  if (actor.role !== 'owner' && privileged(target)) return 'owner-only'
  return undefined
}

// Whether `actor` may open a suspended account again. It hands them a link that signs in as that person, which is more
// than managing members gives: only the owner and admins, each over the people they may act on.
export function reactivationRefusal(actor: Holder, target: Holder | undefined): RefusalCode | undefined {
  return targetRefusal(actor, target, 'manage_members') ?? (actor.role === 'member' ? 'not-allowed' : undefined)
}

// A custom role, as everyone may read it.
export interface RoleView {
  id: string
  name: string
  permissions: Permission[]
  holders: string[] // the people who hold it now, by id
  createdAt: number
  updatedAt: number
}

// A person as the administration screen lists them.
export interface PersonAdmin {
  id: string
  name: string
  role: Role
  roles: string[] // their custom roles, by id
  permissions: Permission[]
}

// What a person may do and why: for the person themselves and for whoever checks them.
export interface AccessView {
  id: string
  role: Role
  roles: { id: string; name: string }[]
  permissions: Permission[]
}

// The email that takes an invite to whoever it is for: on its way, taken by the mail server, or not known to be. On the list
// 'failed' may have arrived, with only the mail server's answer lost. To whoever just made the invite, it never left: it was
// past a limit.
export type InviteMail = 'failed' | 'sent' | 'waiting'

// An invite no one used or took back yet. Never its code: only its hash, as its id.
export interface PendingInvite {
  id: string
  role: Exclude<Role, 'owner'>
  name?: string
  // Whoever reads it accepts the invite with a code.
  email?: string
  // Only when this server was asked to email it.
  mail?: InviteMail
  about: string
  createdBy: string
  createdAt: number
  expiresAt: number
  expired: boolean
  // The names of the teams it puts whoever accepts it in, for someone who may add people to all of them.
  teams?: string[]
  canRenew?: false
}

export const ACTIVITY_PAGE_SIZE = 50
export const AUDIT_KINDS = [
  'agent.created',
  'agent.updated',
  'agent.released',
  'agent.archived',
  'agent.restored',
  'agent.deleted',
  'agent.paused',
  'agent.resumed',
  'agent.proposal',
  'person.joined',
  'person.removed',
  'person.suspended',
  'person.reactivated',
  'person.left',
  'person.purged',
  'person.renamed',
  'person.email',
  'person.company_linked',
  'person.company_unlinked',
  'person.access',
  'person.role',
  'person.roles',
  'role.created',
  'role.updated',
  'role.deleted',
  'members.permissions',
  'invite.created',
  'invite.revoked',
  'invite.renewed',
  'team.created',
  'team.renamed',
  'team.deleted',
  'team.people',
  'team.managers',
  'team.grants',
  'ai.connected',
  'ai.replaced',
  'ai.checked',
  'ai.removed',
  'ai.default',
  'ai.limit',
  'ai.account_connected',
  'ai.account_signed_in',
  'ai.account_sign_in_undone',
  'ai.account_removed',
  'ai.account_audience',
  'ai.account_renamed',
  'connector.connected',
  'connector.reconnected',
  'connector.checked',
  'connector.renamed',
  'connector.removed',
  'connector.access',
  'connector.used',
  'connector.action',
  'destination.changed',
  'destination.refused',
  'web.read',
  'web.search',
  'web.key_connected',
  'web.key_replaced',
  'web.key_checked',
  'web.key_removed',
  'browser.created',
  'browser.changed',
  'browser.access',
  'browser.removed',
  'browser.taken',
  'computer.connected',
  'computer.removed',
  'computer.access',
  'computer.used',
  'company.connected',
  'company.disconnected'
] as const
export type AuditKind = (typeof AUDIT_KINDS)[number]

// What Documentos leaves in the team's log, with everything each entry says. Kept out of AUDIT_KINDS:
// whoever manages members reads those with their details, and may not see the folder a name here comes from.
export type DocumentActivity = { target: string } & (
  | { kind: 'document.folder_access'; detail: { name: string } } // the folder's path
  | { kind: 'document.to_personal'; detail: { folder: string } } // the file is private now: only where it was
  | { kind: 'document.deleted'; detail: { name: string; folder: string } }
)
// What a routine leaves there, a reminder's included: whether it is personal or a channel's. Never its name, request,
// agent, schedule or channel, which not every reader of the log may see.
export interface RoutineActivity {
  target: string
  kind: 'routine.created' | 'routine.updated' | 'routine.removed'
  detail: { scope: 'me' | 'channel' }
}
export const ACTIVITY_KINDS = [
  ...AUDIT_KINDS,
  'document.folder_access',
  'document.to_personal',
  'document.deleted',
  'routine.created',
  'routine.updated',
  'routine.removed'
] as const satisfies readonly (AuditKind | DocumentActivity['kind'] | RoutineActivity['kind'])[]

// Who did what to whom, and when: ids, roles and permissions, never names, codes or what anyone wrote.
export interface AuditEntry {
  id: string
  at: number
  actor?: string
  kind: AuditKind
  target: string
  detail?: Record<string, unknown>
}

// What the server does once a change committed (src/server/people.ts, personNotice): a removed person's streams and
// sign-ins end; a changed person's role and grants are read again.
export interface PersonNotice {
  type: 'person-removed' | 'person-changed'
  id: string
}
