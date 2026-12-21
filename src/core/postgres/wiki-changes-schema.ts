// The tables as PostgreSQL reports them after 0031_wiki_changes.sql.
import { sql } from 'drizzle-orm'
import { bigint, check, index, jsonb, pgTable, text } from 'drizzle-orm/pg-core'
import type { WikiOp } from '../../shared/types'
import { people } from './schema'
import { wikiSources } from './wiki-sources-schema'

const int8 = (name: string) => bigint(name, { mode: 'number' })
export const CHANGE_STATES = ['pending', 'conflict', 'applied', 'refused', 'undone'] as const

export const wikiChanges = pgTable(
  'wiki_changes',
  {
    id: text('id').primaryKey(),
    seq: int8('seq').notNull().generatedAlwaysAsIdentity(),
    at: int8('at').notNull(),
    proposedBy: text('proposed_by').notNull().references(() => people.id),
    sourceId: text('source_id').references(() => wikiSources.id, { onDelete: 'set null' }),
    state: text('state', { enum: CHANGE_STATES }).notNull(),
    ops: jsonb('ops').$type<WikiOp[]>().notNull(),
    base: jsonb('base').$type<Record<string, string | null>>().notNull(),
    reason: text('reason'),
    versions: jsonb('versions').$type<Record<string, number>>(),
    decidedAt: int8('decided_at'),
    decidedBy: text('decided_by').references(() => people.id)
  },
  (t) => [
    check('wiki_changes_state_check', sql.raw(`(state = ANY (ARRAY['pending'::text, 'conflict'::text, 'applied'::text, 'refused'::text, 'undone'::text]))`)),
    check('wiki_changes_ops_check', sql.raw(`((jsonb_typeof(ops) = 'array'::text) AND ((jsonb_array_length(ops) >= 1) AND (jsonb_array_length(ops) <= 32)))`)),
    check('wiki_changes_base_check', sql.raw(`(jsonb_typeof(base) = 'object'::text)`)),
    check('wiki_changes_reason_check', sql.raw('(length(reason) <= 2000)')),
    check('wiki_changes_versions_check', sql.raw(`(jsonb_typeof(versions) = 'object'::text)`)),
    check('wiki_changes_decision', sql.raw(`((state = ANY (ARRAY['pending'::text, 'conflict'::text])) = (decided_at IS NULL))`)),
    check('wiki_changes_applied', sql.raw(`((state = ANY (ARRAY['applied'::text, 'undone'::text])) = (versions IS NOT NULL))`)),
    index('wiki_changes_by_time').on(t.at, t.seq),
    index('wiki_changes_by_state').on(t.state, t.at, t.seq),
    index('wiki_changes_by_source').on(t.sourceId)
  ]
)
