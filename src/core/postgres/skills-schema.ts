// The tables in 0041_skills.sql. As in schema.ts, checks and partial index
// predicates use PostgreSQL's spelling so the catalog test compares them exactly.
import { sql } from 'drizzle-orm'
import { bigint, check, index, pgTable, text, uniqueIndex } from 'drizzle-orm/pg-core'
import { people } from './schema'

const int8 = (name: string) => bigint(name, { mode: 'number' })
const recipe = () => ({
  name: text('name').notNull(),
  description: text('description').notNull(),
  body: text('body').notNull()
})
const recipeChecks = (table: string) => [
  check(`${table}_name_check`, sql.raw('((length(name) >= 1) AND (length(name) <= 40))')),
  check(`${table}_description_check`, sql.raw('(length(description) > 0)')),
  check(`${table}_body_check`, sql.raw('((length(body) >= 1) AND (length(body) <= 1000000))'))
]

export const skills = pgTable(
  'skills',
  {
    id: text('id').primaryKey(),
    ...recipe(),
    agents: text('agents').array().notNull(),
    state: text('state', { enum: ['active', 'archived'] }).notNull(),
    createdAt: int8('created_at').notNull(),
    updatedAt: int8('updated_at').notNull()
  },
  (t) => [
    ...recipeChecks('skills'),
    check('skills_state_check', sql.raw(`(state = ANY (ARRAY['active'::text, 'archived'::text]))`)),
    uniqueIndex('skills_active_name').on(t.name).where(sql.raw(`(state = 'active'::text)`))
  ]
)

export const skillVersions = pgTable(
  'skill_versions',
  {
    id: int8('id').primaryKey().generatedAlwaysAsIdentity(),
    skillId: text('skill_id').notNull().references(() => skills.id, { onDelete: 'cascade' }),
    ...recipe(),
    by: text('person_id').notNull().references(() => people.id),
    at: int8('at').notNull()
  },
  (t) => [...recipeChecks('skill_versions'), index('skill_versions_by_skill').on(t.skillId, t.at, t.id)]
)
