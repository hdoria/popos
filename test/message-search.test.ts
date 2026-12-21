// The synchronous search pause belongs to the reference core.
// Search results and channel labels are covered by postgres-message-search.test.ts.
import { describe, expect, it } from 'vitest'
import { SearchGate } from '../src/core/message-search'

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
