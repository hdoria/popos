// The last wiki review and its dismissals (db/migrations/0032_wiki_review.sql).
import { eq, sql } from 'drizzle-orm'
import { bigint, boolean, check, pgTable, text } from 'drizzle-orm/pg-core'
import type { Tx } from './drizzle'

export const wikiReviewState = pgTable(
  'wiki_review_state',
  {
    singleton: boolean('singleton').primaryKey().default(true),
    at: bigint('at', { mode: 'number' }).notNull()
  },
  () => [check('wiki_review_state_singleton_check', sql.raw('singleton'))]
)

export const wikiFindings = pgTable(
  'wiki_findings',
  {
    id: bigint('id', { mode: 'number' }).primaryKey().generatedAlwaysAsIdentity(),
    key: text('key').notNull(),
    kind: text('kind', { enum: ['broken', 'missing', 'orphan', 'log'] }).notNull(),
    pages: text('pages').array().notNull(),
    text: text('text').notNull(),
    name: text('name'),
    dismissed: boolean('dismissed').notNull().default(false)
  },
  () => [check('wiki_findings_kind_check', sql.raw(`(kind = ANY (ARRAY['broken'::text, 'missing'::text, 'orphan'::text, 'log'::text]))`))]
)

export async function countWikiFindings(db: Tx): Promise<number> {
  return db.$count(wikiFindings, eq(wikiFindings.dismissed, false))
}
