// 0053: teams of people and what each gives them (teams.ts).
import { sql } from 'drizzle-orm'
import { bigint, boolean, check, index, pgTable, primaryKey, text, uniqueIndex } from 'drizzle-orm/pg-core'
import { agents, conversations, invites, people } from './schema'

const int8 = (name: string) => bigint(name, { mode: 'number' })

export const teams = pgTable(
  'teams',
  {
    id: text('id').primaryKey(),
    name: text('name').notNull(),
    createdBy: text('created_by').references(() => people.id),
    createdAt: int8('created_at').notNull(),
    updatedAt: int8('updated_at').notNull()
  },
  () => [
    check('teams_name_check', sql.raw('((length(name) >= 1) AND (length(name) <= 60))')),
    uniqueIndex('teams_by_name').on(sql.raw('lower(name)'))
  ]
)

export const teamPeople = pgTable(
  'team_people',
  {
    teamId: text('team_id').notNull().references(() => teams.id, { onDelete: 'cascade' }),
    personId: text('person_id').notNull().references(() => people.id),
    manager: boolean('manager').notNull().default(false),
    addedBy: text('added_by').references(() => people.id),
    addedAt: int8('added_at').notNull()
  },
  (t) => [primaryKey({ columns: [t.teamId, t.personId] }), index('team_people_by_person').on(t.personId)]
)

export const teamAgents = pgTable(
  'team_agents',
  {
    teamId: text('team_id').notNull().references(() => teams.id, { onDelete: 'cascade' }),
    agentId: text('agent_id').notNull().references(() => agents.id, { onDelete: 'cascade' }),
    grantedBy: text('granted_by').references(() => people.id),
    grantedAt: int8('granted_at').notNull()
  },
  (t) => [primaryKey({ columns: [t.teamId, t.agentId] }), index('team_agents_by_agent').on(t.agentId)]
)

export const teamChannels = pgTable(
  'team_channels',
  {
    teamId: text('team_id').notNull().references(() => teams.id, { onDelete: 'cascade' }),
    conversationId: text('conversation_id').notNull().references(() => conversations.id, { onDelete: 'cascade' }),
    grantedBy: text('granted_by').references(() => people.id),
    grantedAt: int8('granted_at').notNull()
  },
  (t) => [primaryKey({ columns: [t.teamId, t.conversationId] }), index('team_channels_by_conversation').on(t.conversationId)]
)

// 0066: the teams an invite puts whoever accepts it in (invite-teams.ts).
export const inviteTeams = pgTable(
  'invite_teams',
  {
    invite: text('invite').notNull().references(() => invites.hash, { onDelete: 'cascade' }),
    teamId: text('team_id').notNull().references(() => teams.id, { onDelete: 'cascade' })
  },
  (t) => [primaryKey({ columns: [t.invite, t.teamId] }), index('invite_teams_by_team').on(t.teamId)]
)
