import { describe, expect, it } from 'vitest'
import { Refusal } from '../src/core/postgres/refusal'
import { checkedOps, matchesBase, planPages } from '../src/core/postgres/wiki-changes-rules'
import { WIKI_LIMITS } from '../src/core/postgres/wiki-rules'
import type { PostgresMethod } from '../src/server/postgres-chat'
import { serveWikiChanges, WIKI_CHANGE_METHODS } from '../src/server/postgres-wiki-changes'
import { setLang } from '../src/shared/lang'
import type { Method } from '../src/shared/rpc'

setLang('en')
const current = new Map([['café', { title: 'Café', body: '# Café\n## Orders\nFirst\n### Tea\nGreen\n\n## Closed\nNext\n', hash: 'first' }]])

describe('wiki proposals', () => {
  it('checks every operation before planning, including malformed JSON and missing replacement text', () => {
    const good = { op: 'create', page: 'A', text: 'Body' }
    for (const item of [
      undefined, null, {}, { op: 'delete', page: 'A' }, { ...good, text: '   ' }, { ...good, page: '\u200B' }, { ...good, page: 'x'.repeat(121) },
      { ...good, text: '\0' }, { ...good, text: '\ud800' }, { ...good, kind: [] }, { op: 'append', page: 'A', section: 1, text: 'Body' },
      { op: 'replace', page: 'A', old: 'Body' }, { op: 'replace', page: 'A', old: ' ', new: 'x' }
    ]) expect(() => checkedOps([good, item])).toThrow(Refusal)
    for (const list of [null, {}, [], Array(33).fill(good), [good, { ...good, text: 'x'.repeat(WIKI_LIMITS.body) }]]) {
      expect(() => checkedOps(list)).toThrow(Refusal)
    }
    expect(checkedOps([{ ...good, text: '☕🍵' }])).toEqual([{ ...good, text: '☕🍵' }])
  })

  it('matches a normalized section without rewriting its heading or adding a duplicate', () => {
    const heading = '## Ca\u200bfé   orders'
    const pages = planPages(checkedOps([
      { op: 'create', page: 'Menu', text: heading + '\nFirst\n\n## Closed\nNext' },
      { op: 'append', page: 'Menu', section: ' CAFE\u0301  Orders ', text: 'Second' }
    ]), new Map())
    expect(pages.get('menu')?.body).toBe(heading + '\nFirst\nSecond\n\n## Closed\nNext\n')
  })

  it('groups aliases and applies section additions and exact literal replacements in order', () => {
    const pages = planPages(checkedOps([
      { op: 'append', page: '  CAFE\u0301 ', section: 'orders', text: 'Second' },
      { op: 'append', page: 'café', section: 'Costs', text: '- price' },
      { op: 'replace', page: 'Café', old: 'price', new: '$&' },
      { op: 'create', page: 'A/b', kind: 'Menu', text: 'Today' },
      { op: 'append', page: 'a-b', text: '[[Café]]' }
    ]), current)
    expect(pages.size).toBe(2)
    expect(pages.get('café')).toEqual({ title: 'Café', expectedHash: 'first', body: '# Café\n## Orders\nFirst\n### Tea\nGreen\nSecond\n\n## Closed\nNext\n\n## Costs\n- $&\n' })
    expect(pages.get('a-b')).toMatchObject({ title: 'A/b', kind: 'Menu', expectedHash: '', body: 'Today\n\n[[Café]]\n' })
    expect(current.get('café')?.body).not.toContain('Second')
  })

  it('rejects a collision, a missing page or passage, no change and an oversized result', () => {
    for (const op of [
      { op: 'create', page: 'Café', text: 'overwrite' },
      { op: 'append', page: 'Gone', text: 'recreate' },
      { op: 'replace', page: 'Café', old: 'absent', new: 'added' },
      { op: 'replace', page: 'Café', old: 'Next', new: 'Next' },
      { op: 'append', page: 'Café', text: 'x'.repeat(WIKI_LIMITS.body) }
    ]) expect(() => planPages(checkedOps([op]), current)).toThrow(Refusal)
    expect(() => planPages(checkedOps([
      { op: 'create', page: 'A/a', text: 'one' }, { op: 'create', page: 'a-a', text: 'two' }
    ]), current)).toThrow(Refusal)
  })

  it('requires the base of every affected page, distinguishing an earlier write in this batch from a human edit', () => {
    const keys = ['café', '__proto__']
    const base = { café: 'first', ['__proto__']: null }
    expect(matchesBase(base, keys, current)).toBe(true)
    expect(matchesBase({ café: 'first', wrong: null }, keys, current)).toBe(false)
    const old = { ...base, café: 'old' }
    expect(matchesBase(old, keys, current)).toBe(false)
    expect(matchesBase(old, keys, current, new Map([['café', 'old']]))).toBe(true)
    expect(matchesBase(old, keys, current, new Map([['café', 'other']]))).toBe(false)
    expect(matchesBase(base, keys, current, new Map([['café', 'other']]))).toBe(false)
    expect(matchesBase({ ...base, café: null }, keys, current)).toBe(false)
  })

  it('registers the six review calls and rejects malformed arguments before opening a connection', async () => {
    const methods = new Map<Method, PostgresMethod>()
    const told: unknown[] = []
    const pool = { connect: () => Promise.reject(new Error('unexpected database connection')) }
    serveWikiChanges({ register: (m, fn) => void methods.set(m, fn), tell: (e) => void told.push(e) }, pool as never)
    expect([...methods.keys()]).toEqual([...WIKI_CHANGE_METHODS])
    const person = { id: 'reader', name: 'Reader', role: 'member', about: '' } as const
    for (const [name, params] of [
      ['wikiChanges', { state: 'complete' }], ['wikiChange', {}], ['wikiApplyChange', { id: 1 }],
      ['wikiRefuseChange', { id: null }], ['wikiUndoChange', { id: [] }], ['wikiApplyWaiting', []],
      ['wikiApplyWaiting', undefined], ['wikiApplyWaiting', {}], ['wikiApplyWaiting', { ids: null }],
      ['wikiApplyWaiting', { ids: [] }], ['wikiApplyWaiting', { ids: [1] }], ['wikiApplyWaiting', { ids: [''] }],
      ['wikiApplyWaiting', { ids: ['one', 'one'] }], ['wikiApplyWaiting', { ids: Array.from({ length: 201 }, (_, i) => String(i)) }]
    ] as const) await expect(methods.get(name)!({ person, params, now: 1 })).rejects.toBeInstanceOf(Refusal)
    expect(told).toEqual([])
  })
})
