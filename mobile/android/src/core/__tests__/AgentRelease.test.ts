import { beforeEach, expect, test } from 'vitest'
import { AgentReleases } from '../AgentRelease'
import type { JSON } from '../Models'

let calls: { method: string; params: Record<string, JSON>; answer: () => void; refuse: (why: Error) => void }[]
let drawn: number
let releases: AgentReleases

beforeEach(() => {
  calls = []
  drawn = 0
  releases = new AgentReleases(
    { request: (method, params) => new Promise((done, refuse) => calls.push({ method, params, answer: () => done(null), refuse })) },
    () => { drawn++ },
  )
})

test('an agent in test is given to the team by its id', async () => {
  const done = releases.release('a')
  expect(calls.map(({ method, params }) => [method, params])).toEqual([['releaseAgent', { id: 'a' }]])
  expect(releases.going('a')).toBe(true)
  expect(drawn).toBe(1)
  calls[0].answer()
  expect(await done).toBe(true)
  expect(releases.going('a')).toBe(false)
  expect(drawn).toBe(2)
})

test('two quick taps ask once, and one that fails lets go only of its own', async () => {
  const first = releases.release('a')
  expect(await releases.release('a')).toBe(false)
  const other = releases.release('b')
  expect(calls).toHaveLength(2)
  calls[0].refuse(new Error('no'))
  await expect(first).rejects.toThrow('no')
  expect([releases.going('a'), releases.going('b')]).toEqual([false, true])
  calls[1].answer()
  expect(await other).toBe(true)
})

test('what was asked before signing out says nothing afterwards, and keeps nothing busy', async () => {
  const lost = releases.release('a')
  const refused = releases.release('b')
  releases.forget()
  expect(releases.going('a')).toBe(false)
  const again = releases.release('a')
  expect(calls).toHaveLength(3)
  calls[0].answer()
  calls[1].refuse(new Error('no'))
  expect([await lost, await refused]).toEqual([false, false])
  // The one of this session is still on its way.
  expect(releases.going('a')).toBe(true)
  calls[2].answer()
  expect(await again).toBe(true)
})
