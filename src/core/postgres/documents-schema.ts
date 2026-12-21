// 0018, 0020, 0025, 0028 and 0037: Documentos on PostgreSQL, typed for Drizzle (documents.ts, document-access.ts,
// document-approvals.ts). The migrations db/migrations/0018_documents.sql, 0020_shared_documents.sql,
// 0025_document_approvals.sql, 0028_document_agent_access.sql and 0037_document_attachments.sql are the authority.
// This describes what they build, in the form schema.ts keeps (checks and predicates as PostgreSQL prints
// them back), so test/postgres-drizzle-schema.test.ts compares it once schema.ts lists these tables.
import { sql } from 'drizzle-orm'
import { bigint, boolean, check, customType, foreignKey, index, integer, pgTable, primaryKey, text, unique, uniqueIndex, type AnyPgColumn } from 'drizzle-orm/pg-core'
import { agents, messageAttachments, people, routines } from './schema'

const int8 = (name: string) => bigint(name, { mode: 'number' })
const bytea = customType<{ data: Buffer; driverData: Buffer }>({ dataType: () => 'bytea' })
const textArray = (keys: readonly string[]): string => `ARRAY[${keys.map((k) => `'${k}'::text`).join(', ')}]`

export const DOCUMENT_KINDS = ['pdf', 'docx', 'xlsx', 'csv', 'markdown', 'text', 'html', 'image'] as const
export const DOCUMENT_ACTIONS = ['created', 'moved', 'renamed', 'trashed', 'restored', 'version', 'reverted', 'approved', 'changes-asked', 'made-official', 'sent-to-wiki'] as const
export const DOCUMENT_STATUSES = ['draft', 'review', 'official'] as const
export const DOCUMENT_LEVELS = ['view', 'edit'] as const
// What an agent may do in a team folder on this server: read, and nothing more.
export const DOCUMENT_AGENT_LEVELS = ['read'] as const

// A person's folder (their personal one, with no parent, or one inside it, always theirs: `owner` set) or the team's
// (`owner` null, `team` true): one at the top or inside another of the team's.
export const documentFolders = pgTable(
  'document_folders',
  {
    id: text('id').primaryKey(),
    owner: text('owner').references(() => people.id, { onDelete: 'cascade' }),
    parentId: text('parent_id'),
    name: text('name').notNull(),
    rule: text('rule').notNull().default(''),
    createdAt: int8('created_at').notNull(),
    team: boolean('team').notNull().default(false),
    ownAccess: boolean('own_access').notNull().default(false),
    everyone: text('everyone', { enum: DOCUMENT_LEVELS }),
    createdBy: text('created_by').references(() => people.id, { onDelete: 'set null' }),
    needsApproval: boolean('needs_approval').notNull().default(false),
    allAgents: text('all_agents', { enum: DOCUMENT_AGENT_LEVELS })
  },
  (t) => [
    unique('document_folders_owner_id_key').on(t.owner, t.id),
    unique('document_folders_team_id_key').on(t.team, t.id),
    foreignKey({ columns: [t.owner, t.parentId], foreignColumns: [t.owner, t.id] as [AnyPgColumn, AnyPgColumn] }),
    foreignKey({ columns: [t.team, t.parentId], foreignColumns: [t.team, t.id] as [AnyPgColumn, AnyPgColumn] }),
    check('document_folders_access', sql.raw('((team OR (NOT own_access)) AND (own_access OR (everyone IS NULL)))')),
    check('document_folders_approval', sql.raw('(team OR (NOT needs_approval))')),
    check('document_folders_all_agents', sql.raw('(own_access OR (all_agents IS NULL))')),
    check('document_folders_all_agents_check', sql.raw("(all_agents = 'read'::text)")),
    check('document_folders_check', sql.raw('(parent_id <> id)')),
    check('document_folders_everyone_check', sql.raw(`(everyone = ANY (${textArray(DOCUMENT_LEVELS)}))`)),
    check('document_folders_name_check', sql.raw('((length(name) >= 1) AND (length(name) <= 120))')),
    check('document_folders_rule_check', sql.raw('(length(rule) <= 5000)')),
    check('document_folders_scope', sql.raw('(team = (owner IS NULL))')),
    uniqueIndex('document_folders_personal').on(t.owner).where(sql.raw('(parent_id IS NULL)')),
    uniqueIndex('document_folders_by_name').on(t.parentId, sql.raw('lower(name)')).where(sql.raw('(parent_id IS NOT NULL)')),
    uniqueIndex('document_folders_team_roots').on(sql.raw('lower(name)')).where(sql.raw('((parent_id IS NULL) AND team)'))
  ]
)

// Who sees or also changes what is in a team folder that says its own access.
export const documentFolderAccess = pgTable(
  'document_folder_access',
  {
    folderId: text('folder_id').notNull(),
    team: boolean('team').notNull().default(true),
    personId: text('person_id')
      .notNull()
      .references(() => people.id, { onDelete: 'cascade' }),
    level: text('level', { enum: DOCUMENT_LEVELS }).notNull(),
    grantedBy: text('granted_by').references(() => people.id, { onDelete: 'set null' }),
    grantedAt: int8('granted_at').notNull()
  },
  (t) => [
    primaryKey({ columns: [t.folderId, t.personId] }),
    foreignKey({ columns: [t.team, t.folderId], foreignColumns: [documentFolders.team, documentFolders.id] }).onDelete('cascade'),
    check('document_folder_access_level_check', sql.raw(`(level = ANY (${textArray(DOCUMENT_LEVELS)}))`)),
    check('document_folder_access_team_check', sql.raw('team')),
    index('document_folder_access_by_person').on(t.personId)
  ]
)

// Which agents read what is in a team folder that says its own access (reading only, never a personal folder).
export const documentFolderAgentAccess = pgTable(
  'document_folder_agent_access',
  {
    folderId: text('folder_id').notNull(),
    team: boolean('team').notNull().default(true),
    agentId: text('agent_id')
      .notNull()
      .references(() => agents.id, { onDelete: 'cascade' }),
    level: text('level', { enum: DOCUMENT_AGENT_LEVELS }).notNull(),
    grantedBy: text('granted_by').references(() => people.id, { onDelete: 'set null' }),
    grantedAt: int8('granted_at').notNull()
  },
  (t) => [
    primaryKey({ columns: [t.folderId, t.agentId] }),
    foreignKey({ columns: [t.team, t.folderId], foreignColumns: [documentFolders.team, documentFolders.id] }).onDelete('cascade'),
    check('document_folder_agent_access_level_check', sql.raw("(level = 'read'::text)")),
    check('document_folder_agent_access_team_check', sql.raw('team')),
    index('document_folder_agent_access_by_agent').on(t.agentId)
  ]
)

// A file in a person's folder or in the team's, with its bytes and the text read from it.
export const documents = pgTable(
  'documents',
  {
    id: text('id').primaryKey(),
    owner: text('owner').references(() => people.id, { onDelete: 'cascade' }),
    folderId: text('folder_id').notNull(),
    name: text('name').notNull(),
    kind: text('kind', { enum: DOCUMENT_KINDS }).notNull(),
    mime: text('mime').notNull(),
    summary: text('summary').notNull().default(''),
    size: integer('size').notNull(),
    version: integer('version').notNull().default(1),
    hash: text('hash').notNull(),
    data: bytea('data').notNull(),
    body: text('body'),
    createdAt: int8('created_at').notNull(),
    updatedAt: int8('updated_at').notNull(),
    trashedAt: int8('trashed_at'),
    team: boolean('team').notNull().default(false),
    createdBy: text('created_by').references(() => people.id, { onDelete: 'set null' }),
    updatedBy: text('updated_by').references(() => people.id, { onDelete: 'set null' }),
    status: text('status', { enum: DOCUMENT_STATUSES }),
    officialVersion: integer('official_version'),
    statusBy: text('status_by').references(() => people.id, { onDelete: 'set null' }),
    statusAt: int8('status_at'),
    statusNote: text('status_note').notNull().default('')
  },
  (t) => [
    foreignKey({ columns: [t.owner, t.folderId], foreignColumns: [documentFolders.owner, documentFolders.id] }),
    foreignKey({ columns: [t.team, t.folderId], foreignColumns: [documentFolders.team, documentFolders.id] }),
    check('documents_body_check', sql.raw('(length(body) <= 400000)')),
    check('documents_version_check', sql.raw('(version >= 1)')),
    check('documents_check', sql.raw('(octet_length(data) = size)')),
    check('documents_hash_check', sql.raw('(length(hash) = 64)')),
    check('documents_kind_check', sql.raw(`(kind = ANY (${textArray(DOCUMENT_KINDS)}))`)),
    check('documents_name_check', sql.raw('((length(name) >= 1) AND (length(name) <= 120))')),
    check('documents_scope', sql.raw('(team = (owner IS NULL))')),
    check('documents_size_check', sql.raw('((size >= 1) AND (size <= 10485760))')),
    check('documents_summary_check', sql.raw('(length(summary) <= 2000)')),
    check('documents_status_check', sql.raw(`(status = ANY (${textArray(DOCUMENT_STATUSES)}))`)),
    check('documents_status_note_check', sql.raw('(length(status_note) <= 2000)')),
    check('documents_official_version', sql.raw('((official_version >= 1) AND (official_version <= version))')),
    check('documents_status_scope', sql.raw("(team OR (status IS NULL) OR (status = 'draft'::text))")),
    check('documents_status_stamp', sql.raw('((status IS NULL) = (status_at IS NULL))')),
    uniqueIndex('documents_by_name').on(t.folderId, sql.raw('lower(name)')).where(sql.raw('(trashed_at IS NULL)')),
    index('documents_by_owner').on(t.owner, t.updatedAt),
    index('documents_by_folder').on(t.folderId, t.updatedAt)
  ]
)

// A chat reader who can also see the document may follow this link from the attachment.
export const documentAttachments = pgTable(
  'document_attachments',
  {
    documentId: text('document_id').primaryKey().references(() => documents.id, { onDelete: 'cascade' }),
    attachmentId: text('attachment_id').notNull().references(() => messageAttachments.id, { onDelete: 'cascade' })
  },
  (t) => [index('document_attachments_by_attachment').on(t.attachmentId)]
)

// What happened to a file, by whom, for its history; `privateTo`: only that person reads it (it happened while the
// file was theirs alone).
export const documentEvents = pgTable(
  'document_events',
  {
    id: int8('id').primaryKey().generatedAlwaysAsIdentity(),
    documentId: text('document_id')
      .notNull()
      .references(() => documents.id, { onDelete: 'cascade' }),
    at: int8('at').notNull(),
    revision: integer('revision'),
    action: text('action', { enum: DOCUMENT_ACTIONS }).notNull(),
    detail: text('detail').notNull().default(''),
    byPerson: text('by_person').references(() => people.id, { onDelete: 'set null' }),
    privateTo: text('private_to').references(() => people.id, { onDelete: 'cascade' }),
    folderId: text('folder_id')
  },
  (t) => [
    check('document_events_action_check', sql.raw(`(action = ANY (${textArray(DOCUMENT_ACTIONS)}))`)),
    check('document_events_detail_check', sql.raw('(length(detail) <= 300)')),
    check('document_events_folder_id_check', sql.raw('(length(folder_id) <= 200)')),
    index('document_events_by_document').on(t.documentId, t.id)
  ]
)

// 0039. Arrival details and dates remain private to the person who uploaded the file.
export const documentArrivals = pgTable('document_arrivals', {
  documentId: text('document_id').primaryKey().references(() => documents.id, { onDelete: 'cascade' }),
  personId: text('person_id').notNull().references(() => people.id, { onDelete: 'cascade' }),
  version: integer('version').notNull(),
  arrivedAt: int8('arrived_at').notNull(),
  note: text('note').notNull(),
  suggestedFolderId: text('suggested_folder_id').references(() => documentFolders.id, { onDelete: 'set null' }),
  suggestedName: text('suggested_name')
}, (t) => [
  check('document_arrivals_version_check', sql.raw('(version > 0)')),
  index('document_arrivals_person').on(t.personId)
])

export const documentDates = pgTable('document_dates', {
  id: text('id').primaryKey(),
  documentId: text('document_id').notNull().references(() => documentArrivals.documentId, { onDelete: 'cascade' }),
  day: text('day').notNull(),
  description: text('description').notNull(),
  dismissed: boolean('dismissed').notNull().default(false),
  routineId: text('routine_id').references(() => routines.id, { onDelete: 'cascade' })
}, (t) => [index('document_dates_document').on(t.documentId)])
