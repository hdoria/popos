import { type Agent, type Conversation, type JSON, Decodable, keyed, listOf } from './Models'
import { Pairing } from './Pairing'

// Inviting someone (src/server/postgres-people.ts): who may, what an invite carries, and the invites
// no one used yet. The server decides again on every call; this is what the screens offer.
// The code of an invite is only in the answer that made it (NewInvite): never in the list, a log or this phone.

export type InviteRole = 'member' | 'admin'

/** How much of each field the server's page takes (PeopleRoles.tsx). */
export const INVITE_LIMITS = { name: 60, about: 200, email: 254 } as const

/** What this person may do about invites (src/shared/people-view.ts), from `myAccess`. */
export class InviteRights {
  /** owner | admin | member */
  readonly role: string
  readonly permissions: readonly string[]
  /** What they see is cut down (Person.limited): they make no invite. */
  readonly limited: boolean

  constructor(f: { role: string; permissions?: readonly string[]; limited?: boolean }) {
    this.role = f.role
    this.permissions = f.permissions ?? []
    this.limited = f.limited ?? false
  }

  static decode(json: JSON): InviteRights {
    const c = keyed(json)
    return new InviteRights({ role: c.need('role', Decodable.string), permissions: c.strs('permissions') })
  }

  within(limited: boolean): InviteRights {
    return new InviteRights({ ...this, limited })
  }

  /** Sees the open invites. */
  get reads(): boolean {
    return this.permissions.includes('invite_members')
  }

  /** Makes one, or another link for one. */
  get issues(): boolean {
    return this.reads && !this.limited
  }

  /** Says what a member's invite lets them see. */
  get scopes(): boolean {
    return this.role === 'owner' || this.role === 'admin'
  }

  /** The roles they may invite to: an administrator's is the owner's alone. */
  get roles(): readonly InviteRole[] {
    return this.role === 'owner' ? ['member', 'admin'] : ['member']
  }

  /** May take this one back. */
  handles(i: OpenInvite): boolean {
    return this.reads && this.roles.includes(i.role)
  }

  renews(i: OpenInvite): boolean {
    return this.issues && this.handles(i) && i.canRenew
  }
}

/** The email with an invite: on its way, taken by the mail server, or not sent. */
export type InviteMail = 'waiting' | 'sent' | 'failed'

function mailOf(v: string | null): InviteMail | null {
  return v === 'waiting' || v === 'sent' || v === 'failed' ? v : null
}

/** An invite no one used or took back yet (PendingInvite, src/shared/administration.ts). */
export class OpenInvite {
  private constructor(
    readonly id: string,
    readonly role: InviteRole,
    readonly name: string | null,
    readonly email: string | null,
    /** Null when this server wasn't asked to email it. */
    readonly mail: InviteMail | null,
    readonly about: string,
    readonly createdBy: string,
    readonly createdAt: number,
    readonly expiresAt: number,
    readonly expired: boolean,
    /** The names of the teams it puts whoever accepts it in. */
    readonly teams: readonly string[],
    readonly canRenew: boolean,
  ) {}

  static decode(json: JSON): OpenInvite {
    const c = keyed(json)
    return new OpenInvite(
      c.need('id', Decodable.string),
      c.str('role') === 'admin' ? 'admin' : 'member',
      c.str('name'),
      c.str('email'),
      mailOf(c.str('mail')),
      c.str('about', ''),
      c.str('createdBy', ''),
      c.dbl('createdAt', 0),
      c.dbl('expiresAt', 0),
      c.bool('expired', false),
      c.strs('teams'),
      c.bool('canRenew', true),
    )
  }

  static list: Decodable<OpenInvite[]> = (json) => listOf(OpenInvite)(json)
}

/** An invite just made or renewed: the only time its code comes. */
export class NewInvite {
  readonly code!: string
  readonly mail: InviteMail | null

  private constructor(code: string, mail: InviteMail | null) {
    // Out of what a log or JSON.stringify writes.
    Object.defineProperty(this, 'code', { value: code, enumerable: false })
    this.mail = mail
  }

  static decode(json: JSON): NewInvite {
    const c = keyed(json)
    return new NewInvite(c.need('code', Decodable.string), mailOf(c.str('mail')))
  }
}

/** The invites with something on its way (another link, or taking them back): each held on its own, so nothing is asked twice. */
export class InviteHolds {
  private readonly ids = new Set<string>()

  has(id: string): boolean {
    return this.ids.has(id)
  }

  /** False when it is held already: whoever asked waits. */
  take(id: string): boolean {
    if (this.ids.has(id)) return false
    this.ids.add(id)
    return true
  }

  /** What was asked didn't go through. */
  release(id: string): void {
    this.ids.delete(id)
  }

  /** The list was read again: one no longer there was taken back, or has another id now. */
  settle(open: readonly OpenInvite[]): void {
    for (const id of [...this.ids]) if (!open.some((i) => i.id === id)) this.ids.delete(id)
  }
}

/** A team an invite can put someone in (src/shared/teams.ts TeamView). */
export class InviteTeam {
  private constructor(
    readonly id: string,
    readonly name: string,
    /** What the reader may do there: edit | people | read */
    readonly right: string,
    /** Its people see something because of it. */
    readonly gives: boolean,
  ) {}

  static decode(json: JSON): InviteTeam {
    const c = keyed(json)
    return new InviteTeam(c.need('id', Decodable.string), c.str('name', ''), c.str('right', 'read'), c.strs('agents').length + c.strs('channels').length > 0)
  }

  static list: Decodable<InviteTeam[]> = (json) => listOf(InviteTeam)(json)

  /** Those the reader may add people to. */
  static offered(teams: readonly InviteTeam[]): InviteTeam[] {
    return teams.filter((x) => x.right === 'edit' || x.right === 'people')
  }
}

export interface InviteChoices {
  readonly agents: readonly Agent[]
  readonly channels: readonly Conversation[]
}

/** What a member can be given one by one: released agents and channels open to the whole team. */
export function pickable(agents: readonly Agent[], conversations: readonly Conversation[]): InviteChoices {
  return {
    agents: agents.filter((a) => a.isTeam && a.raw.testing !== true),
    channels: conversations.filter((c) => c.isChannel && c.open),
  }
}

interface DraftFields {
  readonly role: InviteRole
  readonly name: string
  readonly about: string
  readonly email: string
  /** Every agent and open channel, instead of the ones picked. */
  readonly seesAll: boolean
  readonly agents: readonly string[]
  readonly channels: readonly string[]
  readonly teams: readonly string[]
}

/** An invite being written. */
export class InviteDraft implements DraftFields {
  readonly role: InviteRole
  readonly name: string
  readonly about: string
  readonly email: string
  readonly seesAll: boolean
  readonly agents: readonly string[]
  readonly channels: readonly string[]
  readonly teams: readonly string[]

  constructor(f: Partial<DraftFields> = {}) {
    this.role = f.role ?? 'member'
    this.name = f.name ?? ''
    this.about = f.about ?? ''
    this.email = f.email ?? ''
    this.seesAll = f.seesAll ?? false
    this.agents = f.agents ?? []
    this.channels = f.channels ?? []
    this.teams = f.teams ?? []
  }

  copy(p: Partial<DraftFields>): InviteDraft {
    return new InviteDraft({ ...this, ...p })
  }

  flip(kind: 'agents' | 'channels' | 'teams', id: string): InviteDraft {
    const now = this[kind]
    return this.copy({ [kind]: now.includes(id) ? now.filter((x) => x !== id) : [...now, id] })
  }

  get dirty(): boolean {
    return [this.name, this.about, this.email].some((x) => x.trim().length > 0) || this.agents.length + this.channels.length + this.teams.length > 0
  }

  /** Something picked is no longer there to give: to look at again, never dropped in silence. */
  stale(here: InviteChoices): boolean {
    if (this.role !== 'member' || this.seesAll) return false
    return this.agents.some((id) => !here.agents.some((a) => a.id === id)) || this.channels.some((id) => !here.channels.some((c) => c.id === id))
  }

  /** `scopes`: whoever invites may say what a member sees (InviteRights.scopes). Then it always goes: without it, the invite would open everything. */
  params(scopes: boolean): Record<string, JSON> {
    const p: Record<string, JSON> = { role: this.role }
    for (const k of ['name', 'about', 'email'] as const) {
      const v = this[k].trim()
      if (v.length > 0) p[k] = v
    }
    if (this.role !== 'member') return p
    if (scopes) {
      p.access = this.seesAll
        ? { mode: 'all', sectors: [], agents: [], channels: [] }
        : { mode: 'picked', sectors: [], agents: [...this.agents], channels: [...this.channels] }
    }
    if (this.teams.length > 0) p.teams = [...this.teams]
    return p
  }
}

/** The link of an invite, as the page makes it (store.ts inviteLink), or null when the join (Pairing) wouldn't read it. */
export function inviteLink(origin: string, code: string): string | null {
  const link = `${origin}/?invite=${encodeURIComponent(code)}`
  return Pairing.parse(link)?.invite === code ? link : null
}
