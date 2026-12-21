// 0043_channel_summaries.sql
import { sql } from 'drizzle-orm'
import { bigint, check, jsonb, pgTable, text } from 'drizzle-orm/pg-core'
import { conversations } from './schema'

export type Membership = { id: string; since: number; after: number | null; kept: boolean }

export const channelSummaries = pgTable(
  'channel_summaries',
  {
    channelId: text('channel_id').primaryKey().references(() => conversations.id, { onDelete: 'cascade' }),
    body: text('body').notNull(),
    updatedAt: bigint('updated_at', { mode: 'number' }).notNull(),
    until: bigint('until_at', { mode: 'number' }),
    coveredIds: text('covered_ids').array(),
    originAt: bigint('origin_at', { mode: 'number' }).notNull(),
    originSeq: bigint('origin_seq', { mode: 'number' }),
    manualMembers: jsonb('manual_members').$type<Membership[]>()
  },
  () => [check('channel_summaries_body_check', sql.raw('(length(body) <= 20000)'))]
)
