// 0044_whatsapp.sql. Checks use the catalog's spelling (see schema.ts).
import { sql } from 'drizzle-orm'
import { bigint, boolean, check, foreignKey, index, jsonb, pgTable, primaryKey, text, uniqueIndex, uuid } from 'drizzle-orm/pg-core'
import type { WhatsAppSettings } from '../../shared/whatsapp'
import type { ChatAnchor } from '../whatsapp/store-types'
import { agents } from './schema'

const int8 = (name: string) => bigint(name, { mode: 'number' })
const contact = "'^[^@[:space:]]+@(s[.]whatsapp[.]net|lid)$'::text"

export const whatsappNumbers = pgTable(
  'whatsapp_numbers',
  {
    id: text('id').primaryKey(),
    revision: uuid('revision').defaultRandom().notNull(),
    name: text('name').notNull(),
    description: text('description').notNull(),
    phone: text('phone'),
    settings: jsonb('settings').$type<WhatsAppSettings>().notNull(),
    createdAt: int8('created_at').notNull()
  },
  () => [
    check('whatsapp_numbers_id_check', sql.raw("(id ~ '^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'::text)")),
    check('whatsapp_numbers_name_check', sql.raw('((length(name) >= 1) AND (length(name) <= 60))')),
    check('whatsapp_numbers_description_check', sql.raw('(length(description) <= 300)'))
  ]
)

const numberId = () => text('number_id').notNull().references(() => whatsappNumbers.id, { onDelete: 'cascade' })

export const whatsappChats = pgTable(
  'whatsapp_chats',
  {
    numberId: numberId(),
    id: text('id').notNull(),
    name: text('name').notNull().default(''),
    phone: text('phone'),
    lastAt: int8('last_at'),
    inboundAt: int8('inbound_at'),
    anchor: jsonb('anchor').$type<ChatAnchor>()
  },
  (t) => [
    primaryKey({ columns: [t.numberId, t.id] }),
    check('whatsapp_chats_id_check', sql.raw(`(id ~ ${contact})`))
  ]
)

export const whatsappAccess = pgTable(
  'whatsapp_access',
  {
    numberId: numberId(),
    agentId: text('agent_id').notNull().references(() => agents.id, { onDelete: 'cascade' }),
    chat: text('chat').notNull(),
    level: text('level', { enum: ['read', 'reply'] }).notNull(),
    send: text('send', { enum: ['ask', 'auto'] }).notNull()
  },
  (t) => [
    primaryKey({ columns: [t.numberId, t.agentId, t.chat] }),
    check('whatsapp_access_chat_check', sql.raw(`((chat = '*'::text) OR (chat ~ ${contact}))`)),
    check('whatsapp_access_level_check', sql.raw("(level = ANY (ARRAY['read'::text, 'reply'::text]))")),
    check('whatsapp_access_send_check', sql.raw("(send = ANY (ARRAY['ask'::text, 'auto'::text]))")),
    uniqueIndex('whatsapp_one_answerer').on(t.numberId, t.chat).where(sql.raw("(level = 'reply'::text)")),
    index('whatsapp_access_by_agent').on(t.agentId)
  ]
)

export const whatsappMessages = pgTable(
  'whatsapp_messages',
  {
    numberId: text('number_id').notNull(),
    chat: text('chat').notNull(),
    id: text('id').notNull(),
    seq: int8('seq').generatedAlwaysAsIdentity(),
    fromMe: boolean('from_me').notNull(),
    text: text('text').notNull(),
    at: int8('at').notNull(),
    agentId: text('agent_id').references(() => agents.id),
    first: boolean('first_contact').notNull().default(false),
    media: text('media', { enum: ['image', 'audio', 'video', 'document', 'sticker'] }),
    quotedId: text('quoted_id'),
    quotedText: text('quoted_text'),
    edited: boolean('edited').notNull().default(false),
    deleted: boolean('deleted').notNull().default(false)
  },
  (t) => [
    primaryKey({ columns: [t.numberId, t.chat, t.id] }),
    foreignKey({ columns: [t.numberId, t.chat], foreignColumns: [whatsappChats.numberId, whatsappChats.id] }).onDelete('cascade'),
    check('whatsapp_messages_media_check', sql.raw("(media = ANY (ARRAY['image'::text, 'audio'::text, 'video'::text, 'document'::text, 'sticker'::text]))")),
    index('whatsapp_messages_by_chat').on(t.numberId, t.chat, t.at, t.seq),
    index('whatsapp_messages_by_number').on(t.numberId, t.at),
    index('whatsapp_messages_by_time').on(t.at)
  ]
)

export const whatsappEvents = pgTable(
  'whatsapp_events',
  {
    numberId: numberId(),
    kind: text('kind', { enum: ['reaction', 'edit'] }).notNull(),
    at: int8('at').notNull()
  },
  (t) => [check('whatsapp_events_kind_check', sql.raw("(kind = ANY (ARRAY['reaction'::text, 'edit'::text]))")), index('whatsapp_events_by_number').on(t.numberId, t.kind, t.at)]
)
