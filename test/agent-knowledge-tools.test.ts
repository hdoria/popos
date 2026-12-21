import { describe, it, expect } from 'vitest'
import { READ_TOOLS, readCall } from '../src/shared/agent-knowledge-tools'

const offered = Object.keys(READ_TOOLS) as (keyof typeof READ_TOOLS)[]
const call = (name: string, args: unknown) => ({ name, arguments: JSON.stringify(args) })

describe('knowledge tools', () => {
  it('offers nine strict read tools with every argument required and no place to set access', () => {
    expect(offered.sort()).toEqual(['docs_list', 'docs_read', 'docs_search', 'list_skills', 'read_skill', 'search_memories', 'wiki_index', 'wiki_read', 'wiki_search'])
    for (const [name, spec] of Object.entries(READ_TOOLS)) {
      expect(spec).toMatchObject({ name, type: 'function', strict: true, parameters: { type: 'object', additionalProperties: false } })
      expect(spec.parameters.required).toEqual(Object.keys(spec.parameters.properties))
      for (const key of spec.parameters.required) expect(['page', 'document', 'query', 'folder', 'skill']).toContain(key)
    }
  })

  it('keeps the requested operation separate from who may read the answer', () => {
    for (const [name, args] of [
      ['list_skills', { query: '' }], ['read_skill', { skill: 'review' }],
      ['search_memories', { query: 'cupom campanha' }],
      ['wiki_index', {}], ['wiki_search', { query: 'Novidades' }], ['wiki_read', { page: 'A equipe' }],
      ['docs_list', { folder: null }], ['docs_list', { folder: 'f1' }],
      ['docs_search', { query: 'orçamento', folder: null }], ['docs_read', { document: 'a1' }]
    ] as const) {
      expect(readCall([call(name, args)], offered)).toEqual({ name, ...args })
      expect(readCall([call(name, args)], [])).toBeUndefined()
      expect(readCall([call(name, { ...args, owner: 'other' })], offered)).toBeUndefined()
    }
  })

  it('trims folder ids consistently when listing and searching', () => {
    expect(readCall([call('docs_search', { folder: ' f1 ', query: ' txt ' })], offered)).toEqual({ name: 'docs_search', folder: 'f1', query: 'txt' })
  })

  it('rejects multiple calls, extra arguments, empty values and malformed payloads', () => {
    const index = call('wiki_index', {})
    for (const requests of [
      [call('read_skill', { skill: 'path/to/file' })], [call('read_skill', { skill: 'private', agent: 'other' })],
      [call('search_memories', { query: '  ' })], [call('search_memories', { query: 'a'.repeat(201) })],
      [call('list_skills', { query: null })], [], [index, index], [index, call('create_channel', { name: 'test' })], [call('docs_read', { document: 'a1', version: 4 })],
      [call('docs_list', {})], [call('docs_search', { folder: 'missing' })], [call('docs_save', {})],
      [call('wiki_index', null)], [call('wiki_index', [])], [call('toString', {})], [{ name: 'wiki_index', arguments: '{' }]
    ]) expect(readCall(requests, offered)).toBeUndefined()
    for (const value of [null, 4, {}, [], '', '  ', 'q\u0000x', '\ud800', 'a'.repeat(1024)]) {
      expect(readCall([call('wiki_read', { page: value })], offered)).toBeUndefined()
      expect(readCall([call('docs_search', { folder: null, query: value })], offered)).toBeUndefined()
    }
  })
})
