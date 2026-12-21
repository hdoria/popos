import type { Pool } from 'pg'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { Refusal } from '../src/core/postgres/refusal'
import { RoutineClock } from '../src/server/postgres-routines'

const due = (id: string) => ({ id, next_at: '123', owner: 'writer', scope: 'me' })

function setup() {
  const runRoutine = vi.fn().mockResolvedValue({ id: 'sent' })
  const query = vi.fn().mockResolvedValue({ rows: [] })
  const tell = vi.fn()
  const log = vi.fn()
  const clock = new RoutineClock({ chat: { runRoutine }, tell }, { query } as unknown as Pool, log)
  return { clock, query, tell, log, runRoutine }
}

beforeEach(() => { vi.useFakeTimers({ now: 456 }) })
afterEach(() => { vi.useRealTimers() })

it('drains a started dispatch on stop and neither overlaps ticks nor starts another dispatch', async () => {
  const { clock, query, runRoutine } = setup()
  let release!: () => void
  const gate = new Promise<void>((resolve) => { release = resolve })
  runRoutine.mockImplementationOnce(() => gate)
  query.mockResolvedValue({ rows: [due('first'), due('second')] })
  clock.start()
  clock.start()
  await vi.advanceTimersByTimeAsync(31_000)
  expect(query).toHaveBeenCalledOnce()
  expect(runRoutine).toHaveBeenCalledExactlyOnceWith({ id: 'writer' }, 'first', 456, 123)
  const closed = vi.fn()
  const stopping = clock.stop().then(closed)
  await vi.advanceTimersByTimeAsync(30_000)
  expect(closed).not.toHaveBeenCalled()
  release()
  await stopping
  await vi.advanceTimersByTimeAsync(30_000)
  expect(runRoutine).toHaveBeenCalledOnce()
  expect(query).toHaveBeenCalledOnce()
  expect(vi.getTimerCount()).toBe(0)
})

it('continues past a full batch of busy owners before retrying the first slot', async () => {
  const { clock, query, tell, log, runRoutine } = setup()
  query.mockResolvedValueOnce({ rows: Array.from({ length: 32 }, (_, i) => due(String(i))) })
    .mockResolvedValueOnce({ rows: [due('last')] })
  runRoutine.mockImplementation(async (_person, id) => {
    if (id !== 'last') throw new Refusal('Busy')
  })
  clock.start()
  await vi.advanceTimersByTimeAsync(30_100)
  await clock.stop()
  expect(query.mock.calls.map(([, values]) => values.slice(1, 3))).toEqual([[null, null], ['123', '31'], [null, null]])
  expect(runRoutine).toHaveBeenCalledTimes(33)
  expect(tell).toHaveBeenCalledExactlyOnceWith({ type: 'routines_changed' }, 'writer')
  expect(log).toHaveBeenCalledExactlyOnceWith(new Refusal('Routine dispatch refused'))
})

it('recovers from a failed scan and keeps dispatching after a failed job', async () => {
  const { clock, query, log, runRoutine } = setup()
  const failed = new Error('unavailable')
  query.mockRejectedValueOnce(failed).mockResolvedValueOnce({ rows: [due('first'), due('second')] })
  runRoutine.mockRejectedValueOnce(failed)
  clock.start()
  await vi.advanceTimersByTimeAsync(15_100)
  await clock.stop()
  expect(log.mock.calls).toEqual([[failed], [failed]])
  expect(runRoutine).toHaveBeenCalledTimes(2)
})
