import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { RevocationLog } from '../src/core/postgres/revocations'

// Windows runs the format tests for the desktop client, but cannot fsync a
// directory. Keep real file flushes everywhere and both flushes on server hosts.
vi.mock('node:fs', async (original) => {
  const fs = await original<typeof import('node:fs')>()
  if (process.platform !== 'win32') return fs
  return {
    ...fs,
    fsyncSync(fd: number) {
      if (!fs.fstatSync(fd).isDirectory()) fs.fsyncSync(fd)
    }
  }
})

it('upgrades the registry with the first deletion and keeps earlier membership entries', () => {
  const dir = mkdtempSync(join(tmpdir(), 'conversation-registry-'))
  try {
    const identity = { id: 'proof', name: 'Example', keyFingerprint: 'example' }
    const log = RevocationLog.create(dir, identity)
    const header = () => JSON.parse(readFileSync(log.path, 'utf8').split('\n')[0]!)
    const left = { id: 'first', at: 1, conversationId: 'one', removed: ['member'], members: ['owner'] }
    log.record(left)
    expect(header().format).toBe(1)
    const deletion = { id: 'second', at: 2, conversationId: 'two', removed: ['member'], members: [], deleted: true as const }
    expect(() => log.record({ ...deletion, members: ['owner'] })).toThrow(/incomplete/)
    expect(() => log.record({ ...deletion, keeper: 'owner' })).toThrow(/incomplete/)
    expect(header().format).toBe(1)
    log.record(deletion)
    const last = { ...left, id: 'third', at: 3, conversationId: 'three' }
    RevocationLog.open(dir, identity).record(last)
    expect(header()).toMatchObject({ format: 2, registry: log.registry })
    expect(log.read()).toEqual([left, deletion, last])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
