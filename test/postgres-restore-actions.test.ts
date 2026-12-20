// A restart may resume the queue. A restored copy may predate a completed external call.
import { existsSync, mkdirSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { agentChat } from '../src/core/postgres/agent-chat'
import type { AgentService, ReplyOutcome } from '../src/core/postgres/openai-responses'
import { backupInstallation, discardBackup, restoreBackup } from './helpers/postgres-backup'
import { cleanProof, defaultRevocations, discardRevocations, FIXTURE, loadProof, prepareProof, revocationsOf, startInstallation, stopServer } from './helpers/postgres-proof'

it.skipIf(process.env['POSTGRES_PROOF'] !== '1')('keeps the chat but never dispatches an old request from a restored copy', async () => {
  const parent = mkdtempSync(join(tmpdir(), 'pg-recovery-actions-'))
  const original = join(parent, 'original')
  const copy = join(parent, 'copy')
  const target = join(parent, 'target')
  const registry = defaultRevocations(original)
  const me = { id: FIXTURE.owner }
  const answer: ReplyOutcome = { ok: true, text: 'done', cut: false }
  let release!: (outcome: ReplyOutcome) => void
  const blocked = new Promise<ReplyOutcome>((resolve) => (release = resolve))
  let calls = 0
  const service: AgentService = { model: 'test', reply: async () => ++calls === 2 ? blocked : answer }

  try {
    mkdirSync(original)
    await prepareProof(original)
    const alpha = loadProof(original)[0]!
    const pool = await startInstallation(alpha)
    const source = agentChat(pool, { service, revocations: revocationsOf(alpha), limits: { running: 1 } })
    let conversationId: string
    try {
      const agent = await source.agents.create(me.id, { name: 'Example' })
      conversationId = (await source.agents.openDm(me.id, agent.id)).id
      await source.replies.start()
      await source.chat.sendMessage(me, { conversationId, text: 'already answered' })
      await source.replies.idle()
      await source.chat.sendMessage(me, { conversationId, text: 'in flight' })
      await expect.poll(() => calls).toBe(2)
      await source.chat.sendMessage(me, { conversationId, text: 'waiting' })
      const queued = await source.replies.replies(me.id, conversationId)
      expect(queued.map((r) => r.status).sort()).toEqual(['done', 'pending', 'running'])
      await backupInstallation(original, 'alpha', copy)
      release(answer)
      await source.replies.idle()
      expect(calls).toBe(3)
    } finally {
      release(answer)
      await source.replies.stop()
      await pool.end()
    }
    await stopServer(alpha)

    const { installation } = await restoreBackup(copy, target, registry)
    const restored = await startInstallation(installation)
    const back = agentChat(restored, { service, revocations: revocationsOf(installation, registry) })
    try {
      await back.replies.start()
      await back.replies.idle()
      expect(calls).toBe(3)
      const replies = await back.replies.replies(me.id, conversationId)
      expect(replies.map((r) => r.reason ?? r.status).sort()).toEqual(['done', 'interrupted', 'interrupted'])
      await back.chat.sendMessage(me, { conversationId, text: 'after recovery' })
      await back.replies.idle()
      expect(calls).toBe(4)
    } finally {
      await back.replies.stop()
      await restored.end()
    }
  } finally {
    for (const root of [target, original]) if (existsSync(join(root, 'proof.json'))) await cleanProof(root)
    discardBackup(copy)
    discardRevocations(registry)
  }
}, 180_000)
