import { describe, it, expect } from 'vitest'
import { READ_TOOLS, readCall } from '../src/shared/agent-knowledge-tools'
import { MAX_DOC_NAME, MAX_FOLDER_DEPTH } from '../src/shared/docs'

const offered = Object.keys(READ_TOOLS) as (keyof typeof READ_TOOLS)[]
const call = (name: string, args: unknown) => ({ name, arguments: JSON.stringify(args) })

describe('knowledge tools', () => {
  it('offers eleven strict read tools with every argument required and no place to set access', () => {
    expect(offered.sort()).toEqual(['docs_list', 'docs_read', 'docs_search', 'list_skills', 'read_skill', 'read_thread', 'search_memories', 'search_threads', 'wiki_index', 'wiki_read', 'wiki_search'])
    for (const [name, spec] of Object.entries(READ_TOOLS)) {
      expect(spec).toMatchObject({ name, type: 'function', strict: true, parameters: { type: 'object', additionalProperties: false } })
      expect(spec.parameters.required).toEqual(Object.keys(spec.parameters.properties))
      for (const key of spec.parameters.required) expect(['page', 'document', 'query', 'folder', 'skill', 'thread']).toContain(key)
    }
  })

  it('keeps the requested operation separate from who may read the answer', () => {
    for (const [name, args] of [
      ['list_skills', { query: '' }], ['read_skill', { skill: 'review' }],
      ['search_memories', { query: 'cupom campanha' }],
      ['search_threads', { query: 'reunião' }], ['read_thread', { thread: '2' }],
      ['wiki_index', {}], ['wiki_search', { query: 'Novidades' }], ['wiki_read', { page: 'A equipe' }],
      ['docs_list', { folder: null }], ['docs_list', { folder: 'f1' }],
      ['docs_search', { query: 'orçamento', folder: null }], ['docs_read', { document: 'a1' }]
    ] as const) {
      expect(readCall([call(name, args)], offered)).toEqual({ name, ...args })
      expect(readCall([call(name, args)], [])).toBeUndefined()
      expect(readCall([call(name, { ...args, owner: 'other' })], offered)).toBeUndefined()
    }
  })

  it('searches by keyword only and accepts only the five exact string keys for a thread', () => {
    const keys = ['1', '2', '3', '4', '5']
    expect(READ_TOOLS.read_thread.parameters.properties).toMatchObject({ thread: { type: 'string', enum: keys } })
    for (const thread of keys) {
      const request = call('read_thread', { thread })
      expect(readCall([request], ['read_thread'])).toEqual({ name: 'read_thread', thread })
      expect(readCall([request], ['search_threads'])).toBeUndefined()
    }
    for (const thread of [null, 1, true, {}, ['1'], '', '0', '6', '01', '1 ', ' 1', '1\n', 'msg-1']) {
      expect(readCall([call('read_thread', { thread })], offered)).toBeUndefined()
    }
    for (const query of ['x', ' reunião ', 'a'.repeat(200)]) {
      expect(readCall([call('search_threads', { query })], ['search_threads'])).toEqual({ name: 'search_threads', query: query.trim() })
    }
    for (const query of [null, 1, '', '  ', 'a\nb', 'a\u0000b', 'a'.repeat(201)]) {
      expect(readCall([call('search_threads', { query })], offered)).toBeUndefined()
    }
    for (const request of [
      call('search_threads', {}), call('read_thread', {}),
      call('search_threads', { query: 'x', conversationId: 'c1' }), call('read_thread', { thread: '1', messageId: 'm1' })
    ]) expect(readCall([request], offered)).toBeUndefined()
  })

  it('accepts a multi-level folder path, keeping the same size limit on lists and searches', () => {
    const folder = Array.from({ length: 9 }, () => 'a'.repeat(120)).join(' / ')
    for (const name of ['docs_list', 'docs_search']) {
      const args = name === 'docs_list' ? {} : { query: 'review' }
      expect(readCall([call(name, { ...args, folder: ' ' + folder + ' ' })], offered)).toEqual({ name, ...args, folder })
      expect(readCall([call(name, { ...args, folder: 'x'.repeat((MAX_FOLDER_DEPTH + 1) * (MAX_DOC_NAME * 2 + 1) + 1) })], offered)).toBeUndefined()
    }
  })

  it('accepts the longest legal path: every level a name of characters outside the BMP, escaped or not', () => {
    const folder = Array.from({ length: MAX_FOLDER_DEPTH + 1 }, () => '\u{1F4C1}'.repeat(MAX_DOC_NAME)).join('/')
    const escaped = JSON.stringify({ query: 'review', folder }).replace(/[\ud800-\udfff]/g, c => '\\u' + c.charCodeAt(0).toString(16))
    expect(readCall([call('docs_list', { folder: ' ' + folder + ' ' })], offered)).toEqual({ name: 'docs_list', folder })
    expect(readCall([{ name: 'docs_search', arguments: escaped }], offered)).toEqual({ name: 'docs_search', query: 'review', folder })
  })

  it('accepts the longest legal search when every unit of every argument is escaped', () => {
    const folder = Array.from({ length: MAX_FOLDER_DEPTH + 1 }, () => '\u{1F4C1}'.repeat(MAX_DOC_NAME)).join('/')
    const query = '\u{1F50E}'.repeat(100)
    const escape = (v: string) => [...Array(v.length).keys()].map(i => '\\u' + v.charCodeAt(i).toString(16).padStart(4, '0')).join('')
    const args = `{ "query": "${escape(query)}", "folder": "${escape(folder)}" }`
    expect(readCall([{ name: 'docs_search', arguments: args }], offered)).toEqual({ name: 'docs_search', query, folder })
    expect(readCall([{ name: 'docs_search', arguments: args.replace('"query": "', `"query": "${'x'.repeat(args.length * 4)}`) }], offered)).toBeUndefined()
  })

  it('takes the deepest path of Hangul names typed decomposed, as the same path composed', () => {
    const folder = Array.from({ length: MAX_FOLDER_DEPTH + 1 }, () => '\uD55C'.repeat(MAX_DOC_NAME)).join('/')
    const typed = folder.normalize('NFD')
    expect(typed.length).toBeGreaterThan((MAX_FOLDER_DEPTH + 1) * (MAX_DOC_NAME * 2 + 1))
    expect(readCall([call('docs_list', { folder: typed })], offered)).toEqual({ name: 'docs_list', folder })
    const escape = (v: string) => [...Array(v.length).keys()].map(i => '\\u' + v.charCodeAt(i).toString(16).padStart(4, '0')).join('')
    const args = `{ "query": "${escape('\u{1F50E}'.repeat(100))}", "folder": "${escape(typed)}" }`
    expect(readCall([{ name: 'docs_search', arguments: args }], offered)).toMatchObject({ name: 'docs_search', folder })
  })

  it('takes back a folder name with the bidi controls a stored name may hold, without them', () => {
    const name = 'Contratos \u202eftp.exe\u202c \u2066Q1\u2069\u200f'
    expect(readCall([call('docs_list', { folder: name })], offered)).toEqual({ name: 'docs_list', folder: 'Contratos ftp.exe Q1' })
    expect(readCall([call('docs_search', { folder: name, query: 'x' })], offered)).toEqual({ name: 'docs_search', folder: 'Contratos ftp.exe Q1', query: 'x' })
    expect(readCall([call('docs_list', { folder: '\u202e\u202c' })], offered)).toBeUndefined()
    expect(readCall([call('docs_list', { folder: 'a\nb' })], offered)).toBeUndefined()
  })

  describe('a document reference', () => {
    const open = (document: unknown) => readCall([call('docs_read', { document })], offered)
    const deepest = (letter: string) => Array.from({ length: MAX_FOLDER_DEPTH + 2 }, () => letter.repeat(MAX_DOC_NAME)).join('/')
    const escape = (v: string) => [...Array(v.length).keys()].map(i => '\\u' + v.charCodeAt(i).toString(16).padStart(4, '0')).join('')

    it('takes the deepest folder path plus the longest file name and not one unit more', () => {
      const document = deepest('\u{1F4C1}')
      expect(document).toHaveLength((MAX_FOLDER_DEPTH + 2) * (MAX_DOC_NAME * 2 + 1) - 1)
      expect(open(' ' + document + ' ')).toEqual({ name: 'docs_read', document })
      expect(readCall([{ name: 'docs_read', arguments: `{ "document": "${escape(document)}" }` }], offered)).toEqual({ name: 'docs_read', document })
      expect(open(document + 'a')).toBeUndefined()
    })

    it('measures it composed and without bidi controls', () => {
      const document = deepest('\uD55C')
      const typed = document.normalize('NFD')
      expect(typed.length).toBeGreaterThan((MAX_FOLDER_DEPTH + 2) * (MAX_DOC_NAME * 2 + 1))
      expect(readCall([{ name: 'docs_read', arguments: `{ "document": "${escape(typed)}" }` }], offered)).toEqual({ name: 'docs_read', document })
      expect(open('\u202e'.repeat(3000) + 'a.txt')).toEqual({ name: 'docs_read', document: 'a.txt' })
    })

    it('takes a stored name with bidi controls as it is shown, one between a letter and its accent included', () => {
      expect(open('Contratos/\u202eftp.exe\u202c \u2066Q1\u2069\u200f.txt')).toEqual({ name: 'docs_read', document: 'Contratos/ftp.exe Q1.txt' })
      expect(open('cafe\u200e\u0301.txt')).toEqual({ name: 'docs_read', document: 'caf\u00e9.txt' })
      expect(open('  A › B/c › d.txt ')).toEqual({ name: 'docs_read', document: 'A › B/c › d.txt' })
      for (const document of ['\u202e\u202c', 'folder/\nfile.md', 'a\u2028b.md', '\ud800.md', '', null]) expect(open(document)).toBeUndefined()
    })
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
