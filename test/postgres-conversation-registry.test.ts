import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { RevocationLog } from '../src/core/postgres/revocations'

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
