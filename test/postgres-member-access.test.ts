import { describe, expect, it } from 'vitest'
import { isMemberAccess, replaceSelection } from '../src/core/postgres/member-access'
import { EVERYTHING } from '../src/shared/access'
import type { PersonAccess } from '../src/shared/types'

const picked = (agents: string[] = [], channels: string[] = []): PersonAccess => ({ mode: 'picked', sectors: [], agents, channels })

describe('member access on PostgreSQL', () => {
  const choices = { agents: new Set(['a', 'b']), channels: new Set(['x', 'y']) }

  it('requires an explicit mode and all lists, even for an empty selection', () => {
    for (const invalid of [
      null, undefined, 5, 'all', [], {}, { mode: 'picked' }, { mode: 'all' }, { ...picked(), mode: 'some' },
      { ...picked(), sectors: ['a'] }, { ...picked(), channels: null }, { ...picked(), agents: 'a' },
      { ...picked(), agents: [false] }, { ...picked(), channels: [{}] }, { ...picked(), unrestricted: true },
      { ...EVERYTHING, channels: ['x'] }, picked(['']), picked(['a', 'a']), picked([], [' x']), picked(['bad\0id']),
      picked(new Array(1)), Object.create(EVERYTHING)
    ]) expect(isMemberAccess(invalid)).toBe(false)
    expect(isMemberAccess(EVERYTHING)).toBe(true)
    expect(isMemberAccess(picked())).toBe(true)
    expect(isMemberAccess(picked(['a'], ['x']))).toBe(true)
  })

  it('refuses any unknown resource, including one among valid ids', () => {
    expect(replaceSelection(picked(['a', 'unknown']), choices)).toBe('invalid')
    expect(replaceSelection(picked([], ['unknown']), choices)).toBe('invalid')
    expect(replaceSelection(picked([], ['a']), choices)).toBe('invalid')
    expect(replaceSelection(picked(), choices)).toEqual(picked())
  })

  it('compares only editable selections, independently of order, and keeps hidden grants on a picked edit', () => {
    const current = picked(['archived', 'a'], ['y', 'closed', 'x'])
    const seen = picked(['a'], ['x', 'y'])
    expect(replaceSelection(picked(['b']), choices, current, seen)).toEqual(picked(['b', 'archived'], ['closed']))
    expect(replaceSelection(picked(), choices, current, picked(['a'], ['x']))).toBe('changed')
    expect(replaceSelection(EVERYTHING, choices, current, EVERYTHING)).toBe('changed')
    expect(replaceSelection(EVERYTHING, choices, current, seen)).toEqual(EVERYTHING)
    expect(replaceSelection(picked(['b']), choices, picked(), EVERYTHING)).toBe('changed')
  })
})
