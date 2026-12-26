import { expect, test } from 'vitest'
import { Standing } from '../Standing'

test('a card takes no decision when it has just come up, nor when what is around it has just changed', () => {
  const card = new Standing()
  expect(card.takes(10_000)).toBe(false)
  card.seen('p1,p2', 1000)
  expect([card.takes(1000), card.takes(1599), card.takes(1600)]).toEqual([false, false, true])
  // Drawn again with the same around it, it goes on as it was.
  card.seen('p1,p2', 1700)
  expect(card.takes(1700)).toBe(true)
  card.seen('p2', 2000)
  expect([card.takes(2024), card.takes(2599), card.takes(2600)]).toEqual([false, false, true])
})
