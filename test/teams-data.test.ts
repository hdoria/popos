// What the teams screen works out before it sends anything: differences against a list others change too, and who
// loses what.
import { describe, expect, it } from 'vitest'
import { changes, flip, found, losses, NO_CHANGE, rebase, ticked } from '../src/renderer/src/components/teams-data'
import type { TeamView } from '../src/shared/teams'
import type { Agent, Person, PersonAccess } from '../src/shared/types'

const picked = (agents: string[] = [], channels: string[] = []): PersonAccess => ({ mode: 'picked', sectors: [], agents, channels })
const person = (id: string, access?: PersonAccess, role: Person['role'] = 'member'): Person => ({ id, name: id, role, about: '', ...(access ? { access } : {}) })
const team = (id: string, people: string[], agents: string[], channels: string[]): TeamView => ({
  id, name: id, people: people.map((p) => ({ id: p, manager: false })), agents, channels, right: 'edit', createdAt: 0, updatedAt: 0
})
const agents = [{ id: 'proposals' }, { id: 'stock' }] as Agent[]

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

describe('who loses what', () => {
  const sales = team('sales', ['both', 'direct', 'only', 'all', 'admin'], ['proposals'], ['general', 'deals'])
  const operations = team('operations', ['both'], ['stock'], ['general'])
  const people = [person('both', picked()), person('direct', picked(['proposals'], ['deals'])), person('only', picked()), person('all'), person('admin', picked(), 'admin')]

  it('counts members with a selection, and only what comes from nowhere else', () => {
    expect(losses(sales, [sales, operations], people, agents)).toEqual({
      people: ['both', 'direct', 'only'],
      agents: [{ id: 'proposals', people: 2 }],
      channels: [{ id: 'deals', people: 2 }, { id: 'general', people: 2 }]
    })
  })

  it('answers for one person leaving', () => {
    expect(losses(sales, [sales, operations], people, agents, 'both')).toEqual({ people: ['both'], agents: [{ id: 'proposals', people: 1 }], channels: [{ id: 'deals', people: 1 }] })
    expect(losses(sales, [sales, operations], people, agents, 'all').people).toEqual([])
  })
})
