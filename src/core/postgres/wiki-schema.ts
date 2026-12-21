// 0022: the team wiki on PostgreSQL, typed for Drizzle (wiki.ts). The migration db/migrations/0022_team_wiki.sql is
// the authority; this describes what it builds, in the form schema.ts keeps (checks and predicates as PostgreSQL
// prints them back), so test/postgres-drizzle-schema.test.ts compares it once schema.ts lists these tables.
import { sql } from 'drizzle-orm'
import { bigint, boolean, check, index, jsonb, pgTable, text } from 'drizzle-orm/pg-core'
import { people } from './schema'

const int8 = (name: string) => bigint(name, { mode: 'number' })
const textArray = (keys: readonly string[]): string => `ARRAY[${keys.map((k) => `'${k}'::text`).join(', ')}]`

export const WIKI_ACTIONS = ['create', 'edit', 'delete'] as const

// A page of the team's wiki, by its key.
export const wikiPages = pgTable(
  'wiki_pages',
  {
    key: text('key').primaryKey(),
    title: text('title').notNull(),
    kind: text('kind').notNull(),
    body: text('body').notNull(),
    summary: text('summary').notNull(),
    meta: jsonb('meta').$type<Record<string, string>>().notNull(),
    folded: text('folded').notNull(),
    links: text('links').array().notNull(),
    linkKeys: text('link_keys').array().notNull(),
    hash: text('hash').notNull(),
    createdAt: int8('created_at').notNull(),
    createdBy: text('created_by')
      .notNull()
      .references(() => people.id),
    updatedAt: int8('updated_at').notNull(),
    updatedBy: text('updated_by')
      .notNull()
      .references(() => people.id)
  },
  (t) => [
    check('wiki_pages_body_check', sql.raw('(length(body) <= 1000000)')),
    check('wiki_pages_hash_check', sql.raw('(length(hash) = 16)')),
    check('wiki_pages_key_check', sql.raw('((length(key) >= 1) AND (length(key) <= 120))')),
    check('wiki_pages_kind_check', sql.raw('((length(kind) >= 1) AND (length(kind) <= 60))')),
    check('wiki_pages_meta_check', sql.raw(`(jsonb_typeof(meta) = 'object'::text)`)),
    check('wiki_pages_summary_check', sql.raw('(length(summary) <= 200)')),
    check('wiki_pages_title_bytes', sql.raw('(octet_length(title) <= 200)')),
    check('wiki_pages_title_check', sql.raw('((length(title) >= 1) AND (length(title) <= 120))')),
    index('wiki_pages_by_update').on(t.updatedAt)
  ]
)

// What a person did to a page, with its text before and after, by the page's key.
export const wikiVersions = pgTable(
  'wiki_versions',
  {
    id: int8('id').primaryKey().generatedAlwaysAsIdentity(),
    key: text('key').notNull(),
    title: text('title').notNull(),
    kind: text('kind').notNull(),
    at: int8('at').notNull(),
    personId: text('person_id')
      .notNull()
      .references(() => people.id),
    action: text('action', { enum: WIKI_ACTIONS }).notNull(),
    bodyBefore: text('body_before'),
    bodyAfter: text('body_after'),
    renamedFrom: text('renamed_from'),
    restored: boolean('restored').notNull().default(false)
  },
  (t) => [
    check('wiki_versions_action_check', sql.raw(`(action = ANY (${textArray(WIKI_ACTIONS)}))`)),
    check('wiki_versions_body_after_check', sql.raw('(length(body_after) <= 1000000)')),
    check('wiki_versions_body_before_check', sql.raw('(length(body_before) <= 1000000)')),
    check('wiki_versions_key_check', sql.raw('((length(key) >= 1) AND (length(key) <= 120))')),
    check('wiki_versions_kind_check', sql.raw('((length(kind) >= 1) AND (length(kind) <= 60))')),
    check('wiki_versions_renamed_from_check', sql.raw('(length(renamed_from) <= 120)')),
    check('wiki_versions_title_check', sql.raw('((length(title) >= 1) AND (length(title) <= 120))')),
    index('wiki_versions_by_key').on(t.key, t.id),
    index('wiki_versions_by_time').on(t.at, t.id)
  ]
)
