import { expect, test, vi } from 'vitest'
import { Nav, Route } from '../../app/Nav'

test('a screen whose thing is gone closes where it is, and no other', () => {
  const nav = new Nav()
  const kinds = () => nav.stacks.map((stack) => stack.map((e) => e.route.kind))
  nav.tab = 3
  nav.open(Route.Skills)
  nav.open(Route.Skill('s'))
  // While the server deletes it, the person opens a conversation in another tab.
  nav.tab = 1
  nav.open(Route.Chat('c'))
  nav.close(Route.Skill('s'))
  expect(nav.tab).toBe(1)
  expect(kinds()).toEqual([[], ['chat'], [], ['skills']])

  // Already closed, or another skill's: nothing moves.
  const moved = vi.fn()
  nav.subscribe(moved)
  nav.open(Route.Skill('z'), 3)
  moved.mockClear()
  nav.close(Route.Skill('s'))
  expect(moved).not.toHaveBeenCalled()
  expect(kinds()).toEqual([[], ['chat'], [], ['skills', 'skill']])
})

test('what is over it stays', () => {
  const nav = new Nav()
  nav.open(Route.Skill('s'))
  nav.open(Route.Wiki('Preços'))
  nav.close(Route.Skill('s'))
  expect(nav.current.map((e) => e.route.kind)).toEqual(['wiki'])
})
