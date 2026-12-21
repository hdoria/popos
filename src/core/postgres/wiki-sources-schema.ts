// Migrations 0030_wiki_sources.sql and 0050_wiki_links.sql. Keep checks as the PostgreSQL catalog prints them.
import { sql } from 'drizzle-orm'
import { bigint, check, customType, index, integer, pgTable, text, unique } from 'drizzle-orm/pg-core'
import { people } from './schema'

const bytea = customType<{ data: Buffer; driverData: Buffer }>({ dataType: () => 'bytea' })

export const wikiSources = pgTable(
  'wiki_sources',
  {
    id: text('id').primaryKey(),
    file: text('file').notNull().unique(),
    title: text('title').notNull(),
    kind: text('kind', { enum: ['note', 'file', 'link'] }).notNull(),
    url: text('url'),
    body: text('body').notNull(),
    data: bytea('data'),
    documentId: text('document_id'),
    documentVersion: integer('document_version'),
    addedAt: bigint('added_at', { mode: 'number' }).notNull(),
    addedBy: text('added_by').notNull().references(() => people.id)
  },
  (t) => [
    check('wiki_sources_title_check', sql.raw('((length(title) >= 1) AND (length(title) <= 200))')),
    check('wiki_sources_kind_check', sql.raw("(kind = ANY (ARRAY['note'::text, 'file'::text, 'link'::text]))")),
    check('wiki_sources_link', sql.raw("((kind = 'link'::text) = (url IS NOT NULL))")),
    check('wiki_sources_url_check', sql.raw('((length(url) >= 1) AND (length(url) <= 4000))')),
    check('wiki_sources_body_check', sql.raw('((length(body) >= 1) AND (length(body) <= 1000000))')),
    check('wiki_sources_data_check', sql.raw('((octet_length(data) >= 1) AND (octet_length(data) <= 10485760))')),
    unique('wiki_sources_document_key').on(t.documentId, t.documentVersion),
    check('wiki_sources_document_pair', sql.raw('((document_id IS NULL) = (document_version IS NULL))')),
    check('wiki_sources_document_file', sql.raw("((document_version IS NULL) OR ((kind = 'file'::text) AND (document_version > 0)))")),
    check('wiki_sources_original', sql.raw("((kind = 'file'::text) = (data IS NOT NULL))")),
    index('wiki_sources_by_time').on(t.addedAt, t.id)
  ]
)

export const wikiInstructions = pgTable(
  'wiki_instructions',
  {
    id: integer('id').primaryKey(),
    body: text('body').notNull(),
    updatedAt: bigint('updated_at', { mode: 'number' }).notNull(),
    updatedBy: text('updated_by').notNull().references(() => people.id)
  },
  () => [
    check('wiki_instructions_id_check', sql.raw('(id = 1)')),
    check('wiki_instructions_body_check', sql.raw('(length(body) <= 1000000)'))
  ]
)
