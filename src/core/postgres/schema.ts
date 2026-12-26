// The PostgreSQL schema of an installation, typed for Drizzle. The SQL migrations (db/migrations) and the
// bookkeeping table the migration runner creates (migrations.ts) stay the authority: this file only describes
// what they build, and test/postgres-drizzle-schema.test.ts compares it with a database they migrated. A change of
// schema is a new migration first, then its description here.
//
// Times are milliseconds since the epoch in bigint columns, read as numbers. Checks and partial index
// predicates are written as PostgreSQL prints them back (pg_get_constraintdef, pg_get_expr), so the comparison
// can be exact.
import type { Answer, Decision } from '../../shared/questions'
import type { AgentLook } from '../../shared/agents'
import { AI_PROVIDERS } from '../../shared/ai-providers'
import { AGENT_EFFORTS } from '../../shared/effort'
import { BROWSER_HANDS } from '../../shared/browser-sessions'
import { CONNECTION_LEVELS } from '../../shared/connections'
import { SERVICE_TOOL_NAMES } from '../../shared/agent-service-tools'
import { PROPOSAL_STATUSES } from '../../shared/tool-approvals'
import type { Proposal } from '../../shared/tool-approvals'
import { AI_MODEL_CHECK, oneOfProviders } from './ai-schema'
import { connectors } from './connectors-schema'
import { people } from './people-schema'
import { sql } from 'drizzle-orm'
import { bigint, boolean, check, customType, doublePrecision, foreignKey, index, integer, jsonb, pgSchema, pgTable, primaryKey, text, timestamp, unique, uniqueIndex } from 'drizzle-orm/pg-core'

// A bigint column read as a JavaScript number: times in milliseconds and sequence numbers stay far below 2^53.
const int8 = (name: string) => bigint(name, { mode: 'number' })

export const meta = pgSchema('meta')

// The migrations applied to this database, one row per file of db/migrations (migrations.ts).
export const schemaMigrations = meta.table('schema_migrations', {
  version: integer('version').primaryKey(),
  name: text('name').notNull(),
  checksum: text('checksum').notNull(),
  appliedAt: timestamp('applied_at', { withTimezone: true }).notNull().defaultNow()
})

// 0001: the one installation this database belongs to.
export const installation = meta.table(
  'installation',
  {
    singleton: boolean('singleton').primaryKey().default(true),
    id: text('id').notNull(),
    name: text('name').notNull(),
    keyFingerprint: text('key_fingerprint').notNull(),
    createdAt: int8('created_at').notNull()
  },
  () => [check('installation_singleton_check', sql.raw('singleton'))]
)

// 0004: the id of the revocation registry this installation records to.
export const revocationRegistry = meta.table(
  'revocation_registry',
  {
    singleton: boolean('singleton').primaryKey().default(true),
    registry: text('registry').notNull(),
    createdAt: int8('created_at').notNull()
  },
  () => [check('revocation_registry_singleton_check', sql.raw('singleton'))]
)

export const workspacePicture = pgTable(
  'workspace_picture',
  {
    singleton: boolean('singleton').primaryKey().default(true),
    picture: text('picture'),
    revision: int8('revision').notNull()
  },
  () => [
    check('workspace_picture_singleton_check', sql.raw('singleton')),
    check('workspace_picture_picture_check', sql.raw('((length(picture) >= 1) AND (length(picture) <= 40000))'))
  ]
)

// 0067: whether every agent is paused, and since when.
export const agentPause = pgTable(
  'agent_pause',
  {
    singleton: boolean('singleton').primaryKey().default(true),
    pausedAt: int8('paused_at'),
    revision: int8('revision').notNull()
  },
  () => [check('agent_pause_singleton_check', sql.raw('singleton'))]
)

// 0083: the addresses agents may reach. No row: any.
export const allowedDestinations = pgTable(
  'allowed_destinations',
  {
    singleton: boolean('singleton').primaryKey().default(true),
    restricted: boolean('restricted').notNull(),
    domains: jsonb('domains').$type<string[]>().notNull(),
    revision: int8('revision').notNull()
  },
  () => [
    check('allowed_destinations_singleton_check', sql.raw('singleton')),
    check('allowed_destinations_domains_check', sql.raw(`(jsonb_typeof(domains) = 'array'::text)`))
  ]
)

export { people } from './people-schema'

// A person's access keys, by the hash of the key.
export const personKeys = pgTable(
  'person_keys',
  {
    hash: text('hash').primaryKey(),
    personId: text('person_id').notNull().references(() => people.id),
    label: text('label'),
    createdAt: int8('created_at').notNull(),
    lastSeen: int8('last_seen')
  },
  (t) => [index('person_keys_by_person').on(t.personId)]
)

// 0081: the devices told of what arrives while the app is closed (push-devices.ts).
export const pushDevices = pgTable(
  'push_devices',
  {
    keyHash: text('key_hash').primaryKey().references(() => personKeys.hash, { onDelete: 'cascade' }),
    level: text('level', { enum: ['all', 'mine'] }).notNull(),
    lang: text('lang').notNull(),
    endpoint: text('endpoint').notNull().unique(),
    p256dh: text('p256dh').notNull(),
    auth: text('auth').notNull(),
    at: int8('at').notNull()
  },
  () => [
    check('push_devices_endpoint_check', sql.raw('(length(endpoint) <= 1024)')),
    check('push_devices_level_check', sql.raw(`(level = ANY (ARRAY['all'::text, 'mine'::text]))`))
  ]
)

// 0024: a key its person disconnected (removeDevice), by its hash: its browser reads "signed out" at sign-in.
export const revokedKeys = pgTable('revoked_keys', {
  hash: text('hash').primaryKey(),
  personId: text('person_id').notNull().references(() => people.id),
  revokedAt: int8('revoked_at').notNull()
})

export const invites = pgTable(
  'invites',
  {
    hash: text('hash').primaryKey(),
    role: text('role', { enum: ['admin', 'member'] }).notNull(),
    name: text('name'),
    about: text('about').notNull().default(''),
    access: jsonb('access'),
    createdBy: text('created_by').notNull().references(() => people.id),
    createdAt: int8('created_at').notNull(),
    expiresAt: int8('expires_at').notNull(),
    revokedAt: int8('revoked_at'),
    usedAt: int8('used_at'),
    usedBy: text('used_by').references(() => people.id),
    joinedNoticeSeen: boolean('joined_notice_seen').notNull().default(false),
    // 0060: whom it is for, when whoever made it said so.
    email: text('email'),
    // 0073: whether the message with it left. null: none was asked for.
    emailed: boolean('emailed')
  },
  (t) => [
    check('invites_email_check', sql.raw('(((length(email) >= 3) AND (length(email) <= 254)) AND (email = lower(email)))')),
    index('invites_pending_by_email').on(t.email).where(sql.raw('((email IS NOT NULL) AND (used_at IS NULL) AND (revoked_at IS NULL))')),
    check('invites_role_check', sql.raw(`(role = ANY (ARRAY['admin'::text, 'member'::text]))`)),
    check('invites_check', sql.raw('((used_at IS NULL) = (used_by IS NULL))')),
    // 0047
    index('invites_joined_by_creator').on(t.createdBy, t.usedAt).where(sql.raw('((used_at IS NOT NULL) AND (NOT joined_notice_seen))')),
    // 0005
    index('invites_pending_by_creator').on(t.createdBy).where(sql.raw('((used_at IS NULL) AND (revoked_at IS NULL))'))
  ]
)

export const activity = pgTable(
  'activity',
  {
    id: text('id').primaryKey(),
    at: int8('at').notNull(),
    personId: text('person_id'),
    kind: text('kind').notNull(),
    target: text('target'),
    detail: text('detail')
  },
  (t) => [index('activity_by_time').on(t.at)]
)

// 0090: only the AI's own choice brings a reason.
const PICKED_WHY_CHECK = sql.raw(`((picked_why IS NULL) OR ((picked IS NOT NULL) AND (picked = 'auto'::text) AND ((length(picked_why) >= 1) AND (length(picked_why) <= 120))))`)

// closed: only its people read it. pair: a conversation between two people.
export const conversations = pgTable(
  'conversations',
  {
    id: text('id').primaryKey(),
    kind: text('kind', { enum: ['channel', 'dm'] }).notNull(),
    name: text('name').notNull(),
    closed: boolean('closed').notNull().default(false),
    pair: boolean('pair').notNull().default(false),
    label: text('label'),
    topic: text('topic'),
    archived: boolean('archived').notNull().default(false),
    keptAt: int8('kept_at'),
    agentIds: text('agent_ids').array().notNull().default(sql`'{}'::text[]`),
    summary: text('summary'),
    summaryAt: int8('summary_at'),
    // 0071: the last message the AI service read for it. None: written by hand.
    summaryThrough: int8('summary_through'),
    // 0012: each message's answers go in its thread; only a channel not between two people.
    threads: boolean('threads').notNull().default(false),
    // 0079, 0090: who answers a message that mentions no one; unset, as before it. The lead is one of its agents.
    answers: text('answers', { enum: ['mention', 'lead', 'auto'] }),
    leadAgentId: text('lead_agent_id'),
    owner: text('owner').references(() => people.id),
    createdBy: text('created_by').references(() => people.id),
    createdAt: int8('created_at').notNull()
  },
  (t) => [
    check('conversations_archived_check', sql.raw(`((NOT archived) OR ((kind = 'channel'::text) AND closed AND (NOT pair)))`)),
    check('conversations_agent_ids_check', sql.raw(`((cardinality(agent_ids) = 0) OR ((kind = 'channel'::text) AND (NOT pair)))`)),
    check('conversations_summary_through', sql.raw('((summary_through IS NULL) OR (summary IS NOT NULL))')),
    check('conversations_dm_summary', sql.raw(`(((summary IS NULL) AND (summary_at IS NULL)) OR ((kind = 'dm'::text) AND (summary IS NOT NULL) AND (summary_at IS NOT NULL) AND (length(summary) <= 20000)))`)),
    check('conversations_kind_check', sql.raw(`(kind = ANY (ARRAY['channel'::text, 'dm'::text]))`)),
    check('conversations_label_check', sql.raw(`((label IS NULL) OR ((kind = 'channel'::text) AND (NOT pair) AND ((length(label) >= 1) AND (length(label) <= 200))))`)),
    check('conversations_topic_check', sql.raw(`((topic IS NULL) OR ((kind = 'channel'::text) AND (NOT pair) AND ((length(topic) >= 1) AND (length(topic) <= 500))))`)),
    check('conversations_threads_check', sql.raw(`((NOT threads) OR (NOT pair))`)),
    check('conversations_answers_check', sql.raw(`((answers IS NULL) OR ((kind = 'channel'::text) AND (NOT pair) AND (answers = ANY (ARRAY['mention'::text, 'lead'::text, 'auto'::text]))))`)),
    check('conversations_lead_check', sql.raw(`(((NOT (answers IS DISTINCT FROM 'lead'::text)) = (lead_agent_id IS NOT NULL)) AND ((lead_agent_id IS NULL) OR (lead_agent_id = ANY (agent_ids))))`)),
    // 0006: one DM per person and agent.
    uniqueIndex('conversations_one_dm').on(t.owner, t.name).where(sql.raw(`(kind = 'dm'::text)`))
  ]
)

export const conversationPeople = pgTable(
  'conversation_people',
  {
    conversationId: text('conversation_id').notNull().references(() => conversations.id, { onDelete: 'cascade' }),
    personId: text('person_id').notNull().references(() => people.id),
    joinedAt: int8('joined_at').notNull(),
    // 0006
    joinedAfterSeq: int8('joined_after_seq'),
    keptAccess: boolean('kept_access').notNull().default(false)
  },
  (t) => [primaryKey({ columns: [t.conversationId, t.personId] }), index('conversation_people_by_person').on(t.personId)]
)

export const messages = pgTable(
  'messages',
  {
    id: text('id').primaryKey(),
    conversationId: text('conversation_id').notNull().references(() => conversations.id, { onDelete: 'cascade' }),
    authorKind: text('author_kind').notNull(),
    routineRun: jsonb('routine_run').$type<import('../../shared/types').RoutineRun>(),
    // 0099: the revision of the routine it asks for, which no page gets.
    routineRevision: integer('routine_revision'),
    authorId: text('author_id'),
    text: text('text').notNull(),
    at: int8('at').notNull(),
    threadId: text('thread_id'),
    // 0035: the summary on a thread's root, its version and the last message it covers.
    threadSummary: text('thread_summary'),
    threadSummaryAt: int8('thread_summary_at'),
    threadSummaryUntil: int8('thread_summary_until'),
    threadSummaryThrough: text('thread_summary_through'),
    // 0002: the order messages of the same millisecond were written in.
    seq: int8('seq').notNull().generatedAlwaysAsIdentity(),
    // 0071: its author changed its words, or deleted it. A deleted one has none.
    editedAt: int8('edited_at'),
    deletedAt: int8('deleted_at'),
    // Whether it named an agent when it was sent, from its first edit on.
    sentWithHandles: boolean('sent_with_handles'),
    // 0079, 0090: why the agent that wrote it was called, when no one had mentioned it.
    picked: text('picked', { enum: ['lead', 'auto'] }),
    pickedWhy: text('picked_why'),
    // 0096: the web pages an agent read for its answer.
    webPages: text('web_pages').array(),
    // 0100: what it searched the web for, as it went out.
    webSearches: text('web_searches').array()
  },
  (t) => [
    check('messages_deleted', sql.raw(`((deleted_at IS NULL) OR ((text = ''::text) AND (edited_at IS NULL)))`)),
    check('messages_picked_check', sql.raw(`((picked IS NULL) OR ((author_kind = 'agent'::text) AND (picked = ANY (ARRAY['lead'::text, 'auto'::text]))))`)),
    check('messages_picked_why_check', PICKED_WHY_CHECK),
    check('messages_web_pages_check', sql.raw(`((web_pages IS NULL) OR ((author_kind = 'agent'::text) AND (cardinality(web_pages) >= 1) AND (cardinality(web_pages) <= 12)))`)),
    check('messages_web_searches_check', sql.raw(`((web_searches IS NULL) OR ((author_kind = 'agent'::text) AND (cardinality(web_searches) >= 1) AND (cardinality(web_searches) <= 12)))`)),
    check('messages_thread_summary', sql.raw('(((thread_summary IS NULL) AND (thread_summary_at IS NULL) AND (thread_summary_until IS NULL)) OR ((thread_id IS NULL) AND (thread_summary IS NOT NULL) AND (thread_summary_at IS NOT NULL) AND (thread_summary_until IS NOT NULL) AND (length(thread_summary) <= 20000)))')),
    index('messages_by_conversation').on(t.conversationId, t.at),
    // 0003: what a chat's opening reads.
    index('messages_timeline').on(t.conversationId, t.at.desc(), t.seq.desc()).where(sql.raw('(thread_id IS NULL)')),
    index('messages_recent_replies').on(t.conversationId, t.at.desc(), t.threadId).where(sql.raw('(thread_id IS NOT NULL)')),
    index('messages_by_thread').on(t.threadId).where(sql.raw('(thread_id IS NOT NULL)')),
    index('messages_routine_asks').on(t.conversationId, t.at).where(sql.raw(`(author_kind = 'routine'::text)`)),
    index('messages_by_person').on(t.authorId, t.conversationId, t.at).where(sql.raw(`(author_kind = 'person'::text)`))
  ]
)

export const readState = pgTable(
  'read_state',
  {
    personId: text('person_id').notNull().references(() => people.id),
    conversationId: text('conversation_id').notNull().references(() => conversations.id, { onDelete: 'cascade' }),
    readAt: int8('read_at').notNull()
  },
  (t) => [primaryKey({ columns: [t.personId, t.conversationId] })]
)

// 0002: one row per message a person has not read.
export const unread = pgTable(
  'unread',
  {
    personId: text('person_id').notNull().references(() => people.id),
    messageId: text('message_id').notNull().references(() => messages.id, { onDelete: 'cascade' })
  },
  (t) => [primaryKey({ columns: [t.personId, t.messageId] }), index('unread_by_message').on(t.messageId)]
)

// 0072: a message that calls a person by name, or answers in a thread they follow (notices.ts).
export const messageNotices = pgTable(
  'message_notices',
  {
    personId: text('person_id').notNull().references(() => people.id),
    messageId: text('message_id').notNull().references(() => messages.id, { onDelete: 'cascade' }),
    why: text('why', { enum: ['mention', 'reply'] }).notNull(),
    readAt: int8('read_at')
  },
  (t) => [
    primaryKey({ columns: [t.personId, t.messageId] }),
    check('message_notices_why_check', sql.raw(`(why = ANY (ARRAY['mention'::text, 'reply'::text]))`)),
    index('message_notices_by_message').on(t.messageId),
    index('message_notices_unread').on(t.personId).where(sql.raw('(read_at IS NULL)'))
  ]
)

export const routines = pgTable(
  'routines',
  {
    id: text('id').primaryKey(),
    name: text('name').notNull(),
    agentId: text('agent_id').notNull(),
    conversationId: text('conversation_id').notNull().references(() => conversations.id, { onDelete: 'cascade' }),
    owner: text('owner').references(() => people.id),
    scope: text('scope', { enum: ['me', 'channel'] }).notNull().default('me'),
    prompt: text('prompt').notNull(),
    days: text('days').notNull(),
    time: text('time').notNull(),
    schedule: jsonb('schedule').$type<import('../../shared/types').Schedule>(),
    enabled: boolean('enabled').notNull(),
    nextAt: int8('next_at'),
    lastAt: int8('last_at'),
    createdAt: int8('created_at').notNull(),
    // 0099: how many saves outdated its runs (outdatesRuns). A run goes on only while it is the one it began with.
    revision: integer('revision').notNull().default(0)
  },
  (t) => [
    check('routines_scope_check', sql.raw(`(scope = ANY (ARRAY['me'::text, 'channel'::text]))`)),
    check('routines_schedule_owner', sql.raw('((schedule IS NULL) OR (owner IS NOT NULL))')),
    index('routines_due').on(t.nextAt, t.id).where(sql.raw('(enabled AND (next_at IS NOT NULL))'))
  ]
)

export const routineWatchers = pgTable(
  'routine_watchers',
  {
    routineId: text('routine_id').notNull().references(() => routines.id, { onDelete: 'cascade' }),
    personId: text('person_id').notNull().references(() => people.id, { onDelete: 'cascade' })
  },
  (t) => [primaryKey({ columns: [t.routineId, t.personId] })]
)

// 0102: which sources its runs looked something up in, never what they read there (routine-used-sources.ts). The id of
// a folder or of a connector, and '' for the wiki.
export const routineUsedSources = pgTable(
  'routine_used_sources',
  {
    routineId: text('routine_id').notNull().references(() => routines.id, { onDelete: 'cascade' }),
    kind: text('kind', { enum: ['folder', 'service', 'wiki'] }).notNull(),
    sourceId: text('source_id').notNull()
  },
  (t) => [
    primaryKey({ columns: [t.routineId, t.kind, t.sourceId] }),
    check('routine_used_sources_kind_check', sql.raw(`(kind = ANY (ARRAY['folder'::text, 'service'::text, 'wiki'::text]))`)),
    check('routine_used_sources_id_check', sql.raw(`((kind = 'wiki'::text) = (source_id = ''::text))`))
  ]
)

// 0004: each change that took people out of a channel. No foreign key: a revocation of a conversation that is
// gone still counts.
export const channelRevocations = pgTable('channel_revocations', {
  id: text('id').primaryKey(),
  conversationId: text('conversation_id').notNull(),
  at: int8('at').notNull()
})

// 0046: the deletion also counts when the agent did not exist in the restored snapshot.
export const agentRevocations = pgTable('agent_revocations', {
  id: text('id').primaryKey(),
  agentId: text('agent_id').notNull(),
  at: int8('at').notNull()
})

// A list of text values as PostgreSQL prints it back.
const textArray = (keys: readonly string[]): string => `ARRAY[${keys.map((k) => `'${k}'::text`).join(', ')}]`
const ROLE_PERMISSIONS = ['post', 'talk_to_agents', 'dm_agents', 'create_channels', 'use_computers', 'invite_members', 'manage_agents', 'manage_members', 'manage_roles'] as const
const MEMBER_PERMISSIONS = ['post', 'talk_to_agents', 'dm_agents', 'create_channels', 'use_computers', 'invite_members', 'manage_agents'] as const

// 0005: custom roles and the permissions they give.
export const roles = pgTable(
  'roles',
  {
    id: text('id').primaryKey(),
    name: text('name').notNull(),
    permissions: text('permissions', { enum: ROLE_PERMISSIONS }).array().notNull().default([]),
    createdBy: text('created_by').references(() => people.id),
    createdAt: int8('created_at').notNull(),
    updatedAt: int8('updated_at').notNull()
  },
  () => [
    check('roles_name_check', sql.raw('((length(name) >= 1) AND (length(name) <= 40))')),
    check('roles_permissions_check', sql.raw(`(permissions <@ ${textArray(ROLE_PERMISSIONS)})`)),
    uniqueIndex('roles_by_name').on(sql.raw('lower(name)'))
  ]
)

export const personRoles = pgTable(
  'person_roles',
  {
    personId: text('person_id').notNull().references(() => people.id),
    roleId: text('role_id').notNull().references(() => roles.id, { onDelete: 'cascade' }),
    grantedBy: text('granted_by').references(() => people.id),
    grantedAt: int8('granted_at').notNull()
  },
  (t) => [primaryKey({ columns: [t.personId, t.roleId] }), index('person_roles_by_role').on(t.roleId)]
)

// 0005: one row, what every member holds without a role.
export const memberPermissions = pgTable(
  'member_permissions',
  {
    singleton: boolean('singleton').primaryKey().default(true),
    permissions: text('permissions', { enum: MEMBER_PERMISSIONS }).array().notNull(),
    updatedAt: int8('updated_at').notNull()
  },
  () => [
    check('member_permissions_singleton_check', sql.raw('singleton')),
    check('member_permissions_permissions_check', sql.raw(`(permissions <@ ${textArray(MEMBER_PERMISSIONS)})`))
  ]
)

// 0006: agents people talk to.
export const agents = pgTable(
  'agents',
  {
    id: text('id').primaryKey(),
    name: text('name').notNull(),
    handle: text('handle'),
    instructions: text('instructions').notNull().default(''),
    // 0061: what it is here, and how it looks; no look, the color made from its id.
    role: text('role').notNull().default(''),
    look: jsonb('look').$type<AgentLook>(),
    // 0064: how much its model thinks before it answers.
    effort: text('effort', { enum: AGENT_EFFORTS }).notNull().default('low'),
    createdBy: text('created_by').references(() => people.id),
    createdAt: int8('created_at').notNull(),
    updatedAt: int8('updated_at').notNull(),
    archivedAt: int8('archived_at'),
    // 0027: whether it reads the team wiki; none unless whoever manages agents turns it on.
    wiki: text('wiki').notNull().default('none'),
    // 0046: a deleted agent keeps its identity for history and releases its handle.
    deletedAt: int8('deleted_at'),
    // 0055: the AI provider and model it uses; unset, the installation's default.
    aiProvider: text('ai_provider', { enum: AI_PROVIDERS }),
    aiModel: text('ai_model'),
    aiAccount: text('ai_account'),
    // 0075: made and not released to the team yet; only whoever manages agents sees it.
    testing: boolean('testing').notNull().default(false),
    // 0096: whether it opens web pages; not unless the owner or an administrator turns it on.
    web: boolean('web').notNull().default(false),
    // 0100: whether it also searches the web, with the installation's key.
    webSearch: boolean('web_search').notNull().default(false)
  },
  (t) => [
    check('agents_ai_provider_check', oneOfProviders('ai_provider')),
    check('agents_ai_model_check', sql.raw(`(ai_model ~ ${AI_MODEL_CHECK})`)),
    check('agents_ai_account_check', sql.raw('((ai_account IS NULL) OR (ai_provider IS NOT NULL))')),
    check('agents_ai_check', sql.raw('((ai_provider IS NULL) = (ai_model IS NULL))')),
    check('agents_name_check', sql.raw('((length(name) >= 1) AND (length(name) <= 40))')),
    check('agents_handle_check', sql.raw(`(handle ~ '^[a-z0-9][a-z0-9_-]{1,31}$'::text)`)),
    check('agents_instructions_check', sql.raw('(length(instructions) <= 50000)')),
    check('agents_role_check', sql.raw('(length(role) <= 80)')),
    check('agents_look_check', sql.raw(`((jsonb_typeof(look) = 'object'::text) AND (length((look)::text) <= 8000))`)),
    check('agents_effort_check', sql.raw(`(effort = ANY (ARRAY['low'::text, 'medium'::text, 'high'::text]))`)),
    check('agents_wiki_check', sql.raw(`(wiki = ANY (ARRAY['none'::text, 'read'::text]))`)),
    check('agents_web_search_check', sql.raw('(web OR (NOT web_search))')),
    check('agents_deletion_check', sql.raw(`(((deleted_at IS NULL) AND (handle IS NOT NULL)) OR ((deleted_at IS NOT NULL) AND (archived_at IS NOT NULL) AND (handle IS NULL) AND (instructions = ''::text) AND (wiki = 'none'::text)))`)),
    uniqueIndex('agents_by_handle').on(t.handle),
    index('agents_in_test').on(t.id).where(sql.raw('testing'))
  ]
)

const REPLY_STATUSES = ['pending', 'running', 'done', 'failed', 'refused', 'cancelled'] as const
const REPLY_REASONS = ['not-configured', 'timeout', 'rate-limited', 'unavailable', 'rejected', 'refusal', 'incomplete', 'empty', 'network', 'interrupted', 'revoked', 'provider-unavailable', 'files-unsupported', 'signed-out', 'plan-limit', 'program-missing', 'account-managed', 'account-private', 'spending-limit', 'page-edited'] as const

// 0006, 0034: one first reply per message and agent, then at most one successor per attempt.
export const agentReplies = pgTable(
  'agent_replies',
  {
    id: text('id').primaryKey(),
    agentId: text('agent_id').notNull().references(() => agents.id),
    conversationId: text('conversation_id').notNull().references(() => conversations.id, { onDelete: 'cascade' }),
    requestId: text('request_id').notNull().references(() => messages.id, { onDelete: 'cascade' }),
    requestedBy: text('requested_by').notNull().references(() => people.id),
    threadId: text('thread_id'),
    status: text('status', { enum: REPLY_STATUSES }).notNull().default('pending'),
    reason: text('reason', { enum: REPLY_REASONS }),
    answerId: text('answer_id').references(() => messages.id, { onDelete: 'set null' }),
    // 0010: whether the calling message's pictures and PDFs go with it (src/shared/agent-files.ts).
    sharesFiles: boolean('shares_files').notNull().default(false),
    // 0094: whether every file of it does, to the agent's computer (docs/agent-computers.md).
    sharesAnyFile: boolean('shares_any_file').notNull().default(false),
    sharesPersonalDocs: boolean('shares_personal_docs').notNull().default(false),
    // 0100: whether the person asked for a search with it, and what went out (src/core/postgres/web-search.ts).
    searchesWeb: boolean('searches_web').notNull().default(false),
    webSearches: text('web_searches').array(),
    parentReplyId: text('parent_reply_id'),
    truncated: boolean('truncated').notNull().default(false),
    retryNote: text('retry_note'),
    // 0079, 0090: why this agent, when no one had mentioned it.
    picked: text('picked', { enum: ['lead', 'auto', 'choosing'] }),
    pickedWhy: text('picked_why'),
    createdAt: int8('created_at').notNull(),
    startedAt: int8('started_at'),
    finishedAt: int8('finished_at')
  },
  (t) => [
    index('agent_replies_request').on(t.requestId),
    index('agent_replies_conversation').on(t.conversationId, t.createdAt),
    index('agent_replies_answer').on(t.answerId).where(sql.raw('(answer_id IS NOT NULL)')),
    index('agent_replies_finished').on(t.finishedAt).where(sql.raw('(finished_at IS NOT NULL)')),
    uniqueIndex('agent_replies_first_attempt').on(t.requestId, t.agentId).where(sql.raw('(parent_reply_id IS NULL)')),
    unique('agent_replies_parent_reply_id_key').on(t.parentReplyId),
    foreignKey({ columns: [t.parentReplyId], foreignColumns: [t.id] }).onDelete('cascade'),
    check('agent_replies_picked_check', sql.raw(`(picked = ANY (ARRAY['lead'::text, 'auto'::text, 'choosing'::text]))`)),
    check('agent_replies_picked_why_check', PICKED_WHY_CHECK),
    check('agent_replies_parent_check', sql.raw('(parent_reply_id <> id)')),
    check('agent_replies_truncated_check', sql.raw(`((NOT truncated) OR (status = 'done'::text))`)),
    check('agent_replies_retry_note_check', sql.raw('((retry_note IS NULL) OR ((parent_reply_id IS NOT NULL) AND ((length(retry_note) >= 1) AND (length(retry_note) <= 1000))))')),
    check('agent_replies_sharing_check', sql.raw('((parent_reply_id IS NULL) OR ((NOT shares_files) AND (NOT shares_personal_docs)))')),
    check('agent_replies_any_file_check', sql.raw('(shares_files OR (NOT shares_any_file))')),
    check('agent_replies_searches_web_check', sql.raw('((parent_reply_id IS NULL) OR (NOT searches_web))')),
    check('agent_replies_web_searches_check', sql.raw('((web_searches IS NULL) OR (searches_web AND (cardinality(web_searches) >= 1) AND (cardinality(web_searches) <= 12)))')),
    check('agent_replies_status_check', sql.raw(`(status = ANY (${textArray(REPLY_STATUSES)}))`)),
    check('agent_replies_reason_check', sql.raw(`(reason = ANY (${textArray(REPLY_REASONS)}))`)),
    check('agent_replies_check', sql.raw(`((status = ANY (ARRAY['failed'::text, 'refused'::text])) = (reason IS NOT NULL))`)),
    index('agent_replies_open').on(t.createdAt, t.id).where(sql.raw(`(status = ANY (ARRAY['pending'::text, 'running'::text]))`)),
    index('agent_replies_open_by_person').on(t.requestedBy).where(sql.raw(`(status = ANY (ARRAY['pending'::text, 'running'::text]))`))
  ]
)

// 0040: the service calls of each reply attempt, without their content.
const RECEIPT_TOOLS = ['create_channel', 'create_task', 'create_routine', 'create_wiki_page', 'edit_wiki_page', 'create_document', 'remember', 'ask_question', 'wiki_index', 'wiki_search', 'wiki_read', 'docs_list', 'docs_search', 'docs_read', 'list_skills', 'read_skill', 'search_memories', 'search_threads', 'read_thread', ...SERVICE_TOOL_NAMES, 'make_file', 'run_code', 'web_read', 'web_search', 'web_open'] as const
// One tool a round asked for, by its name alone, and whether its arguments made sense.
export interface ReceiptCall {
  tool: (typeof RECEIPT_TOOLS)[number]
  status: 'ok' | 'failed'
}
export const replyReceipts = pgTable(
  'reply_receipts',
  {
    replyId: text('reply_id').notNull().references(() => agentReplies.id, { onDelete: 'cascade' }),
    round: integer('round').notNull(),
    model: text('model').notNull(),
    tokens: integer('tokens'),
    ms: int8('ms').notNull(),
    tool: text('tool', { enum: RECEIPT_TOOLS }),
    status: text('status', { enum: ['ok', 'failed'] }).notNull(),
    // 0055
    provider: text('provider', { enum: AI_PROVIDERS }),
    // 0068: an ai_accounts id, or the one an account since removed had
    account: text('account'),
    // 0089: what the round asked for when it was more than one tool. `tool` is unset then, and `status` says only whether the service answered.
    calls: jsonb('calls').$type<ReceiptCall[]>()
  },
  (t) => [
    primaryKey({ columns: [t.replyId, t.round] }),
    check('reply_receipts_provider_check', oneOfProviders('provider')),
    check('reply_receipts_round_check', sql.raw('(round >= 1)')),
    check('reply_receipts_model_check', sql.raw(`(model ~ ${AI_MODEL_CHECK})`)),
    check('reply_receipts_tokens_check', sql.raw('(tokens >= 0)')),
    check('reply_receipts_ms_check', sql.raw('(ms >= 0)')),
    check('reply_receipts_tool_check', sql.raw(`(tool = ANY (${textArray(RECEIPT_TOOLS)}))`)),
    check('reply_receipts_status_check', sql.raw(`(status = ANY (ARRAY['ok'::text, 'failed'::text]))`)),
    check('reply_receipts_calls_check', sql.raw(`((calls IS NULL) OR ((jsonb_typeof(calls) = 'array'::text) AND (tool IS NULL)))`))
  ]
)

// 0101: what a person asked to have made with an id of the page's own, by the ids of what was made (made-once.ts).
export const madeReceipts = pgTable(
  'made_receipts',
  {
    personId: text('person_id').notNull().references(() => people.id, { onDelete: 'cascade' }),
    method: text('method').notNull(),
    clientId: text('client_id').notNull(),
    contentHash: text('content_hash').notNull(),
    made: text('made').array().notNull().default(sql.raw("'{}'::text[]")),
    at: int8('at').notNull()
  },
  (t) => [
    primaryKey({ columns: [t.personId, t.method, t.clientId] }),
    check('made_receipts_method_check', sql.raw('((length(method) >= 1) AND (length(method) <= 100))')),
    check('made_receipts_client_id_check', sql.raw('((length(client_id) >= 1) AND (length(client_id) <= 100))')),
    check('made_receipts_content_hash_check', sql.raw('(length(content_hash) = 64)'))
  ]
)

// 0007: a person's message sent with an id of the page's own, by person, conversation and that id: which message it
// wrote and a digest of what was sent (message-receipts.ts), never the text or the bytes.
export const messageReceipts = pgTable(
  'message_receipts',
  {
    personId: text('person_id').notNull().references(() => people.id, { onDelete: 'cascade' }),
    conversationId: text('conversation_id').notNull().references(() => conversations.id, { onDelete: 'cascade' }),
    clientId: text('client_id').notNull(),
    messageId: text('message_id').references(() => messages.id, { onDelete: 'set null' }),
    // 0071: none once the message was edited or deleted.
    contentHash: text('content_hash'),
    at: int8('at').notNull()
  },
  (t) => [
    primaryKey({ columns: [t.personId, t.conversationId, t.clientId] }),
    check('message_receipts_client_id_check', sql.raw('((length(client_id) >= 1) AND (length(client_id) <= 100))')),
    check('message_receipts_content_hash_check', sql.raw('(length(content_hash) = 64)')),
    uniqueIndex('message_receipts_by_message').on(t.messageId),
    uniqueIndex('message_receipts_by_task').on(t.personId, t.clientId).where(sql.raw("(client_id ~~ 'task %'::text)"))
  ]
)

// Bytes as PostgreSQL's bytea, read as a Buffer (pg's own reading).
const bytea = customType<{ data: Buffer; driverData: Buffer }>({ dataType: () => 'bytea' })
const ATTACHMENT_KINDS = ['image', 'pdf', 'text', 'csv', 'file'] as const

// 0008: a picture or a file a person attached to their message, or a file an agent made with its answer, with its bytes. Only the download reads `data`.
export const messageAttachments = pgTable(
  'message_attachments',
  {
    id: text('id').primaryKey(),
    messageId: text('message_id').notNull().references(() => messages.id, { onDelete: 'cascade' }),
    ordinal: integer('ordinal').notNull(),
    kind: text('kind', { enum: ATTACHMENT_KINDS }).notNull(),
    name: text('name').notNull(),
    mime: text('mime').notNull(),
    size: integer('size').notNull(),
    data: bytea('data').notNull(),
    createdAt: int8('created_at').notNull()
  },
  (t) => [
    check('message_attachments_ordinal_check', sql.raw('((ordinal >= 0) AND (ordinal <= 5))')),
    check('message_attachments_kind_check', sql.raw(`(kind = ANY (${textArray(ATTACHMENT_KINDS)}))`)),
    check('message_attachments_name_check', sql.raw('((length(name) >= 1) AND (length(name) <= 120))')),
    check('message_attachments_size_check', sql.raw('((size >= 1) AND (size <= 5242880))')),
    check('message_attachments_check', sql.raw('(octet_length(data) = size)')),
    uniqueIndex('message_attachments_by_message').on(t.messageId, t.ordinal)
  ]
)

// 0069: a person's reactions to a message (src/shared/reactions.ts).
export const messageReactions = pgTable(
  'message_reactions',
  {
    messageId: text('message_id').notNull().references(() => messages.id, { onDelete: 'cascade' }),
    personId: text('person_id').notNull().references(() => people.id),
    emoji: text('emoji').notNull(),
    at: int8('at').notNull()
  },
  (t) => [
    primaryKey({ columns: [t.messageId, t.personId, t.emoji] }),
    check('message_reactions_emoji_check', sql.raw('((length(emoji) >= 1) AND (length(emoji) <= 16))')),
    index('message_reactions_by_person').on(t.personId)
  ]
)

const PROPOSAL_TOOLS = ['create_channel', 'create_task', 'create_routine', 'create_wiki_page', 'edit_wiki_page', 'create_document', 'remember', 'service_propose'] as const

// 0009, 0057, 0077, 0080, 0086, 0093, 0097: a tool an agent's answer proposed (src/shared/tool-approvals.ts), and the decision of whoever asked.
export const toolApprovals = pgTable(
  'tool_approvals',
  {
    id: text('id').primaryKey(),
    replyId: text('reply_id')
      .notNull()
      .references(() => agentReplies.id, { onDelete: 'cascade' }),
    agentId: text('agent_id').notNull().references(() => agents.id),
    conversationId: text('conversation_id').notNull().references(() => conversations.id, { onDelete: 'cascade' }),
    requestedBy: text('requested_by').notNull().references(() => people.id),
    tool: text('tool', { enum: PROPOSAL_TOOLS }).notNull(),
    args: jsonb('args').$type<Proposal['args']>().notNull(),
    status: text('status', { enum: PROPOSAL_STATUSES }).notNull().default('pending'),
    channelId: text('channel_id').references(() => conversations.id, { onDelete: 'set null' }),
    createdAt: int8('created_at').notNull(),
    expiresAt: int8('expires_at').notNull(),
    decidedAt: int8('decided_at'),
    decidedBy: text('decided_by').references(() => people.id)
  },
  (t) => [
    unique('tool_approvals_reply_id_key').on(t.replyId),
    check('tool_approvals_tool_check', sql.raw(`(tool = ANY (${textArray(PROPOSAL_TOOLS)}))`)),
    check('tool_approvals_status_check', sql.raw(`(status = ANY (${textArray(PROPOSAL_STATUSES)}))`)),
    check('tool_approvals_check', sql.raw(`((status = 'pending'::text) = (decided_at IS NULL))`)),
    check('tool_approvals_check1', sql.raw('(expires_at > created_at)')),
    index('tool_approvals_by_person').on(t.requestedBy, t.conversationId)
  ]
)

// 0086: what an agent keeps of a conversation, once a person there approved it (agent-memories.ts).
export const agentMemories = pgTable(
  'agent_memories',
  {
    id: text('id').primaryKey(),
    agentId: text('agent_id').notNull().references(() => agents.id),
    conversationId: text('conversation_id').notNull().references(() => conversations.id, { onDelete: 'cascade' }),
    messageId: text('message_id').notNull().references(() => messages.id, { onDelete: 'cascade' }),
    body: text('body').notNull(),
    readAt: int8('read_at').notNull(),
    readSeq: int8('read_seq'),
    keptBy: text('kept_by').notNull().references(() => people.id),
    keptAt: int8('kept_at').notNull(),
    editedBy: text('edited_by').references(() => people.id),
    editedAt: int8('edited_at')
  },
  (t) => [
    check('agent_memories_body_check', sql.raw('((length(body) >= 1) AND (length(body) <= 500))')),
    check('agent_memories_check', sql.raw('((edited_by IS NULL) = (edited_at IS NULL))')),
    index('agent_memories_by_agent').on(t.agentId, t.conversationId),
    index('agent_memories_by_conversation').on(t.conversationId),
    index('agent_memories_by_message').on(t.messageId)
  ]
)

// 0013: the personal to-do list on the board.
export const tasks = pgTable(
  'tasks',
  {
    id: text('id').primaryKey(),
    owner: text('owner').notNull().references(() => people.id, { onDelete: 'cascade' }),
    title: text('title').notNull(),
    notes: text('notes'),
    agentId: text('agent_id').references(() => agents.id),
    conversationId: text('conversation_id').references(() => conversations.id),
    deletedConversationId: text('deleted_conversation_id'),
    dueAt: int8('due_at'),
    position: doublePrecision('position').notNull(),
    createdAt: int8('created_at').notNull()
  },
  (t) => [
    check('tasks_title_check', sql.raw('((length(title) >= 1) AND (length(title) <= 300))')),
    check('tasks_notes_check', sql.raw('(length(notes) <= 8000)')),
    check('tasks_one_destination', sql.raw('((conversation_id IS NULL) OR (deleted_conversation_id IS NULL))')),
    check('tasks_due_at_check', sql.raw("((due_at > 0) AND (due_at <= '8640000000000000'::bigint))")),
    check('tasks_position_check', sql.raw("((\"position\" > '-Infinity'::double precision) AND (\"position\" < 'Infinity'::double precision))")),
    index('tasks_by_conversation').on(t.conversationId).where(sql.raw('(conversation_id IS NOT NULL)')),
    index('tasks_by_owner').on(t.owner, sql`${sql.identifier(t.position.name)}`, t.createdAt, t.id)
  ]
)

// Private notes entered on the Memory page. The owner is the signed-in person.
export const personalMemories = pgTable(
  'personal_memories',
  {
    id: text('id').primaryKey(),
    owner: text('owner').notNull().references(() => people.id, { onDelete: 'cascade' }),
    body: text('body').notNull(),
    forgotten: boolean('forgotten').notNull().default(false),
    reason: text('reason'),
    createdAt: int8('created_at').notNull(),
    confirmedAt: int8('confirmed_at').notNull()
  },
  (t) => [
    check('personal_memories_body_check', sql.raw('((length(body) >= 1) AND (length(body) <= 5000))')),
    check('personal_memories_reason_check', sql.raw('(length(reason) <= 500)')),
    index('personal_memories_by_owner').on(t.owner, t.confirmedAt, t.id)
  ]
)

const QUESTION_STATES = ['open', 'answered', 'declined', 'expired', 'replaced', 'cancelled'] as const
export const agentQuestions = pgTable(
  'agent_questions',
  {
    id: text('id').primaryKey(),
    replyId: text('reply_id').notNull().references(() => agentReplies.id, { onDelete: 'cascade' }),
    agentId: text('agent_id').notNull().references(() => agents.id),
    conversationId: text('conversation_id').notNull().references(() => conversations.id, { onDelete: 'cascade' }),
    requestedBy: text('requested_by').notNull().references(() => people.id),
    messageId: text('message_id').notNull().references(() => messages.id, { onDelete: 'cascade' }),
    question: text('question').notNull(),
    choices: jsonb('choices').$type<string[]>().notNull().default(sql`'[]'::jsonb`),
    decisions: jsonb('decisions').$type<Decision[]>(),
    answers: jsonb('answers').$type<(Answer | null)[]>(),
    status: text('status', { enum: QUESTION_STATES }).notNull().default('open'),
    answerId: text('answer_id').references(() => messages.id, { onDelete: 'set null' }),
    createdAt: int8('created_at').notNull(),
    expiresAt: int8('expires_at').notNull(),
    closedAt: int8('closed_at')
  },
  (t) => [
    unique('agent_questions_reply_id_key').on(t.replyId),
    check('agent_questions_question_check', sql.raw(`(((length(question) >= 1) AND (length(question) <= 300)) OR ((question = ''::text) AND (status = 'cancelled'::text)))`)),
    check('agent_questions_choices_check', sql.raw(`((jsonb_typeof(choices) = 'array'::text) AND (jsonb_array_length(choices) <= 4))`)),
    check('agent_questions_decisions_check', sql.raw(`((jsonb_typeof(decisions) = 'array'::text) AND ((jsonb_array_length(decisions) >= 1) AND (jsonb_array_length(decisions) <= 4)))`)),
    check('agent_questions_answers_check', sql.raw(`((answers IS NULL) OR ((decisions IS NOT NULL) AND (jsonb_typeof(answers) = 'array'::text) AND (jsonb_array_length(answers) = jsonb_array_length(decisions))))`)),
    uniqueIndex('agent_questions_by_message').on(t.messageId),
    check('agent_questions_status_check', sql.raw(`(status = ANY (${textArray(QUESTION_STATES)}))`)),
    check('agent_questions_check', sql.raw(`((status = 'open'::text) = (closed_at IS NULL))`)),
    check('agent_questions_check1', sql.raw(`((status = ANY (ARRAY['answered'::text, 'declined'::text])) OR (answer_id IS NULL))`)),
    check('agent_questions_check2', sql.raw('(expires_at > created_at)')),
    uniqueIndex('agent_questions_open').on(t.conversationId, t.requestedBy).where(sql.raw("(status = 'open'::text)")),
    index('agent_questions_by_person').on(t.requestedBy, t.conversationId),
    index('agent_questions_by_answer').on(t.answerId).where(sql.raw('(answer_id IS NOT NULL)'))
  ]
)

export { documentArrivals, documentDates, documentFolders, documentFolderAccess, documentFolderAgentAccess, documentAttachments, documents, documentEvents } from './documents-schema'
export { documentVersions } from './document-versions-schema'
export { wikiPages, wikiVersions } from './wiki-schema'
export { wikiSources, wikiInstructions } from './wiki-sources-schema'
export { wikiChanges } from './wiki-changes-schema'
export { wikiReviewState, wikiFindings } from './wiki-review-schema'

export { aiAccounts, aiConnections, aiDefault, aiLimit, aiMonths, aiUsage } from './ai-schema'
export { connectors, connectorTools } from './connectors-schema'
export { runners } from './computers-schema'
export { webSearch } from './web-search-schema'
// 0091: the agents that may run code on a computer. No row: it may not.
export const computerAccess = pgTable('computer_access', {
  agentId: text('agent_id')
    .primaryKey()
    .references(() => agents.id, { onDelete: 'cascade' }),
  grantedAt: int8('granted_at').notNull()
})
// 0056: what each agent may do with a connector. No row: nothing.
export const connectorAccess = pgTable(
  'connector_access',
  {
    connectorId: text('connector_id')
      .notNull()
      .references(() => connectors.id, { onDelete: 'cascade' }),
    agentId: text('agent_id')
      .notNull()
      .references(() => agents.id, { onDelete: 'cascade' }),
    level: text('level', { enum: CONNECTION_LEVELS }).notNull(),
    grantedAt: int8('granted_at').notNull()
  },
  (t) => [
    primaryKey({ columns: [t.connectorId, t.agentId] }),
    index('connector_access_by_agent').on(t.agentId),
    check('connector_access_level_check', sql.raw(`(level = ANY (${textArray(CONNECTION_LEVELS)}))`))
  ]
)

// ---------- 0095: the browsers agents use (docs/adr/0017) ----------

// Each belongs to one agent. heldBy, personId and until, all unset: nobody has it.
export const browserSessions = pgTable(
  'browser_sessions',
  {
    agentId: text('agent_id')
      .notNull()
      .references(() => agents.id, { onDelete: 'cascade' }),
    createdAt: int8('created_at').notNull(),
    heldBy: text('held_by', { enum: BROWSER_HANDS }),
    id: text('id').primaryKey(),
    name: text('name').notNull(),
    personId: text('person_id').references(() => people.id),
    sites: text('sites').array().notNull(),
    turn: int8('turn').notNull().default(0),
    until: int8('until'),
    updatedAt: int8('updated_at').notNull(),
  },
  (t) => [
    uniqueIndex('browser_sessions_by_name').on(t.agentId, sql.raw('lower(name)')),
    check(
      'browser_sessions_name_check',
      sql.raw('((length(name) >= 1) AND (length(name) <= 60))')
    ),
    check(
      'browser_sessions_sites_check',
      sql.raw('((cardinality(sites) >= 1) AND (cardinality(sites) <= 20))')
    ),
    check('browser_sessions_turn_check', sql.raw('(turn >= 0)')),
    check(
      'browser_sessions_held_by_check',
      sql.raw("(held_by = ANY (ARRAY['agent'::text, 'person'::text]))")
    ),
    check(
      'browser_sessions_held_check',
      sql.raw(
        '(num_nulls(held_by, person_id, until) = ANY (ARRAY[0, 3]))'
      )
    ),
  ]
)

// Who may use a session, with browserSessionTeams (teams-schema.ts). No row: nobody.
export const browserSessionPeople = pgTable(
  'browser_session_people',
  {
    personId: text('person_id')
      .notNull()
      .references(() => people.id),
    sessionId: text('session_id')
      .notNull()
      .references(() => browserSessions.id, { onDelete: 'cascade' }),
  },
  (t) => [
    primaryKey({ columns: [t.sessionId, t.personId] }),
    index('browser_session_people_by_person').on(t.personId),
  ]
)

// ---------- 0062: signing in with a code sent by email (docs/adr/0013) ----------

const EMAIL_CODE_PURPOSES = ['sign-in', 'confirm'] as const
// 0073 added 'invite'.
const EMAIL_KINDS = ['sign-in', 'confirm', 'changed', 'invite'] as const
const ADDRESS_LENGTH = '((length(email) >= 3) AND (length(email) <= 254))'

export const personEmails = pgTable(
  'person_emails',
  {
    confirmedAt: int8('confirmed_at').notNull(),
    email: text('email').notNull(),
    personId: text('person_id').primaryKey().references(() => people.id),
  },
  (t) => [
    unique('person_emails_email_key').on(t.email),
    check(
      'person_emails_email_check',
      sql.raw(`(${ADDRESS_LENGTH} AND (email = lower(email)))`)
    ),
  ]
)

export const emailCodes = pgTable(
  'email_codes',
  {
    attempts: integer('attempts').notNull().default(0),
    codeHash: text('code_hash').notNull(),
    createdAt: int8('created_at').notNull(),
    email: text('email').notNull(),
    expiresAt: int8('expires_at').notNull(),
    id: text('id').primaryKey(),
    lang: text('lang').notNull(),
    personId: text('person_id').references(() => people.id),
    provenAt: int8('proven_at'),
    purpose: text('purpose', { enum: EMAIL_CODE_PURPOSES }).notNull(),
    unsent: boolean('unsent').notNull().default(false),
  },
  (t) => [
    check('email_codes_attempts_check', sql.raw('(attempts >= 0)')),
    check('email_codes_email_check', sql.raw(ADDRESS_LENGTH)),
    check(
      'email_codes_purpose_check',
      sql.raw(`(purpose = ANY (${textArray(EMAIL_CODE_PURPOSES)}))`)
    ),
    check(
      'email_codes_check',
      sql.raw("((purpose = 'confirm'::text) = (person_id IS NOT NULL))")
    ),
    check('email_codes_check1', sql.raw('(expires_at > created_at)')),
    index('email_codes_by_expiry').on(t.expiresAt),
    index('email_codes_by_person')
      .on(t.personId)
      .where(sql.raw('(person_id IS NOT NULL)')),
  ]
)

export const emailOutbox = pgTable(
  'email_outbox',
  {
    attempts: integer('attempts').notNull().default(0),
    codeId: text('code_id').references(() => emailCodes.id, {
      onDelete: 'cascade',
    }),
    createdAt: int8('created_at').notNull(),
    email: text('email').notNull(),
    expiresAt: int8('expires_at').notNull(),
    id: text('id').primaryKey(),
    // 0073
    inviteId: text('invite_id').references(() => invites.hash, {
      onDelete: 'cascade',
    }),
    kind: text('kind', { enum: EMAIL_KINDS }).notNull(),
    lang: text('lang').notNull(),
    nextAt: int8('next_at').notNull(),
    personId: text('person_id').references(() => people.id),
    sealed: text('sealed').notNull(),
  },
  (t) => [
    check('email_outbox_attempts_check', sql.raw('(attempts >= 0)')),
    check('email_outbox_email_check', sql.raw(ADDRESS_LENGTH)),
    check(
      'email_outbox_kind_check',
      sql.raw(`(kind = ANY (${textArray(EMAIL_KINDS)}))`)
    ),
    check(
      'email_outbox_check',
      sql.raw(
        "((kind = ANY (ARRAY['sign-in'::text, 'confirm'::text])) = (code_id IS NOT NULL))"
      )
    ),
    check(
      'email_outbox_invite_check',
      sql.raw("((kind = 'invite'::text) = (invite_id IS NOT NULL))")
    ),
    index('email_outbox_next').on(t.nextAt),
    index('email_outbox_by_code')
      .on(t.codeId)
      .where(sql.raw('(code_id IS NOT NULL)')),
    uniqueIndex('email_outbox_by_invite')
      .on(t.inviteId)
      .where(sql.raw('(invite_id IS NOT NULL)')),
  ]
)

export const knownBrowsers = pgTable(
  'known_browsers',
  {
    createdAt: int8('created_at').notNull(),
    id: text('id').primaryKey(),
    keyHash: text('key_hash').notNull(),
    personId: text('person_id').notNull().references(() => people.id),
  },
  (t) => [index('known_browsers_by_person').on(t.personId)]
)

export const emailLimits = pgTable(
  'email_limits',
  {
    key: text('key').primaryKey(),
    n: integer('n').notNull(),
    since: int8('since').notNull(),
  },
  (t) => [
    check('email_limits_n_check', sql.raw('(n > 0)')),
    index('email_limits_since').on(t.since),
  ]
)

// 0076: signing in with the company's account (docs/adr/0014).
export const companySignIn = pgTable(
  'company_sign_in',
  {
    clientId: text('client_id').notNull(),
    connectedAt: int8('connected_at').notNull(),
    issuer: text('issuer').notNull(),
    sealed: text('sealed'),
    singleton: boolean('singleton').primaryKey().default(true),
  },
  () => [
    check('company_sign_in_singleton_check', sql.raw('singleton')),
    check(
      'company_sign_in_issuer_check',
      sql.raw('((length(issuer) >= 1) AND (length(issuer) <= 500))')
    ),
    check(
      'company_sign_in_client_id_check',
      sql.raw('((length(client_id) >= 1) AND (length(client_id) <= 500))')
    ),
  ]
)

export const companyAccounts = pgTable(
  'company_accounts',
  {
    account: text('account'),
    issuer: text('issuer').notNull(),
    linkedAt: int8('linked_at').notNull(),
    personId: text('person_id').primaryKey().references(() => people.id),
    subject: text('subject').notNull(),
  },
  (t) => [
    unique('company_accounts_issuer_subject_key').on(t.issuer, t.subject),
    check(
      'company_accounts_subject_check',
      sql.raw('((length(subject) >= 1) AND (length(subject) <= 255))')
    ),
  ]
)

// 0082: the calls in progress and who is in them (calls.ts).
export const calls = pgTable(
  'calls',
  {
    conversationId: text('conversation_id').unique().references(() => conversations.id, { onDelete: 'set null' }),
    id: text('id').primaryKey(),
    startedAt: int8('started_at').notNull(),
    startedBy: text('started_by').notNull().references(() => people.id),
    state: text('state', { enum: ['opening', 'open', 'ending'] }).notNull(),
  },
  () => [
    check('calls_state_check', sql.raw("(state = ANY (ARRAY['opening'::text, 'open'::text, 'ending'::text]))")),
    check('calls_somewhere', sql.raw("((conversation_id IS NOT NULL) OR (state = 'ending'::text))")),
  ]
)

export const callPeople = pgTable(
  'call_people',
  {
    callId: text('call_id').notNull().references(() => calls.id, { onDelete: 'cascade' }),
    device: text('device'),
    entry: text('entry'),
    joinedAt: int8('joined_at'),
    personId: text('person_id').notNull().references(() => people.id),
    ringsUntil: int8('rings_until'),
  },
  (t) => [
    primaryKey({ columns: [t.callId, t.personId] }),
    check('call_people_joined_or_ringing', sql.raw('((joined_at IS NULL) <> (rings_until IS NULL))')),
    check('call_people_device', sql.raw('((device IS NULL) OR (joined_at IS NOT NULL))')),
    check('call_people_entry', sql.raw('((entry IS NULL) = (joined_at IS NULL))')),
  ]
)

// 0098: what was said in a call with an agent, and what was asked for there (agent-voice.ts).
export const spokenLines = pgTable(
  'spoken_lines',
  {
    byAgent: boolean('by_agent').notNull(),
    callId: text('call_id').notNull(),
    messageId: text('message_id').primaryKey().references(() => messages.id, { onDelete: 'cascade' }),
    startMs: integer('start_ms'),
  },
  (t) => [
    unique('spoken_lines_call_id_by_agent_start_ms_key').on(t.callId, t.byAgent, t.startMs),
    check('spoken_lines_start_ms_check', sql.raw('(start_ms >= 0)')),
  ]
)

export const callAsks = pgTable(
  'call_asks',
  {
    callId: text('call_id').notNull().references(() => calls.id, { onDelete: 'cascade' }),
    replyId: text('reply_id').primaryKey().references(() => agentReplies.id, { onDelete: 'cascade' }),
  },
  (t) => [index('call_asks_by_call').on(t.callId)]
)

export { channelSummaries } from './channel-summaries-schema'
export { skills, skillVersions } from './skills-schema'
export { teamCardComments, teamCards, teamColumns } from './team-board-schema'
export { browserSessionTeams, inviteTeams, teams, teamPeople, teamAgents, teamChannels } from './teams-schema'
export { whatsappNumbers, whatsappChats, whatsappAccess, whatsappMessages, whatsappEvents } from './whatsapp-schema'
