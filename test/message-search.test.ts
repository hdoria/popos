// Channel labels and the synchronous search gate are specific to SQLite. The shared search
// contracts run through the PostgreSQL page RPC in postgres-message-search.test.ts.
import { describe, expect, it } from 'vitest'
import { Db } from '../src/core/db'
import { People } from '../src/core/people'
import { SearchGate, searchMessages } from '../src/core/message-search'
import type { Agent, Message, Person } from '../src/shared/types'

const agent = (id: string): Agent => ({ id, name: id === 'lia' ? 'Lia' : id, handle: id, role: '', color: 'sky', instructions: '', modelId: 'sonnet', effort: 'low', limit: 1_000_000, used: 0, grants: {}, memory: 'auto', computer: false, archived: false })
function team(): { db: Db; people: People; ana: Person; bia: Person } {
  const db = new Db(':memory:')
  db.renamePerson(db.ownerId(), 'Ana')
  const people = new People(db)
  const ana = db.owner()
  const r = people.join(people.createInvite(ana, { role: 'member' }).code, 'Bia')
  if (!('person' in r)) throw new Error(r.error)
  db.saveAgent(agent('lia'))
  return { db, people, ana, bia: r.person }
}
let n = 0
const say = (db: Db, conversationId: string, text: string, author: Message['author'], at = Date.now() + n++): Message => {
  const m: Message = { id: `m${n++}`, conversationId, author, text, at }
  db.saveMessage(m)
  return m
}

describe('searching the messages on SQLite', () => {
  it('shows a channel by its chosen label', () => {
    const { db, people, ana } = team()
    db.createConversation({ id: 'g', kind: 'channel', name: 'fechamento-do-dia', members: ['lia'] })
    db.setLabel('g', 'Fechamento do dia')
    say(db, 'g', 'fechou em alta', { kind: 'agent', id: 'lia' })
    expect(searchMessages(db, people, ana, 'fechou')[0]?.where).toBe('#Fechamento do dia')
  })
})

describe('searching the messages: it does not hold the core up', () => {
  it('held back by the same person\'s gap, it throws busy (never an empty list)', () => {
    let t = 1_000
    const gate = new SearchGate(250, () => t)
    expect(gate.run('ana', () => ['achou'])).toEqual(['achou'])
    t += 100
    expect(() => gate.run('ana', () => ['achou'])).toThrow(/^busy$/)
    t += 200
    expect(gate.run('ana', () => ['achou'])).toEqual(['achou'])
  })

  it('one search at a time in the whole core: someone else waits too', () => {
    let t = 1_000
    const gate = new SearchGate(250, () => t)
    // Called from inside another (running): held back for anyone.
    expect(gate.run('ana', () => { try { gate.run('bia', () => 1); return 'entrou' } catch (e) { return (e as Error).message } })).toBe('busy')
    // A 400 ms search leaves the core free for another 400 ms before the next one, anyone's.
    t += 1_000
    gate.run('ana', () => { t += 400 })
    t += 100
    expect(() => gate.run('bia', () => 1)).toThrow('busy')
    t += 301
    expect(gate.run('bia', () => 1)).toBe(1)
  })

  it('an error inside the search does not leave the gate shut', () => {
    let t = 1_000
    const gate = new SearchGate(250, () => t)
    expect(() => gate.run('ana', () => { throw new Error('falhou') })).toThrow('falhou')
    t += 10
    expect(gate.run('bia', () => 2)).toBe(2)
  })
})
