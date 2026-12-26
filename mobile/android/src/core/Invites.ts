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

  /** Could still make this one: when they can't, the server takes it back (inviteRefusal, src/core/postgres/administration.ts). */
  keeps(s: InviteSummary): boolean {
    return this.issues && this.roles.includes(s.role) && (this.scopes || s.sees !== 'picked')
  }

  /** May take this one back. */
  handles(i: OpenInvite): boolean {
    return this.reads && this.roles.includes(i.role)
  }

  renews(i: OpenInvite): boolean {
    return this.issues && this.handles(i) && i.canRenew
  }
}

/** The email with an invite: on its way, taken by the mail server, or not known to be. */
export type InviteMail = 'waiting' | 'sent' | 'failed'

function mailOf(v: string | null): InviteMail | null {
  return v === 'waiting' || v === 'sent' || v === 'failed' ? v : null
}

/** What an invite says, to check before its link goes. */
export interface InviteSummary {
  readonly role: InviteRole
  readonly about: string
  /** What was chosen for them to see; null when it wasn't asked. */
  readonly sees: 'all' | 'picked' | null
  /** The names of the teams they come in with. */
  readonly teams: readonly string[]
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

  /** What tells it from the others: whom it is for, or null when it says nothing of them. */
  get whom(): string | null {
    return this.name?.trim() || this.about.trim() || this.email?.trim() || null
  }

  get summary(): InviteSummary {
    return { role: this.role, about: this.about.trim(), sees: null, teams: this.teams }
  }

  static list: Decodable<OpenInvite[]> = (json) => listOf(OpenInvite)(json)
}

/** An invite just made or renewed: the only time its code comes. */
export class NewInvite {
  readonly code!: string

  private constructor(
    /** What the list calls it; null from a server that doesn't say. */
    readonly id: string | null,
    code: string,
    readonly mail: InviteMail | null,
  ) {
    // Out of what a log or JSON.stringify writes.
    Object.defineProperty(this, 'code', { value: code, enumerable: false })
  }

  static decode(json: JSON): NewInvite {
    const c = keyed(json)
    return new NewInvite(c.str('id'), c.need('code', Decodable.string), mailOf(c.str('mail')))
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
  readonly teams: readonly InviteTeam[]
}

/** What a member can be given one by one: released agents and channels open to the whole team; and the teams on offer. */
export function pickable(agents: readonly Agent[], conversations: readonly Conversation[], teams: readonly InviteTeam[]): InviteChoices {
  return {
    agents: agents.filter((a) => a.isTeam && a.raw.testing !== true),
    channels: conversations.filter((c) => c.isChannel && !c.closed && !c.pair && !c.archived),
    teams,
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
    if (this.role !== 'member' || this.seesAll) return true
    return [this.name, this.about, this.email].some((x) => x.trim().length > 0) || this.agents.length + this.channels.length + this.teams.length > 0
  }

  /** Something picked is no longer there to give: to look at again, never dropped in silence. */
  stale(here: InviteChoices): boolean {
    if (this.role !== 'member' || this.seesAll) return false
    return this.agents.some((id) => !here.agents.some((a) => a.id === id)) || this.channels.some((id) => !here.channels.some((c) => c.id === id))
  }

  /** What the person sees is said: by whoever may, of a member. */
  asksAccess(rights: InviteRights): boolean {
    return this.role === 'member' && rights.scopes
  }

  summary(rights: InviteRights, teams: readonly InviteTeam[]): InviteSummary {
    return {
      role: this.role,
      about: this.about.trim(),
      sees: this.asksAccess(rights) ? (this.seesAll ? 'all' : 'picked') : null,
      teams: this.role === 'member' ? teams.filter((x) => this.teams.includes(x.id)).map((x) => x.name) : [],
    }
  }

  /** What goes up. The access always does when it is asked: without it, the invite would open everything. */
  params(rights: InviteRights): Record<string, JSON> {
    const p: Record<string, JSON> = { role: this.role }
    for (const k of ['name', 'about', 'email'] as const) {
      const v = this[k].trim()
      if (v.length > 0) p[k] = v
    }
    if (this.role !== 'member') return p
    if (this.asksAccess(rights)) {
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
