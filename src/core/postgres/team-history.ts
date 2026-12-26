// The two read-only views in docs/postgres-team-history.md. A page is one snapshot, including who may read it.
import { and, between, desc, eq, inArray, isNull, lt, or, sql } from 'drizzle-orm'
import { alias } from 'drizzle-orm/pg-core'
import type { Pool } from 'pg'
import { ACTIVITY_KINDS, ACTIVITY_PAGE_SIZE } from '../../shared/administration'
import type { Params, Result } from '../../shared/rpc'
import type { ActivityEntry } from '../../shared/types'
import { adminError, isAdmin } from '../policy-people'
import { drizzleOn, type Tx } from './drizzle'
import { Refusal } from './refusal'
import { activity, people } from './schema'
import { transaction } from './transaction'

const REMOVED_WINDOW = 30 * 86_400_000
const actor = alias(people, 'actor')
const isRole = (value: unknown): boolean => value === 'member' || value === 'admin'

// The names an entry about Documentos shows. Every reader here sees every team folder, and activity.ts records no others.
const PUBLIC_TEXT: Record<string, readonly string[]> = {
  'document.folder_access': ['name'],
  'document.to_personal': ['folder'],
  'document.deleted': ['name', 'folder'],
  'ai.connected': ['provider'],
  'ai.replaced': ['provider'],
  'ai.checked': ['provider'],
  'ai.removed': ['provider'],
  'ai.default': ['provider', 'model'],
  'ai.limit': ['tokens', 'was'],
  'ai.account_connected': ['name'],
  'ai.account_signed_in': ['name'],
  'ai.account_sign_in_undone': ['name'],
  'ai.account_removed': ['name'],
  'ai.account_audience': ['name', 'audience'],
  'ai.account_renamed': ['name', 'was'],
  'agent.proposal': ['agent', 'tool', 'edited'],
  'connector.connected': ['name'],
  'connector.reconnected': ['name'],
  'connector.checked': ['name'],
  'connector.renamed': ['name', 'was'],
  'connector.removed': ['name'],
  'connector.access': ['name', 'agent', 'level'],
  'connector.used': ['name', 'agent', 'tool', 'routine'],
  'connector.action': ['name', 'agent', 'tool', 'outcome', 'edited', 'before'],
  'destination.changed': ['mode', 'added', 'removed'],
  'destination.refused': ['destination', 'name', 'agent', 'routine'],
  'web.read': ['destination', 'agent'],
  'web.search': ['name', 'agent'],
  'web.key_connected': ['name'],
  'web.key_replaced': ['name'],
  'web.key_checked': ['name'],
  'web.key_removed': ['name'],
  'browser.created': ['name', 'agent'],
  'browser.changed': ['name', 'agent'],
  'browser.access': ['name', 'agent', 'self'],
  'browser.removed': ['name', 'agent'],
  'browser.taken': ['name', 'agent'],
  'computer.connected': ['name'],
  'computer.removed': ['name'],
  'computer.access': ['agent', 'level'],
  'computer.used': ['agent', 'name'],
  'company.connected': ['issuer']
}

// What the limit was and is: numbers, where every other kind shows text.
const shows = (kind: string, value: unknown): boolean => typeof value === (kind === 'ai.limit' ? 'number' : 'string')

// An invite target is a hash. Its renewal also carries the old hash in "from". Only person.role has public
// "from" and "to" values. Never pass through arbitrary details, even for a known kind.
function publicDetail(kind: string, raw: string | null): ActivityEntry['detail'] {
  const texts = PUBLIC_TEXT[kind]
  const routine = kind.startsWith('routine.')
  if (!raw || !texts && !routine && !['person.role', 'person.joined', 'invite.created', 'invite.renewed'].includes(kind)) return
  let detail: unknown
  try {
    detail = JSON.parse(raw)
  } catch {
    return
  }
  if (!detail || typeof detail !== 'object') return
  if (texts) return Object.fromEntries(Object.entries(detail).filter(([key, value]) => texts.includes(key) && shows(kind, value)))
  if (routine) return 'scope' in detail && (detail.scope === 'me' || detail.scope === 'channel') ? { scope: detail.scope } : undefined
  if (kind === 'person.role') {
    if ('to' in detail && isRole(detail.to)) return { to: detail.to, ...('from' in detail && isRole(detail.from) ? { from: detail.from } : {}) }
  } else if ('role' in detail && isRole(detail.role)) return { role: detail.role }
}

export class PostgresTeamHistory {
  constructor(private readonly pool: Pool) {}

  private read<T>(reader: string, load: (db: Tx, owner: boolean) => Promise<T>): Promise<T> {
    return transaction(this.pool, async (c) => {
      const db = drizzleOn(c)
      const [person] = await db.select({ role: people.role }).from(people).where(and(eq(people.id, reader), people.active))
      // Only the base role matters here. Even a member granted manage_members cannot open the team log.
      if (!person || !isAdmin(person)) throw new Refusal(adminError())
      return load(db, person.role === 'owner')
    }, 'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY')
  }

  activity(reader: string, { personId, kind, before, beforeId }: Params<'activity'> = {}): Promise<Result<'activity'>> {
    return this.read(reader, async (db) => {
      const kinds = ACTIVITY_KINDS.filter((k) => !kind || k === kind || k.startsWith(`${kind}.`))
      if (!kinds.length) return []
      const older = before == null ? undefined : beforeId
        ? sql`(${activity.at}, ${activity.id}) < (${before}, ${beforeId})`
        : lt(activity.at, before)
      const rows = await db
        .select({ id: activity.id, at: activity.at, personId: actor.id, kind: activity.kind, target: people.id, detail: activity.detail })
        .from(activity)
        .leftJoin(actor, eq(actor.id, activity.personId))
        .leftJoin(people, eq(people.id, activity.target))
        .where(and(inArray(activity.kind, kinds), personId ? eq(activity.personId, personId) : undefined, older))
        .orderBy(desc(activity.at), desc(activity.id))
        .limit(ACTIVITY_PAGE_SIZE)
      return rows.map(({ id, at, personId, kind, target, detail: raw }) => {
        const detail = publicDetail(kind, raw)
        return { id, at, kind, ...(personId ? { personId } : {}), ...(kind.startsWith('person.') && target ? { target } : {}), ...(detail ? { detail } : {}) }
      })
    })
  }

  removedPeople(reader: string, now = Date.now(), includeUnpurged = false): Promise<Result<'removedPeople'>> {
    return this.read(reader, async (db, owner) => {
      if (includeUnpurged && !owner) throw new Refusal(adminError())
      const recent = between(people.removedAt, now - REMOVED_WINDOW, now)
      const pending = and(lt(people.removedAt, now - REMOVED_WINDOW), isNull(people.purgedAt))
      const rows = await db
        .select({ id: people.id, name: people.name, role: people.role, removedAt: people.removedAt, purgedAt: people.purgedAt })
        .from(people)
        .where(includeUnpurged ? or(recent, pending) : recent)
        .orderBy(desc(people.removedAt), desc(people.id))
      return rows.map(({ id, name, role, removedAt, purgedAt }) => ({ id, name, role, removedAt: removedAt!, ...(purgedAt !== null ? { purgedAt } : {}), about: '' }))
    })
  }
}
