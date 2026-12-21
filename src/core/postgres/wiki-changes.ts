// Change packages for the shared wiki. read/write and put come from PostgresWiki, so manual saves,
// source removal, proposals and decisions use one lock order and one page history.
import { randomUUID } from 'node:crypto'
import { and, asc, desc, eq, inArray, sql } from 'drizzle-orm'
import { L } from '../../shared/lang'
import type { Result } from '../../shared/rpc'
import type { Person, WikiChange, WikiOp } from '../../shared/types'
import { adminError, isAdmin } from '../policy-people'
import type { Tx } from './drizzle'
import { Refusal } from './refusal'
import { PostgresWiki, type Changed } from './wiki'
import { checkedOps, matchesBase, planPages, textOf, type PageBasis } from './wiki-changes-rules'
import { CHANGE_STATES, wikiChanges as changes } from './wiki-changes-schema'
import { conflict, invalid, pageKey, refuse } from './wiki-rules'
import { wikiPages, wikiVersions } from './wiki-schema'
import { wikiSources } from './wiki-sources-schema'

export type WikiProposal = Pick<WikiChange, 'ops' | 'reason' | 'source'>
type Row = typeof changes.$inferSelect
type Source = NonNullable<WikiChange['source']>
type Package = { row: Row; source: Source | null }
const SOURCE = { id: wikiSources.id, title: wikiSources.title, file: wikiSources.file }
const waiting = inArray(changes.state, ['pending', 'conflict'])
const gone = (): never => refuse(L('core.wiki.thatChangeNoLongerExists'))

function view({ row, source }: Package): WikiChange {
  return {
    id: row.id, at: row.at, by: row.proposedBy, state: row.state, ops: row.ops,
    ...(row.reason ? { reason: row.reason } : {}),
    ...(source ? { source } : {}),
    ...(row.decidedAt !== null ? { decidedAt: row.decidedAt } : {})
  }
}

function packages(db: Tx) {
  return db.select({ row: changes, source: SOURCE }).from(changes).leftJoin(wikiSources, eq(changes.sourceId, wikiSources.id))
}

async function find(db: Tx, id: string): Promise<Package | undefined> {
  const [item] = await packages(db).where(eq(changes.id, textOf(id, 200)))
  return item
}

async function basis(db: Tx, ops: WikiOp[]) {
  const keys = [...new Set(ops.map((op) => pageKey(op.page)))]
  const pages = await db.select({ key: wikiPages.key, title: wikiPages.title, body: wikiPages.body, hash: wikiPages.hash }).from(wikiPages).where(inArray(wikiPages.key, keys))
  const current = new Map<string, PageBasis>(pages.map((p) => [p.key, p]))
  return { keys, current }
}

// Called by ingestion in its own transaction, after checking the signed-in person under the
// administration lock and taking WIKI_LOCK. The proposal never carries its own author or status.
export async function proposeWikiChange(db: Tx, actorId: string, input: WikiProposal, now = Date.now()): Promise<WikiChange> {
  const ops = checkedOps(input?.ops)
  const reason = input.reason === undefined ? null : textOf(input.reason, 2_000, true).trim() || null
  let source: Source | null = null
  if (input.source !== undefined) {
    const [found] = await db.select(SOURCE).from(wikiSources).where(eq(wikiSources.id, textOf(input.source?.id, 200)))
    if (!found || found.title !== input.source.title || found.file !== input.source.file) return gone()
    source = found
  }
  const { keys, current } = await basis(db, ops)
  planPages(ops, current)
  const base = Object.fromEntries(keys.map((key) => [key, current.get(key)?.hash ?? null]))
  const [row] = await db.insert(changes).values({ id: randomUUID(), at: now, proposedBy: actorId, sourceId: source?.id, ops, reason, state: 'pending', base }).returning()
  return view({ row: row!, source })
}

// Source removal calls this before DELETE in the same wiki transaction. ON DELETE SET NULL
// detaches the citation. The accepted versions still belong to the team and can still be undone.
export async function refuseSourceChanges(db: Tx, sourceId: string, now: number): Promise<void> {
  await db.update(changes).set({ state: 'refused', decidedAt: now }).where(and(waiting, eq(changes.sourceId, sourceId)))
}

// The id, not the caller's clock, orders versions. A page deleted and recreated with identical
// contents has a different latest version and cannot be removed by undoing an older creation.
function latest(db: Tx, keys: string[]) {
  return db.selectDistinctOn([wikiVersions.key], { id: wikiVersions.id, key: wikiVersions.key })
    .from(wikiVersions).where(inArray(wikiVersions.key, keys)).orderBy(asc(wikiVersions.key), desc(wikiVersions.id))
}

export class PostgresWikiChanges extends PostgresWiki {
  propose(actorId: string, input: WikiProposal, now = Date.now()): Promise<WikiChange> {
    return this.write(actorId, (db, person) => proposeWikiChange(db, person.id, input, now))
  }

  async changes(actorId: string, state?: WikiChange['state']): Promise<WikiChange[]> {
    if (state !== undefined && !CHANGE_STATES.includes(state)) return invalid()
    return this.read(actorId, async (db) => {
      const rows = await packages(db).where(state ? eq(changes.state, state) : undefined).orderBy(desc(changes.at), desc(changes.seq)).limit(200)
      return rows.map(view)
    })
  }

  change(actorId: string, id: string): Promise<WikiChange | null> {
    return this.read(actorId, async (db) => {
      const item = await find(db, id)
      return item ? view(item) : null
    })
  }

  private decide<T>(actorId: string, run: (db: Tx, person: Person) => Promise<T>): Promise<T> {
    return this.write(actorId, (db, person) => isAdmin(person) ? run(db, person) : refuse(adminError()))
  }

  applyChange(actorId: string, id: string, now = Date.now()): Promise<Changed<WikiChange>> {
    return this.decide(actorId, async (db, person) => {
      const item = (await find(db, id)) ?? gone()
      return this.apply(db, person, item, now)
    })
  }

  private async apply(db: Tx, person: Person, item: Package, now: number, batch?: Map<string, string | null>): Promise<Changed<WikiChange>> {
    const { row } = item
    if (row.state !== 'pending' && row.state !== 'conflict') return { value: view(item), changed: false }
    const ops = checkedOps(row.ops)
    const { keys, current } = await basis(db, ops)
    if (!matchesBase(row.base, keys, current, batch)) {
      const changed = await this.markConflict(db, row)
      return { value: { ...view(item), state: 'conflict' }, changed }
    }
    const pages = planPages(ops, current)
    for (const page of pages.values()) {
      await this.put(db, person, { ...page, front: !page.expectedHash, restored: false }, now)
    }
    const versions = Object.fromEntries((await latest(db, [...pages.keys()])).map((v) => [v.key, v.id]))
    await db.update(changes).set({ state: 'applied', decidedAt: now, decidedBy: person.id, versions }).where(eq(changes.id, row.id))
    if (batch) for (const key of pages.keys()) if (!batch.has(key)) batch.set(key, current.get(key)?.hash ?? null)
    return { value: { ...view(item), state: 'applied', decidedAt: now }, changed: true }
  }

  private async markConflict(db: Tx, row: Row): Promise<boolean> {
    if (row.state === 'conflict') return false
    await db.update(changes).set({ state: 'conflict' }).where(eq(changes.id, row.id))
    return true
  }

  refuseChange(actorId: string, id: string, now = Date.now()): Promise<boolean> {
    return this.decide(actorId, async (db, person) => {
      const result = await db.update(changes).set({ state: 'refused', decidedAt: now, decidedBy: person.id })
        .where(and(eq(changes.id, textOf(id, 200)), waiting)).returning({ id: changes.id })
      return result.length > 0
    })
  }

  async applyWaiting(actorId: string, shown: string[] | undefined, now = Date.now()): Promise<Changed<Result<'wikiApplyWaiting'>>> {
    if (!Array.isArray(shown) || !shown.length || shown.length > 200) return invalid()
    const expected = new Set(Array.from(shown, (id) => textOf(id, 200)))
    if (expected.size !== shown.length) return invalid()
    return this.decide(actorId, async (db, person) => {
      // Re-read the same window as changes('pending') under WIKI_LOCK. A new proposal or a
      // concurrent decision invalidates the batch before any page or proposal changes.
      const ids = await db.select({ id: changes.id }).from(changes).where(eq(changes.state, 'pending'))
        .orderBy(desc(changes.at), desc(changes.seq)).limit(200)
      if (ids.length !== expected.size || ids.some(({ id }) => !expected.has(id))) return refuse(L('core.postgresWiki.waitingChanged'))
      const batch = new Map<string, string | null>()
      let changed = false
      let applied = 0
      for (const { id } of ids.reverse()) {
        const item = (await find(db, id)) ?? gone()
        // A package may hit a page limit after earlier writes. Undo just that package on a
        // business refusal. On a database failure roll back the entire call and send no event.
        await db.execute(sql`SAVEPOINT wiki_package`)
        try {
          const result = await this.apply(db, person, item, now, batch)
          if (result.value.state === 'applied') applied++
          if (result.changed) changed = true
        } catch (error) {
          if (!(error instanceof Refusal)) throw error
          await db.execute(sql`ROLLBACK TO SAVEPOINT wiki_package`)
          if (await this.markConflict(db, item.row)) changed = true
        }
        await db.execute(sql`RELEASE SAVEPOINT wiki_package`)
      }
      return { value: { applied, left: ids.length - applied }, changed }
    })
  }

  undoChange(actorId: string, id: string, now = Date.now()): Promise<boolean> {
    return this.decide(actorId, async (db, person) => {
      const row = (await find(db, id))?.row
      if (!row || row.state !== 'applied' || !row.versions) return false
      const keys = Object.keys(row.versions)
      const last = await latest(db, keys)
      if (!keys.length || last.length !== keys.length || last.some((v) => row.versions![v.key] !== v.id)) return conflict()
      const pages = await db.select({ key: wikiPages.key, title: wikiPages.title, kind: wikiPages.kind, hash: wikiPages.hash, body: wikiPages.body, before: wikiVersions.bodyBefore })
        .from(wikiPages).innerJoin(wikiVersions, eq(wikiVersions.key, wikiPages.key)).where(inArray(wikiVersions.id, last.map((v) => v.id)))
      if (pages.length !== keys.length) return conflict()
      for (const page of pages) {
        if (page.before === null) {
          await db.delete(wikiPages).where(eq(wikiPages.key, page.key))
          await db.insert(wikiVersions).values({ key: page.key, title: page.title, kind: page.kind, at: now, personId: person.id, action: 'delete', bodyBefore: page.body, bodyAfter: null })
        } else {
          await this.put(db, person, { title: page.title, body: page.before, expectedHash: page.hash, front: false, restored: true }, now)
        }
      }
      await db.update(changes).set({ state: 'undone', decidedAt: now, decidedBy: person.id }).where(eq(changes.id, row.id))
      return true
    })
  }
}
