import type { Pool } from 'pg'
import { afterEach, beforeEach, expect, it, test, vi } from 'vitest'
import { Refusal } from '../src/core/postgres/refusal'
import { RoutineClock } from '../src/server/postgres-routines'
import { refuseAgent } from '../src/shared/agents'

const due = (id: string) => ({ id, next_at: '123', owner: 'writer', scope: 'me' })
const REFUSED = new Refusal('Routine dispatch refused')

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
    if (id !== 'last') refuseAgent('busy')
  })
  clock.start()
  await vi.advanceTimersByTimeAsync(30_100)
  await clock.stop()
  expect(query.mock.calls.map(([, values]) => values.slice(1, 3))).toEqual([[null, null], ['123', '31'], [null, null]])
  expect(runRoutine).toHaveBeenCalledTimes(33)
  expect(tell).toHaveBeenCalledExactlyOnceWith({ type: 'routines_changed' }, 'writer')
  expect(log).toHaveBeenCalledExactlyOnceWith(REFUSED)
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

test('reports routines without room once a minute, however many there are', async () => {
  const { clock, query, log, runRoutine } = setup()
  query.mockResolvedValue({ rows: [due('first'), due('second'), due('third')] })
  runRoutine.mockImplementation(async () => refuseAgent('busy'))
  clock.start()
  await vi.advanceTimersByTimeAsync(45_100)
  expect(runRoutine).toHaveBeenCalledTimes(12)
  expect(log.mock.calls).toStrictEqual([[REFUSED]])
  await vi.advanceTimersByTimeAsync(15_000)
  expect(runRoutine).toHaveBeenCalledTimes(15)
  expect(log.mock.calls).toStrictEqual([[REFUSED], [REFUSED]])
  await vi.advanceTimersByTimeAsync(45_000)
  await clock.stop()
  expect(runRoutine).toHaveBeenCalledTimes(24)
  expect(log.mock.calls).toStrictEqual([[REFUSED], [REFUSED]])
})

test('reports every kind of refusal together', async () => {
  const { clock, query, log, runRoutine } = setup()
  query.mockResolvedValue({ rows: [due('first'), due('second')] })
  runRoutine.mockImplementation(async (_person, id) => {
    if (id === 'first') {
      refuseAgent('not-found')
    }
    throw new Refusal('Offline')
  })
  clock.start()
  await vi.advanceTimersByTimeAsync(15_100)
  await clock.stop()
  expect(runRoutine).toHaveBeenCalledTimes(4)
  expect(log.mock.calls).toStrictEqual([[REFUSED]])
})

test('reports every failure, also between routines without room', async () => {
  const { clock, query, log, runRoutine } = setup()
  const failed = new Error('unavailable')
  query.mockResolvedValue({ rows: [due('first'), due('broken'), due('last')] })
  runRoutine.mockImplementation(async (_person, id) => {
    if (id === 'broken') {
      throw failed
    }
    refuseAgent('busy')
  })
  clock.start()
  await vi.advanceTimersByTimeAsync(30_100)
  await clock.stop()
  expect(runRoutine).toHaveBeenCalledTimes(9)
  expect(log.mock.calls).toStrictEqual([[REFUSED], [failed], [failed], [failed]])
})
