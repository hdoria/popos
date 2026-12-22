// What the teams screen works out before it sends anything: differences against a list others change too, and what
// someone sees from one team alone.
import { describe, expect, it } from 'vitest'
import { changes, flip, found, NO_CHANGE, onlyFrom, rebase, ticked } from '../src/renderer/src/components/teams-data'

describe('what someone ticked', () => {
  const all = ['a', 'b', 'c', 'd']
  it('is a difference, undone by ticking again', () => {
    const d = flip(flip(NO_CHANGE, ['a'], 'a'), ['a'], 'b')
    expect(d).toEqual({ add: ['b'], remove: ['a'] })
    expect(all.filter((id) => ticked(d, ['a'], id))).toEqual(['b'])
    expect(changes(flip(flip(d, ['a'], 'a'), ['a'], 'b'))).toBe(0)
  })

  it('keeps what another administrator changed meanwhile', () => {
    const d = { add: ['b'], remove: ['a'] }
    const now = ['a', 'c']
    expect(rebase(d, now, all)).toEqual(d)
    expect(all.filter((id) => ticked(d, now, id))).toEqual(['b', 'c'])
  })

  it('drops what they already did, and what can no longer be granted', () => {
    expect(rebase({ add: ['b', 'd'], remove: ['a'] }, ['b'], ['a', 'b', 'c'])).toEqual(NO_CHANGE)
  })
})

it('finds a name without its accents', () => {
  expect(found('Operações', ' operacoes ')).toBe(true)
  expect(found('Operações', 'vendas')).toBe(false)
})

describe('what someone sees from one team alone', () => {
  const sales = { from: 'team' as const, id: 'sales', name: 'Vendas' }
  const operations = { from: 'team' as const, id: 'operations', name: 'Operações' }
  it('leaves out what a selection, a role or another team gives too', () => {
    const read = {
      personId: 'ana',
      agents: [{ id: 'alone', origins: [sales] }, { id: 'both', origins: [operations, sales] }, { id: 'other', origins: [operations] }],
      channels: [{ id: 'direct', origins: [{ from: 'direct' as const }, sales] }, { id: 'open', origins: [{ from: 'all' as const }, sales] }, { id: 'room', origins: [sales] }]
    }
    expect(onlyFrom(read, 'sales')).toEqual({ agents: ['alone'], channels: ['room'] })
  })
})
