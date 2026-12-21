import type { Pool } from 'pg'
import { afterEach, expect, it, vi } from 'vitest'
import { WhatsAppAdmin } from '../src/core/postgres/whatsapp-admin'
import { PostgresWhatsApp } from '../src/server/postgres-whatsapp'

const day = 24 * 60 * 60 * 1000

afterEach(() => {
  vi.restoreAllMocks()
  vi.useRealTimers()
})

it('continues retention without registering controls when the operator disables sessions', async () => {
  vi.useFakeTimers()
  const register = vi.fn()
  const resume = vi.spyOn(WhatsAppAdmin.prototype, 'resume').mockResolvedValue([])
  const prune = vi.spyOn(WhatsAppAdmin.prototype, 'prune').mockResolvedValue(undefined)
  const service = new PostgresWhatsApp({ register, tell: vi.fn() }, {} as Pool)
  await service.start()
  expect(register).not.toHaveBeenCalled()
  expect(resume).toHaveBeenCalledOnce()
  await vi.advanceTimersByTimeAsync(day)
  expect(prune).toHaveBeenCalledOnce()
  await service.stop()
  expect(vi.getTimerCount()).toBe(0)
})

it('prunes daily without overlapping, and drains the last sweep before closing the pool', async () => {
  vi.useFakeTimers()
  vi.spyOn(WhatsAppAdmin.prototype, 'resume').mockResolvedValue([])
  const cleanup = vi.spyOn(WhatsAppAdmin.prototype, 'prune').mockResolvedValue(undefined)
  const service = new PostgresWhatsApp({ register: vi.fn(), tell: vi.fn() }, {} as Pool, { sessions: [], bin: 'unused' })
  await service.start()
  await vi.advanceTimersByTimeAsync(day - 1)
  expect(cleanup).not.toHaveBeenCalled()
  await vi.advanceTimersByTimeAsync(1)
  expect(cleanup).toHaveBeenCalledOnce()

  let release!: () => void
  cleanup.mockImplementationOnce(() => new Promise<void>(resolve => { release = resolve }))
  await vi.advanceTimersByTimeAsync(2 * day)
  expect(cleanup).toHaveBeenCalledTimes(2)
  const stopped = vi.fn()
  const closing = service.stop().then(stopped)
  await vi.advanceTimersByTimeAsync(day)
  expect(stopped).not.toHaveBeenCalled()
  release()
  await closing
  await vi.advanceTimersByTimeAsync(day)
  expect(cleanup).toHaveBeenCalledTimes(2)
  expect(vi.getTimerCount()).toBe(0)
})
