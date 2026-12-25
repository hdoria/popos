import { expect, test } from 'vitest'
import { Reread } from '../Reread'

/** One read at a time, however much news asks for it. (RereadTests.swift) */
test('news while a read is on its way asks for one more at the end, however much of it there is', () => {
  const r = new Reread()
  expect(r.ask()).toBe(true)
  expect([r.ask(), r.ask(), r.ask()]).toEqual([false, false, false])
  expect(r.ended()).toEqual({ keep: true, again: true })
  expect(r.ask()).toBe(true)
  expect(r.ended()).toEqual({ keep: true, again: false })
  expect(r.ask()).toBe(true)
})

test('what came another way is not undone by a read from before it, and is read once more', () => {
  const r = new Reread()
  r.told()
  expect(r.ask()).toBe(true)
  r.told()
  expect(r.ended()).toEqual({ keep: false, again: true })
  expect(r.ask()).toBe(true)
  expect(r.ended()).toEqual({ keep: true, again: false })
})
