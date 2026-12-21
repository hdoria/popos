import type { Pool } from 'pg'
import { Refusal } from '../core/postgres/refusal'
import { PostgresSkills } from '../core/postgres/skills'
import { frontmatter } from '../core/skill-markdown'
import { L } from '../shared/lang'
import type { Params } from '../shared/rpc'
import { limitError, paramsError } from '../shared/rpc-shapes'
import { MAX_SERVER_SKILL_BYTES } from '../shared/skills'
import type { SkillInput } from '../shared/types'
import type { PostgresChatPages } from './postgres-chat'

type Method = 'listSkills' | 'saveSkill' | 'importSkill' | 'archiveSkill' | 'removeSkill' | 'skillVersions' | 'restoreSkill'

function checked<M extends Method>(method: M, params: unknown): Params<M> {
  const wrong = paramsError(method, params) ?? limitError(method, params)
  if (wrong) throw new Refusal(wrong)
  return params as Params<M>
}

function revision(at?: number): number {
  if (at === undefined) throw new Refusal(L('core.postgresTasks.invalid'))
  return at
}

// Parse a single uploaded text file in memory. A client cannot name a file
// on the server or unpack an archive in the installation's directory.
export function uploadedSkill({ name, data }: Params<'importSkill'>): SkillInput {
  const invalid = (): never => { throw new Refusal(L('shared.skills.markdownOnly')) }
  if (name !== 'SKILL.md' || !data || data.length > Math.ceil(MAX_SERVER_SKILL_BYTES / 3) * 4) return invalid()
  const bytes = Buffer.from(data, 'base64')
  if (bytes.length > MAX_SERVER_SKILL_BYTES || bytes.toString('base64') !== data) return invalid()
  let text: string
  try { text = new TextDecoder('utf-8', { fatal: true }).decode(bytes) } catch { return invalid() }
  if (text.includes('\0')) return invalid()
  const recipe = frontmatter(text)
  return { name: recipe.name ?? '', description: recipe.description ?? '', body: recipe.body, agents: [] }
}

export function serveSkills(pages: Pick<PostgresChatPages, 'register' | 'tell'>, pool: Pool): PostgresSkills {
  // Each reader has a different library. Never broadcast recipe text or assignments.
  const store = new PostgresSkills(pool, () => pages.tell({ type: 'skills_changed' }))
  pages.register('listSkills', ({ person, params }) => {
    checked('listSkills', params)
    return store.list(person.id)
  })
  pages.register('saveSkill', ({ person, params }) => {
    const { skill, expectedAt } = checked('saveSkill', params)
    return store.save(person.id, skill, expectedAt)
  })
  pages.register('importSkill', ({ person, params }) => store.save(person.id, uploadedSkill(checked('importSkill', params))))
  pages.register('skillVersions', ({ person, params }) => store.versions(person.id, checked('skillVersions', params).skillId))
  pages.register('restoreSkill', async ({ person, params }) => {
    const { skillId, versionId, expectedAt } = checked('restoreSkill', params)
    await store.restore(person.id, skillId, versionId, revision(expectedAt))
  })
  pages.register('archiveSkill', async ({ person, params }) => {
    const { id, archived, expectedAt } = checked('archiveSkill', params)
    await store.archive(person.id, id, archived, revision(expectedAt))
  })
  pages.register('removeSkill', ({ person, params }) => {
    const { id, expectedAt } = checked('removeSkill', params)
    return store.remove(person.id, id, revision(expectedAt))
  })
  return store
}
