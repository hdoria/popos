import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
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

    const retired = { id: 'fourth', agentId: 'agent', at: 3 }
    expect(() => log.record({ ...retired, agentId: '' })).toThrow(/incomplete/)
    expect(() => log.record({ ...retired, id: left.id })).toThrow(/already in/)
    const mixed = { ...deletion, ...retired }
    expect(() => log.record(mixed)).toThrow(/incomplete/)
    expect(header().format).toBe(2)
    log.record(retired)
    expect(header()).toMatchObject({ format: 3, registry: log.registry })
    const later = { ...deletion, id: 'fifth', conversationId: 'four' }
    RevocationLog.open(dir, identity).record(later)
    expect(header().format).toBe(3)
    expect(log.read()).toEqual([left, deletion, last, retired, later])

    // No one out: only a closing or a handover says that, and an older reader refuses it.
    const handed = { id: 'sixth', at: 4, conversationId: 'one', removed: [], members: ['member', 'owner'], keeper: 'member' }
    const { keeper, ...said } = handed
    for (const wrong of [said, { ...handed, keeper: 'other' }, { ...said, members: [], closed: true as const }, { ...said, members: [], deleted: true as const }]) expect(() => log.record(wrong)).toThrow(/incomplete/)
    expect(header().format).toBe(3)
    log.record(handed)
    log.record({ ...said, id: 'seventh', closed: true as const })
    expect(header()).toMatchObject({ format: 4, registry: log.registry })
    expect(log.read().at(-2)).toEqual({ ...said, keeper })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

it('rejects an agent deletion under an older format even with a valid checksum', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agent-registry-'))
  try {
    const identity = { id: 'proof', name: 'Example', keyFingerprint: 'example' }
    const log = RevocationLog.create(dir, identity)
    log.record({ id: 'first', agentId: 'agent', at: 1 })
    const [header, entry] = readFileSync(log.path, 'utf8').split('\n')
    const current = JSON.parse(header!)
    expect(current.format).toBe(3)
    for (const format of [1, 2]) {
      const body = JSON.stringify({ ...current, format }) + '\n' + entry + '\n'
      const sha256 = createHash('sha256').update(body).digest('hex')
      writeFileSync(log.path, body + JSON.stringify({ end: 1, sha256 }) + '\n')
      expect(() => RevocationLog.open(dir, identity)).toThrow(/format does not support line 2/)
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
