// A restart may resume the queue. A restored copy may predate a completed external call.
import { existsSync, mkdirSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import * as proof from './helpers/postgres-proof'
import { agentChat } from '../src/core/postgres/agent-chat'
import type { AgentService, ReplyOutcome } from '../src/core/postgres/openai-responses'
import { answerRpc } from '../src/core/postgres/server-messages'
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
  const requests: string[] = []
  const service: AgentService = {
    model: 'test',
    reply: async (request) => {
      requests.push(JSON.stringify(request))
      if (requests.length === 1) return { ...answer, calls: [{ name: 'create_channel', arguments: '{"name":"meeting"}' }] }
      return requests.length === 2 ? blocked : answer
    }
  }
  const bytes = Buffer.from('example file contents '.repeat(8_000))
  const file = { name: 'notes.txt', data: bytes.toString('base64') }

  try {
    mkdirSync(original)
    await prepareProof(original)
    const alpha = loadProof(original)[0]!
    const pool = await startInstallation(alpha)
    const source = agentChat(pool, { service, revocations: revocationsOf(alpha), limits: { running: 1 } })
    let conversationId: string
    let decision: string
    let attachmentId: string
    const send = (chat: typeof source.chat, data = file) =>
      answerRpc(chat, me, 'sendMessage', { conversationId, clientId: 'one-request', text: 'propose a channel', files: [data] })
    try {
      const agent = await source.agents.create(me.id, { name: 'Example' })
      conversationId = (await source.agents.openDm(me.id, agent.id)).id
      await source.replies.start()
      // Two deliveries of the same request produce a single attachment, service call and proposal.
      await Promise.all([send(source.chat), send(source.chat)])
      await source.replies.idle()
      expect(requests).toHaveLength(1)
      const messages = (await source.chat.snapshot(me)).messages.filter((m) => m.conversationId === conversationId && m.author.kind === 'person')
      expect(messages).toHaveLength(1)
      expect(messages[0]!.attachments).toHaveLength(1)
      attachmentId = messages[0]!.attachments![0]!.id
      const replies = await source.replies.replies(me.id, conversationId)
      expect(replies).toHaveLength(1)
      expect(replies[0]!.proposal?.status).toBe('pending')
      decision = replies[0]!.proposal!.id
      await expect(send(source.chat, { ...file, data: Buffer.from('other').toString('base64') })).rejects.toThrow()
      await source.chat.sendMessage(me, { conversationId, text: 'in flight' })
      await expect.poll(() => requests.length).toBe(2)
      await source.chat.sendMessage(me, { conversationId, text: 'waiting' })
      const queued = await source.replies.replies(me.id, conversationId)
      expect(queued.map((r) => r.status).sort()).toEqual(['done', 'pending', 'running'])
      await backupInstallation(original, 'alpha', copy)
      expect((await source.tools.decide(me.id, decision, 'approved')).status).toBe('done')
      release(answer)
      await source.replies.idle()
      expect(requests).toHaveLength(3)
    } finally {
      release(answer)
      await source.replies.stop()
      await pool.end()
    }
    await stopServer(alpha)

    // A port free in the host process may already belong to a different Docker server.
    const beta = loadProof(original)[1]!
    const picked = vi.spyOn(proof, 'freePort').mockResolvedValueOnce(beta.port)
    const { installation } = await restoreBackup(copy, target, registry).finally(() => picked.mockRestore())
    expect(installation.port).not.toBe(beta.port)
    const [reopened] = loadProof(target, ['alpha'])
    expect(reopened!.port).toBe(installation.port)
    await (await startInstallation(beta)).end()
    const restored = await startInstallation(reopened!)
    const back = agentChat(restored, { service, revocations: revocationsOf(installation, registry) })
    try {
      await back.replies.start()
      await send(back.chat)
      await back.replies.idle()
      expect(requests).toHaveLength(3)
      const replies = await back.replies.replies(me.id, conversationId)
      expect(replies.map((r) => r.reason ?? r.status).sort()).toEqual(['done', 'interrupted', 'interrupted'])
      // The copy cannot replay a decision that might already have taken effect on the original.
      expect(replies.find((r) => r.proposal?.id === decision)?.proposal).toMatchObject({ status: 'expired', state: 'expired' })
      await expect(back.tools.decide(me.id, decision, 'approved')).resolves.toMatchObject({ status: 'expired' })
      expect((await back.chat.snapshot(me)).conversations.some((c) => c.name === 'meeting')).toBe(false)
      expect((await back.chat.attachmentFile(me, attachmentId))?.data.equals(bytes)).toBe(true)
      await back.chat.sendMessage(me, { conversationId, text: 'after recovery' })
      await back.replies.idle()
      expect(requests).toHaveLength(4)
      for (const request of requests) {
        expect(request).not.toContain(file.name)
        expect(request).not.toContain(file.data.slice(0, 60))
        expect(request).not.toContain('example file contents')
      }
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
