import { describe, expect, test, vi } from 'vitest'
import { Route } from '../Nav'

vi.mock('react', () => ({ createContext: () => null, useContext: () => null, useSyncExternalStore: () => null }))

describe('the area a screen belongs to', () => {
  test.each([
    ['wiki', [Route.Wiki('Home'), Route.WikiChange('c'), Route.WikiChanges, Route.WikiHistory('Home'), Route.WikiReview, Route.WikiSources, Route.WikiSchema]],
    ['memory', [Route.Memory]],
    ['skills', [Route.Skills, Route.Skill('s')]],
    ['routines', [Route.Routines]],
    [null, [Route.Chat('c'), Route.Thread('c', 'm'), Route.Agent('a'), Route.Approvals, Route.Inbox, Route.People, Route.Usage, Route.Computers, Route.Connectors, Route.Connector('x'), Route.Advanced]],
  ])('%s', (area, routes) => {
    expect(routes.map((route) => Route.area(route))).toEqual(routes.map(() => area))
  })
})
