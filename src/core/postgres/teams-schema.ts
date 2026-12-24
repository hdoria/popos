// 0053: teams of people and what each gives them (teams.ts).
import { bigint, boolean, index, pgTable, primaryKey, text } from 'drizzle-orm/pg-core'
import { agents, browserSessions, conversations, invites, people } from './schema'
import { teams } from './team-schema'

export { teams } from './team-schema'

const int8 = (name: string) => bigint(name, { mode: 'number' })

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

// 0088: the teams whose people may use a browser session.
export const browserSessionTeams = pgTable(
  'browser_session_teams',
  {
    sessionId: text('session_id').notNull().references(() => browserSessions.id, { onDelete: 'cascade' }),
    teamId: text('team_id').notNull().references(() => teams.id, { onDelete: 'cascade' })
  },
  (t) => [primaryKey({ columns: [t.sessionId, t.teamId] }), index('browser_session_teams_by_team').on(t.teamId)]
)
