// The people of an installation whose data lives in PostgreSQL (docs/postgres-proof.md): making, taking back
// and accepting an invite, and the person a key opens, with the same rules and answers as People
// (src/core/people.ts), made asynchronous. Accepting an invite is one transaction: the invite is spent and
// the person, their preferences, their key and the activity entry are written together, or none of them is.
// Whoever listens hears of a join only after it committed.
//
// The owner of an installation on PostgreSQL is a person of it, as anyone else: activateOwner makes the first
// one, once, in an installation that has no one yet, with the general channel everyone reads, and deviceKey
// gives a person (the owner when none is named) a key for one more device, as a pairing code is spent.
//
// Not here yet, and refused rather than widened: invites that bring a removed person back or pick what the
// person sees (the schema has no agents to pick from). Nor renewing an invite, or the agents and settings an
// invite's page shows.
import { randomUUID } from 'node:crypto'
import type { Pool, PoolClient } from 'pg'
import { inLang, isLang, L, type Lang } from '../../shared/lang'
import type { Invite, InviteInfo, Person, PersonAccess, Role, Settings } from '../../shared/types'
import { cleanName, hashSecret, INVITE_DAYS, MAX_NAME, nameKey, nameLongError, nameTakenError, newInviteCode, newKey, personHandles } from '../people'
import { must } from '../policy-people'
import { historyLimit, openingFor, type Opening } from './opening'
import { transaction } from './transaction'

// How many people an invite's page lists, as on SQLite.
const INVITE_PAGE_LIST = 6
const KEY = /^p_[\w-]{43}$/
// Any fixed number, not the migrations' (src/core/postgres/migrations.ts): joins take turns on it to check that
// a name is free and then take it, so two people never get the same name under two invites.
export const NAME_LOCK = 7_318_043_211

// What listeners hear once a join committed: who came in and who invited them. Never a key or a code.
export interface PersonJoined {
  type: 'person-joined'
  person: Person
  invitedBy: string
}

export interface PostgresPeopleOptions {
  // Called after the join's commit, never for a join that did not commit. A listener that fails does not
  // undo the join: the person is in and still gets their key.
  notify?: (event: PersonJoined) => void | Promise<void>
  // The owner's view mode as the installation's settings hold it, where there is a store for them. On SQLite
  // the owner's mode is a setting and wins over the owner's preferences (Db.viewModeOf). This proof has no
  // settings store: unset, or answering nothing, the owner's mode is read from the owner's preferences, as
  // anyone else's is.
  ownerViewMode?: () => Settings['viewMode'] | Promise<Settings['viewMode']>
}

interface PersonRow {
  id: string
  name: string
  role: Role
  about: string
  access: PersonAccess | null
}

interface InviteRow {
  hash: string
  role: Exclude<Role, 'owner'>
  name: string | null
  about: string
  access: PersonAccess | null
  created_by: string
  created_at: string
  expires_at: string
}

// Why a join let no one in. Said in the page's language only at the end: the language is the process's, and
// only synchronous code may swap it (src/shared/lang.ts).
type Refusal = 'invalid' | 'noName' | 'nameLong' | 'nameTaken'
const REFUSALS: Record<Refusal, () => string> = {
  invalid: () => L('core.people.thatInviteIsNoLongerValid'),
  noName: () => L('core.people.tellUsYourName'),
  nameLong: nameLongError,
  nameTaken: nameTakenError
}

const toPerson = (r: PersonRow): Person => ({ id: r.id, name: r.name, role: r.role, about: r.about, ...(r.access ? { access: r.access } : {}) })

export class PostgresPeople {
  constructor(
    private readonly pool: Pool,
    private readonly options: PostgresPeopleOptions = {}
  ) {}

  // Everyone with access now (no one removed), oldest first.
  async people(): Promise<Person[]> {
    const { rows } = await this.pool.query<PersonRow>('SELECT id, name, role, about, access FROM people WHERE removed_at IS NULL ORDER BY created_at, name')
    return rows.map(toPerson)
  }

  // Someone with access now (not a removed person).
  async person(id: string): Promise<Person | undefined> {
    const { rows } = await this.pool.query<PersonRow>('SELECT id, name, role, about, access FROM people WHERE id = $1 AND removed_at IS NULL', [id])
    return rows[0] && toPerson(rows[0])
  }

  // The person a key opens, while they have access. Notes when the key was last used, as on SQLite.
  async authenticate(key: unknown, now = Date.now()): Promise<Person | undefined> {
    if (typeof key !== 'string' || !KEY.test(key)) return undefined
    const { rows } = await this.pool.query<PersonRow>(
      `UPDATE person_keys k SET last_seen = $2 FROM people p
        WHERE k.hash = $1 AND p.id = k.person_id AND p.removed_at IS NULL
        RETURNING p.id, p.name, p.role, p.about, p.access`,
      [hashSecret(key), now]
    )
    return rows[0] && toPerson(rows[0])
  }

  // Whether a key was a person's who was removed since (their browser is signed out, not guessing).
  async removedKey(key: unknown): Promise<boolean> {
    if (typeof key !== 'string' || !KEY.test(key)) return false
    const { rows } = await this.pool.query('SELECT 1 FROM person_keys k JOIN people p ON p.id = k.person_id WHERE k.hash = $1 AND p.removed_at IS NOT NULL', [hashSecret(key)])
    return rows.length > 0
  }

  // A key for one more device of this person (null or unset: the owner), as a pairing code is spent: someone
  // removed, or no one, gets none. The person is held until the key is written, so a removal waits for it and
  // then takes the key with everything else.
  async deviceKey(personId: unknown, label: unknown, now = Date.now()): Promise<{ person: Person; key: string } | undefined> {
    if (personId !== undefined && personId !== null && typeof personId !== 'string') return undefined
    const key = newKey()
    return transaction(this.pool, async (c) => {
      const { rows } =
        typeof personId === 'string'
          ? await c.query<PersonRow>('SELECT id, name, role, about, access FROM people WHERE id = $1 AND removed_at IS NULL FOR SHARE', [personId])
          : await c.query<PersonRow>("SELECT id, name, role, about, access FROM people WHERE role = 'owner' AND removed_at IS NULL FOR SHARE")
      const person = rows[0]
      if (!person) return undefined
      await c.query('INSERT INTO person_keys (hash, person_id, label, created_at) VALUES ($1, $2, $3, $4)', [hashSecret(key), person.id, typeof label === 'string' && label ? label.slice(0, 120) : 'aparelho', now])
      return { person: toPerson(person), key }
    })
  }

  // The first owner of an installation that has no one yet: a person with the owner's role and one key, made in
  // one transaction. `deliver` gets the key inside it, before the commit, and nothing commits if it throws: the
  // key is never kept anywhere else. An installation with anyone in it, removed people included (an owner, or
  // people restored from a copy), gets no owner this way, so one is never replaced and no restored key comes
  // back. Joins take turns on the same lock, and the one-owner index stands behind it.
  async activateOwner(name: unknown, deliver: (key: string) => void | Promise<void>, now = Date.now()): Promise<{ person: Person } | { error: string }> {
    const clean = typeof name === 'string' ? cleanName(name) : ''
    if (!clean) return { error: 'Give the owner a name' }
    if (clean.length > MAX_NAME) return { error: `Give the owner a name of up to ${MAX_NAME} characters` }
    const key = newKey()
    const out = await transaction<Person | string>(this.pool, async (c) => {
      await c.query('SELECT pg_advisory_xact_lock($1)', [NAME_LOCK])
      const { rows } = await c.query<{ n: number }>('SELECT count(*)::int AS n FROM people')
      if (rows[0]!.n > 0) return 'This installation already has people (an owner, someone removed, or people restored from a copy): its owner is activated only once, in an empty installation'
      const id = randomUUID()
      const person = (await c.query<PersonRow>("INSERT INTO people (id, name, role, created_at) VALUES ($1, $2, 'owner', $3) RETURNING id, name, role, about, access", [id, clean, now])).rows[0]!
      await c.query('INSERT INTO person_keys (hash, person_id, label, created_at) VALUES ($1, $2, $3, $4)', [hashSecret(key), id, 'owner activation', now])
      await firstChannel(c, now)
      await addActivity(c, { personId: id, kind: 'owner.activated', target: id, at: now })
      await deliver(key)
      return toPerson(person)
    })
    return typeof out === 'string' ? { error: out } : { person: out }
  }

  // An installation from the sign-in release can have an owner and no chat yet.
  async ensureFirstChannel(now = Date.now()): Promise<void> {
    await transaction(this.pool, async (c) => {
      await c.query('SELECT pg_advisory_xact_lock($1)', [NAME_LOCK])
      await firstChannel(c, now)
    })
  }

  // The history limit: when the installation's first invite was made (src/core/postgres/opening.ts).
  historyLimit(): Promise<number> {
    return historyLimit(this.pool)
  }

  // A new invite for an admin or a member, made by an admin (an admin's only by the owner). Shown once: only
  // its hash is kept.
  async createInvite(by: Person, p: { role: Exclude<Role, 'owner'>; about?: string; name?: string; restore?: string; access?: PersonAccess }, now = Date.now()): Promise<{ code: string; expiresAt: number }> {
    must(by, { kind: 'admin' })
    if (p.role !== 'admin' && p.role !== 'member') throw new Error(L('core.people.pickAdminOrMember'))
    // An invite that would see less, or bring someone back, is not one that sees everything: refused until
    // this store can keep it as it was asked.
    if (p.restore !== undefined) throw new Error('Invites that bring a removed person back are not supported on PostgreSQL yet')
    if (p.access !== undefined && p.access?.mode !== 'all') throw new Error('Invites that pick what the person sees are not supported on PostgreSQL yet')
    if (p.role === 'admin') must(by, { kind: 'owner' })
    const name = cleanName(typeof p.name === 'string' ? p.name : '')
    if (name.length > MAX_NAME) throw new Error(nameLongError())
    if (name && (await nameTaken(this.pool, name))) throw new Error(nameTakenError())
    const code = newInviteCode()
    const hash = hashSecret(code)
    const expiresAt = now + INVITE_DAYS * 86_400_000
    await transaction(this.pool, async (c) => {
      await c.query('INSERT INTO invites (hash, role, name, about, created_by, created_at, expires_at) VALUES ($1, $2, $3, $4, $5, $6, $7)', [hash, p.role, name || null, (p.about ?? '').trim().slice(0, 500), by.id, now, expiresAt])
      await addActivity(c, { personId: by.id, kind: 'invite.created', target: hash, detail: { role: p.role }, at: now })
    })
    return { code, expiresAt }
  }

  // Taking an invite back (by its id, the code's hash): an admin's invite is the owner's to take back. One
  // already used or taken back stays as it is.
  async revokeInvite(by: Person, id: string, now = Date.now()): Promise<void> {
    must(by, { kind: 'admin' })
    await transaction(this.pool, async (c) => {
      const { rows } = await c.query<{ role: Role }>('SELECT role FROM invites WHERE hash = $1 FOR UPDATE', [id])
      if (rows[0]?.role === 'admin') must(by, { kind: 'owner' })
      const done = await c.query('UPDATE invites SET revoked_at = $2 WHERE hash = $1 AND used_at IS NULL AND revoked_at IS NULL', [id, now])
      if (done.rowCount) await addActivity(c, { personId: by.id, kind: 'invite.revoked', target: id, at: now })
    })
  }

  // Whether an invite's code still lets someone in: it exists, unused, not taken back, within its week.
  async inviteOpen(code: unknown, now = Date.now()): Promise<boolean> {
    return !!(await this.openInvite(code, now))
  }

  // What an invite's page shows before anyone comes in: nothing for a code that doesn't let anyone in now (a
  // made-up one learns nothing). For one that does: who invited and whom for, and the people already here.
  async inviteInfo(code: unknown, now = Date.now()): Promise<InviteInfo> {
    const invite = await this.openInvite(code, now)
    if (!invite) return {}
    const { rows } = await this.pool.query<{ name: string; role: Role; by: boolean }>(
      'SELECT name, role, id = $1 AS by FROM people WHERE removed_at IS NULL ORDER BY created_at, name',
      [invite.created_by]
    )
    // Named only while still here; how they see the chat counts even after they were removed, as on SQLite.
    const by = rows.find((r) => r.by)?.name
    const leve = (await this.viewModeOf(this.pool, invite.created_by)) === 'leve'
    return {
      ...(by ? { by } : {}),
      ...(invite.name ? { name: invite.name } : {}),
      ...(invite.about ? { about: invite.about } : {}),
      role: invite.role,
      access: 'all',
      people: rows.slice(0, INVITE_PAGE_LIST).map((r) => ({ name: r.name, role: r.role })),
      agents: [],
      ...(leve ? { leve: true } : {})
    }
  }

  // An invite's code and a name: the person comes in with a key of their own, shown once. A code that's
  // wrong, used, taken back or past its week gets no one in, and a name already someone's leaves the code
  // good for another try. `about`: what they do in their own words; unset, the invite's. `lang`: the
  // language the page was read in, theirs from now on, and the one a refusal is said in.
  async join(code: unknown, name: unknown, now = Date.now(), more: { about?: unknown; lang?: unknown } = {}): Promise<{ person: Person; key: string; invite: Invite } | { error: string }> {
    const lang: Lang | undefined = isLang(more.lang) ? more.lang : undefined
    const refuse = (why: Refusal): { error: string } => ({ error: lang ? inLang(lang, REFUSALS[why]) : REFUSALS[why]() })
    if (typeof code !== 'string' || !code) return refuse('invalid')
    const clean = typeof name === 'string' ? cleanName(name) : ''
    const key = newKey()
    const out = await transaction<{ person: Person; invite: Invite } | Refusal>(this.pool, async (c) => {
      // Locked until this transaction ends: a second join of the same code waits here, then finds it spent.
      const { rows } = await c.query<InviteRow>(
        `SELECT hash, role, name, about, access, created_by, created_at, expires_at FROM invites
          WHERE hash = $1 AND used_at IS NULL AND revoked_at IS NULL AND expires_at > $2 FOR UPDATE`,
        [hashSecret(code), now]
      )
      const invite = rows[0]
      if (!invite) return 'invalid'
      if (!clean) return 'noName'
      if (clean.length > MAX_NAME) return 'nameLong'
      await c.query('SELECT pg_advisory_xact_lock($1)', [NAME_LOCK])
      if (await nameTaken(c, clean)) return 'nameTaken'
      const about = typeof more.about === 'string' ? more.about.trim().slice(0, 500) : invite.about
      const by = (await c.query<{ name: string }>('SELECT name FROM people WHERE id = $1 AND removed_at IS NULL', [invite.created_by])).rows[0]
      const view = await this.viewModeOf(c, invite.created_by)
      // They start on the welcome, once, see the chat as whoever invited them does (Leve or Completo), in the
      // language they read the invite in, as on SQLite. The welcome names whoever invited them only while that
      // person is still here; their view mode counts even after they were removed.
      const prefs = {
        onboarding: { done: true, tour: { done: ['first'] }, guest: { ...(by ? { by: by.name, byId: invite.created_by } : {}), ...(about ? { about } : {}), at: now } },
        ...(view === 'leve' ? { viewMode: view } : {}),
        ...(lang ? { language: lang } : {})
      }
      const id = randomUUID()
      const person = (
        await c.query<PersonRow>(
          'INSERT INTO people (id, name, role, about, prefs, access, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id, name, role, about, access',
          [id, clean, invite.role, about, prefs, invite.access, now]
        )
      ).rows[0]!
      const spent = await c.query('UPDATE invites SET used_at = $2, used_by = $3 WHERE hash = $1 AND used_at IS NULL', [invite.hash, now, id])
      if (spent.rowCount !== 1) return 'invalid'
      await c.query('INSERT INTO person_keys (hash, person_id, label, created_at) VALUES ($1, $2, $3, $4)', [hashSecret(key), id, 'convite', now])
      await addActivity(c, { personId: id, kind: 'person.joined', target: id, detail: { role: invite.role, invitedBy: invite.created_by }, at: now })
      return {
        person: toPerson(person),
        invite: {
          id: invite.hash,
          role: invite.role,
          about: invite.about,
          ...(invite.name ? { name: invite.name } : {}),
          ...(invite.access ? { access: invite.access } : {}),
          createdBy: invite.created_by,
          createdAt: Number(invite.created_at),
          expiresAt: Number(invite.expires_at),
          usedAt: now,
          usedBy: id
        }
      }
    })
    if (typeof out === 'string') return refuse(out)
    // Committed: only now may anyone hear of it.
    try {
      await this.options.notify?.({ type: 'person-joined', person: out.person, invitedBy: out.invite.createdBy })
    } catch {
      // The join stands, and the person still needs the key it gave them.
    }
    return { ...out, key }
  }

  // What this person's chat opens with: who they are, the people, and the conversations and messages they
  // may read (openingFor, src/core/postgres/opening.ts). Only the id is taken from `person`: their role and
  // access are read again, and someone removed gets an error.
  snapshot(person: Pick<Person, 'id'>): Promise<Opening> {
    return openingFor(this.pool, person)
  }

  // How a person sees the chat, Leve or Completo, as Db.viewModeOf reads it: for the owner, the installation's
  // setting when there is one (ownerViewMode), else their preferences; for anyone else, their preferences,
  // even once they were removed.
  private async viewModeOf(db: Pool | PoolClient, id: string): Promise<Settings['viewMode']> {
    const row = (await db.query<{ role: Role; prefs: { viewMode?: unknown } }>('SELECT role, prefs FROM people WHERE id = $1', [id])).rows[0]
    if (!row) return undefined
    const setting = row.role === 'owner' ? await this.options.ownerViewMode?.() : undefined
    const mode = setting ?? row.prefs.viewMode
    return mode === 'leve' || mode === 'completo' ? mode : undefined
  }

  private async openInvite(code: unknown, now: number): Promise<InviteRow | undefined> {
    if (typeof code !== 'string' || !code) return undefined
    const { rows } = await this.pool.query<InviteRow>(
      `SELECT hash, role, name, about, access, created_by, created_at, expires_at FROM invites
        WHERE hash = $1 AND used_at IS NULL AND revoked_at IS NULL AND expires_at > $2`,
      [hashSecret(code), now]
    )
    return rows[0]
  }
}

// Whether this name would read as someone else's here: a person, or one removed who may come back.
// Called under NAME_LOCK. Never add a public channel to an existing chat or reopen a closed one.
async function firstChannel(c: PoolClient, now: number): Promise<void> {
  await c.query(
    `INSERT INTO conversations (id, kind, name, created_by, created_at)
     SELECT $1, 'channel', $2, id, $3 FROM people
     WHERE role = 'owner' AND removed_at IS NULL AND NOT EXISTS (SELECT 1 FROM conversations)`,
    [randomUUID(), L('core.people.generalChannel'), now]
  )
}

async function nameTaken(db: Pool | PoolClient, name: string): Promise<boolean> {
  const k = nameKey(name)
  if (!k) return false
  const h = personHandles({ name }).full
  const { rows } = await db.query<{ name: string }>('SELECT name FROM people')
  return rows.some((p) => nameKey(p.name) === k || (!!h && personHandles(p).full === h))
}

async function addActivity(c: PoolClient, e: { personId: string; kind: string; target: string; detail?: Record<string, unknown>; at: number }): Promise<void> {
  await c.query('INSERT INTO activity (id, at, person_id, kind, target, detail) VALUES ($1, $2, $3, $4, $5, $6)', [randomUUID(), e.at, e.personId, e.kind, e.target, e.detail ? JSON.stringify(e.detail) : null])
}
