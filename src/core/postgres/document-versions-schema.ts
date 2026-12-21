// The current document owns every revision. A purge removes the whole history.
import { sql } from 'drizzle-orm'
import { check, customType, index, integer, pgTable, primaryKey, text } from 'drizzle-orm/pg-core'
import { people } from './schema'
import { documents } from './documents-schema'

const bytea = customType<{ data: Buffer; driverData: Buffer }>({ dataType: () => 'bytea' })

export const documentVersions = pgTable(
  'document_versions',
  {
    documentId: text('document_id').notNull().references(() => documents.id, { onDelete: 'cascade' }),
    privateTo: text('private_to').references(() => people.id, { onDelete: 'cascade' }),
    n: integer('n').notNull(),
    size: integer('size').notNull(),
    hash: text('hash').notNull(),
    data: bytea('data').notNull(),
    body: text('body'),
    summary: text('summary').notNull()
  },
  (t) => [
    index('document_versions_by_audience').on(t.privateTo),
    primaryKey({ columns: [t.documentId, t.n] }),
    check('document_versions_n_check', sql.raw('(n >= 1)')),
    check('document_versions_size_check', sql.raw('((size >= 1) AND (size <= 10485760))')),
    check('document_versions_hash_check', sql.raw('(length(hash) = 64)')),
    check('document_versions_check', sql.raw('(octet_length(data) = size)')),
    check('document_versions_body_check', sql.raw('(length(body) <= 400000)')),
    check('document_versions_summary_check', sql.raw('(length(summary) <= 2000)'))
  ]
)
