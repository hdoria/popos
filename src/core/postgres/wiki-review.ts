// The manual review of the team's pages. No model, source, proposed edit or page change.
import { and, asc, eq, gt, inArray, isNull } from 'drizzle-orm'
import type { WikiReview } from '../../shared/types'
import { adminError, isAdmin } from '../policy-people'
import type { Tx } from './drizzle'
import { people } from './schema'
import { PostgresWiki } from './wiki'
import { lintPages, reviewPage, type ReviewFinding } from './wiki-review-rules'
import { wikiFindings, wikiReviewState } from './wiki-review-schema'
import { invalid, pageKey, refuse } from './wiki-rules'
import { wikiPages } from './wiki-schema'

export class PostgresWikiReview extends PostgresWiki {
  status(actorId: string): Promise<WikiReview> {
    return this.read(actorId, async (db) => {
      const [state] = await db.select().from(wikiReviewState)
      if (!state) return { running: false, findings: [] }
      const rows = await db.select().from(wikiFindings).where(eq(wikiFindings.dismissed, false)).orderBy(asc(wikiFindings.id))
      return {
        at: state.at,
        running: false,
        findings: rows.map(({ id, kind, pages, text, name }) => ({ id: String(id), at: state.at, kind, pages, text, ...(name ? { name } : {}) }))
      }
    })
  }

  run(actorId: string, now = Date.now()): Promise<void> {
    return this.write(actorId, async (db, person) => {
      if (!isAdmin(person)) return refuse(adminError())
      // The owner's name is excluded even when another administrator runs the review.
      const [owner] = await db.select({ name: people.name }).from(people).where(and(eq(people.role, 'owner'), isNull(people.removedAt)))
      const found = lintPages(await readPages(db), pageKey, owner?.name)
      await replaceFindings(db, found)
      await db.insert(wikiReviewState).values({ at: now }).onConflictDoUpdate({ target: wikiReviewState.singleton, set: { at: now } })
    })
  }

  dismiss(actorId: string, id: unknown): Promise<boolean> {
    return this.write(actorId, async (db, person) => {
      if (!isAdmin(person)) return refuse(adminError())
      if (typeof id !== 'string') return invalid()
      if (!/^[1-9]\d*$/.test(id) || !Number.isSafeInteger(Number(id))) return false
      const rows = await db
        .update(wikiFindings)
        .set({ dismissed: true })
        .where(and(eq(wikiFindings.id, Number(id)), eq(wikiFindings.dismissed, false)))
        .returning({ id: wikiFindings.id })
      return rows.length > 0
    })
  }
}

// A body can be a million characters long. Discard it as soon as its names and log have been read.
async function readPages(db: Tx) {
  const pages: ReturnType<typeof reviewPage>[] = []
  let after: string | undefined
  const batch = 32
  for (;;) {
    const rows = await db
      .select({ key: wikiPages.key, title: wikiPages.title, body: wikiPages.body, links: wikiPages.links })
      .from(wikiPages)
      .where(after === undefined ? undefined : gt(wikiPages.key, after))
      .orderBy(asc(wikiPages.key))
      .limit(batch)
    pages.push(...rows.map(reviewPage))
    if (rows.length < batch) return pages
    after = rows.at(-1)!.key
  }
}

// Only log dismissals survive a review without the issue. An orphan key names the whole group.
// Batch large changes to stay below PostgreSQL's parameter limit.
async function replaceFindings(db: Tx, found: ReviewFinding[]): Promise<void> {
  const dismissed = await db
    .select({ id: wikiFindings.id, key: wikiFindings.key, kind: wikiFindings.kind })
    .from(wikiFindings)
    .where(eq(wikiFindings.dismissed, true))
  const produced = new Set(found.map((f) => f.key))
  const stale = dismissed.filter((f) => f.kind !== 'log' && !produced.has(f.key)).map((f) => f.id)
  const hidden = new Set(dismissed.map((f) => f.key))
  const open = found.filter((f) => !hidden.has(f.key))

  const batch = 1000
  await db.delete(wikiFindings).where(eq(wikiFindings.dismissed, false))
  for (let i = 0; i < stale.length; i += batch) await db.delete(wikiFindings).where(inArray(wikiFindings.id, stale.slice(i, i + batch)))
  for (let i = 0; i < open.length; i += batch) await db.insert(wikiFindings).values(open.slice(i, i + batch))
}
