import { describe, expect, test } from 'vitest'
import { Elapsed } from '../Elapsed'
import { InboxBook } from '../InboxBook'
import { Inbox, type JSON } from '../Models'

/** The server's clock, years from any the phone may show: only what is left counts. */
const NOW = 5_000_000_000
const asks = (id: string, left?: number): Record<string, JSON> => ({ id, agentId: 'a', text: id, state: 'open', createdAt: 1, ...(left !== undefined && { deadlineAt: NOW + left }) })
const inbox = (questions: JSON[], more: Record<string, JSON> = {}): Inbox => Inbox.decode({ approvals: [], questions, ...more })
const some = (...ids: string[]): Inbox => inbox(ids.map((id) => asks(id)))
const shown = (b: InboxBook): string[] | null => b.shown?.questions.map((q) => q.id) ?? null

/** A book with the whole state in place, at 0. */
function open(first: Inbox = some('q1')): InboxBook {
  const b = new InboxBook()
  b.asking()
  b.opened(first, 0)
  return b
}
/** Asks and ends at once. */
const read = (b: InboxBook, answer: Inbox | null, now = 0) => b.ended(b.ask()!, answer, now, true)

describe('the order of the reads', () => {
  test('one at a time, and one more at the end for all the news meanwhile, whose answer stands', () => {
    const b = open()
    const first = b.ask()!
    expect([b.ask(), b.ask()]).toEqual([null, null])
    expect(b.ended(first, some('q2'), 0, true)).toBe('again')
    expect(shown(b)).toEqual(['q2'])
    expect(read(b, some('q3'))).toBe('over')
    expect(shown(b)).toEqual(['q3'])
  })

  test('a read from before the whole state, or from before what the server sent, does not undo it', () => {
    for (const newer of [(b: InboxBook) => b.opened(some('new'), 0), (b: InboxBook) => b.told(some('new'), 0)]) {
      const b = open()
      const old = b.ask()!
      newer(b)
      expect(b.ended(old, some('old'), 0, true)).toBe('again')
      expect(shown(b)).toEqual(['new'])
    }
  })

  test('without an inbox there is nothing to read', () => {
    const b = open()
    b.opened(null, 0)
    expect([b.ask(), b.shown, b.known]).toEqual([null, null, true])
    b.withdraw()
    expect([b.shown, b.known]).toEqual([null, true])
  })

  test('an access that changed empties it, until an answer from after that', () => {
    const b = open()
    const old = b.ask()!
    b.withdraw()
    expect([shown(b), b.known]).toEqual([[], false])
    expect(b.ended(old, some('q1'), 0, true)).toBe('again')
    expect([shown(b), b.known]).toEqual([[], false])
    expect(read(b, some('q2'))).toBe('over')
    expect([shown(b), b.known]).toEqual([['q2'], true])
  })

  test('nor does a whole state asked for before that change bring it back; one asked for after does', () => {
    const b = open()
    b.asking()
    b.withdraw()
    b.opened(some('q1'), 0)
    expect([shown(b), b.known]).toEqual([[], false])
    // What was read then failed: only the whole state says what this person may see.
    expect(read(b, null)).toBe('whole')
    expect(b.wait(0)).toBeNull()
    b.asking()
    b.opened(some('q2'), 0)
    expect([shown(b), b.known]).toEqual([['q2'], true])
  })

  test('what was on its way when the person signed out says nothing of the next session', () => {
    const b = open(inbox([asks('q1', 500)], { refreshInMs: 500 }))
    b.dismissed('q9')
    read(b, null)
    b.withdraw()
    const old = b.ask()!
    b.left()
    expect([b.shown, b.known, b.wait(0), b.ask(), b.tick(9_999_999)]).toEqual([null, true, null, null, false])

    b.asking()
    b.opened(some('new', 'q9'), 0)
    const now = b.ask()!
    expect(b.ended(old, some('old'), 0, true)).toBe('over')
    expect(b.ended(old, null, 0, true)).toBe('over')
    expect([shown(b), b.wait(0)]).toEqual([['new', 'q9'], null])
    // The one of this session is still on its way, and ends as any other.
    expect(b.ask()).toBeNull()
    expect(b.ended(now, some('newer'), 0, true)).toBe('again')
    expect(shown(b)).toEqual(['newer'])
  })
})

describe('a question closed from here', () => {
  test('leaves at once, and no answer from before that brings it back, whatever way it comes', () => {
    const b = open(some('q1', 'q2'))
    const old = b.ask()!
    b.dismissed('q1')
    expect(shown(b)).toEqual(['q2'])
    b.ended(old, some('q1', 'q2'), 0, true)
    expect(shown(b)).toEqual(['q2'])
    b.told(some('q1', 'q2'), 0)
    expect(shown(b)).toEqual(['q2'])
    b.asking()
    b.opened(some('q1', 'q2', 'q3'), 0)
    expect(shown(b)).toEqual(['q2', 'q3'])
  })

  test('is gone also when the read that follows fails', () => {
    const b = open(some('q1', 'q2'))
    b.dismissed('q1')
    read(b, null)
    expect(shown(b)).toEqual(['q2'])
  })
})

describe('a read that failed', () => {
  test('is tried again later each time, up to a minute, and starts over after one that came', () => {
    const b = open()
    const waits: (number | null)[] = []
    let now = 0
    for (let i = 0; i < 7; i++) {
      expect(read(b, null, now)).toBe('over')
      const wait = b.wait(now)!
      waits.push(wait)
      expect(b.tick(now + wait - 1)).toBe(false)
      now += wait
      expect(b.tick(now)).toBe(true)
    }
    expect(waits).toEqual([2_000, 4_000, 8_000, 16_000, 32_000, 60_000, 60_000])
    expect(shown(b)).toEqual(['q1'])
    read(b, some('q2'), now)
    expect(b.wait(now)).toBeNull()
    read(b, null, now)
    expect(b.wait(now)).toBe(2_000)
  })

  test('is tried once: another read, the whole state or what the server sent takes its place', () => {
    for (const other of [(b: InboxBook) => void b.ask(), (b: InboxBook) => b.opened(some(), 0), (b: InboxBook) => b.told(some(), 0)]) {
      const b = open()
      read(b, null)
      expect(b.wait(0)).toBe(2_000)
      other(b)
      expect([b.wait(0), b.tick(2_000)]).toEqual([null, false])
    }
  })

  test('is not tried again without the line: the whole state comes with the next one', () => {
    const b = open()
    expect(b.ended(b.ask()!, null, 0, false)).toBe('over')
    expect(b.wait(0)).toBeNull()
  })
})

describe('a question whose time is over', () => {
  test('leaves when the server’s own time says, and the inbox is read again', () => {
    const b = open(inbox([asks('q1', 3_000), asks('q2', 9_000), asks('q3')], { refreshInMs: 3_000 }))
    expect(b.wait(0)).toBe(3_000)
    expect([b.tick(2_999), shown(b)]).toEqual([false, ['q1', 'q2', 'q3']])
    expect([b.tick(3_000), shown(b)]).toEqual([true, ['q2', 'q3']])
    // The next one is known already, also when that read fails.
    read(b, null, 3_000)
    expect(b.tick(5_000)).toBe(true)
    expect(b.wait(5_000)).toBe(4_000)
    expect([b.tick(9_000), shown(b), b.wait(9_000)]).toEqual([true, ['q3'], null])
  })

  test('a timer that fires late takes all that is over by then', () => {
    const b = open(inbox([asks('q1', 3_000), asks('q2', 9_000)], { refreshInMs: 3_000 }))
    expect([b.tick(60_000), shown(b)]).toEqual([true, []])
  })

  test('counts from when each answer came', () => {
    const b = open()
    read(b, inbox([asks('q1', 3_000)], { refreshInMs: 3_000 }), 40_000)
    expect(b.wait(41_000)).toBe(2_000)
  })

  test('what is over first may be something the apps do not show', () => {
    const joined = inbox([asks('q1', 9_000)], { joined: [{ at: NOW + 3_000 - 14 * 86_400_000 - 1 }], refreshInMs: 3_000 })
    const proposed = inbox([asks('q1', 9_000)], { toolProposals: [{ proposal: { expiresAt: NOW + 3_000 } }], refreshInMs: 3_000 })
    for (const first of [joined, proposed]) expect(open(first).wait(0)).toBe(9_000)
  })

  test('stays when the server doesn’t say how long is left', () => {
    for (const quiet of [inbox([asks('q1', 3_000)]), inbox([asks('q1')], { refreshInMs: 3_000 })]) {
      const b = open(quiet)
      expect([b.wait(0), b.tick(9_999_999_999), shown(b)]).toEqual([null, false, ['q1']])
    }
  })

  test('a long wait is taken in parts: a timer holds no more than some days', () => {
    const b = open(inbox([asks('q1', 90 * 86_400_000)], { refreshInMs: 90 * 86_400_000 }))
    expect(b.wait(0)).toBe(3_600_000)
    expect([b.tick(3_600_000), shown(b)]).toEqual([false, ['q1']])
  })
})

test('the time that goes by counts what the phone slept while the app was away, and nothing else of its date', () => {
  let run = 1_000
  let wall = 7
  const time = new Elapsed(() => run, () => wall)
  wall += 500_000 // the date set right with the app in view
  run += 10
  expect(time.now()).toBe(1_010)

  time.away()
  run += 100
  wall += 60_000
  time.away()
  time.back()
  expect(time.now()).toBe(1_010 + 60_000)
  time.back()
  expect(time.now()).toBe(1_010 + 60_000)

  // Set back meanwhile: time never goes back.
  time.away()
  run += 100
  wall -= 90_000
  time.back()
  expect(time.now()).toBe(1_010 + 60_000 + 100)
})
