import { expect, it } from 'vitest'
import { uploadedSkill } from '../src/server/postgres-skills'
import { MAX_SERVER_SKILL_BYTES } from '../src/shared/skills'

const markdown = '---\nname: editing\ndescription: |\n  When writing\n  an outline\n---\nText'
const data = Buffer.from(markdown).toString('base64')
const name = 'SKILL.md'

it('imports a single inline Markdown recipe for all agents without linking a local path', () => {
  expect(uploadedSkill({ name, data })).toEqual({ name: 'editing', description: 'When writing an outline', body: 'Text', agents: [] })
})

it('rejects paths, archives, malformed base64, non-text files and oversized uploads', () => {
  for (const file of [
    { name: '../SKILL.md', data }, { name: 'a.skill', data },
    { name, data: data + '!' }, { name, data: Buffer.from([255]).toString('base64') },
    { name, data: Buffer.from([0]).toString('base64') },
    { name, data: Buffer.alloc(MAX_SERVER_SKILL_BYTES + 1, 97).toString('base64') }
  ]) expect(() => uploadedSkill(file)).toThrow()
})
