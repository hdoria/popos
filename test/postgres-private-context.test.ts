// Text and service calls are fictitious. Both installations use the same ids for different people.
import { existsSync, mkdirSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Pool } from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { PostgresAdministration } from '../src/core/postgres/administration'
import { agentChat } from '../src/core/postgres/agent-chat'
import { PostgresChannels } from '../src/core/postgres/channels'
import { DmSummaries } from '../src/core/postgres/dm-summaries'
import { PersonalMemories } from '../src/core/postgres/memories'
import type { AgentService, ReplyRequest } from '../src/core/postgres/openai-responses'
import { openingFor } from '../src/core/postgres/opening'
import { Refusal } from '../src/core/postgres/refusal'
import { AGENT_LIMITS } from '../src/shared/agents'
import { personScope } from '../src/shared/types'
import { cleanProof, defaultRevocations, discardRevocations, FIXTURE, loadProof, prepareProof, type ProofInstallation, revocationsOf, startInstallation } from './helpers/postgres-proof'

const { owner, member, general } = FIXTURE
const add = (text: string) => ({ op: 'add' as const, scope: 'me', text })
const answer = { ok: true as const, text: 'Fictional result', cut: false }
function paused() {
  let started!: () => void
  let release!: () => void
  const ready = new Promise<void>((resolve) => { started = resolve })
  const wait = new Promise<void>((resolve) => { release = resolve })
  const service: AgentService = { model: 'fake', reply: async () => { started(); await wait; return answer } }
  return { ready, release, service }
}

describe.skipIf(process.env['POSTGRES_PROOF'] !== '1')('personal notes, summaries and the audience of each call', () => {
  let root = ''
  let alpha: ProofInstallation
  let beta: ProofInstallation
  let pool: Pool
  let other: Pool

  beforeAll(async () => {
    root = join(mkdtempSync(join(tmpdir(), 'private-context-')), 'proof')
    mkdirSync(root)
    await prepareProof(root)
    ;[alpha, beta] = loadProof(root) as [ProofInstallation, ProofInstallation]
    pool = await startInstallation(alpha)
    other = await startInstallation(beta)
  }, 300_000)

  afterAll(async () => {
    await pool?.end()
    await other?.end()
    if (root && existsSync(join(root, 'proof.json'))) await cleanProof(root)
    if (root) discardRevocations(defaultRevocations(root))
  }, 120_000)

  it('only the author sees, changes, forgets and finally purges each note', async () => {
    const told: string[] = []
    const notes = new PersonalMemories(pool, (_, who) => told.push(who))
    const read = async (id: string, db = pool) => (await openingFor(db, { id })).memories ?? []
    const now = Date.now()
    await expect(notes.save(owner, { ...add('forged'), scope: personScope(member) }, now)).rejects.toBeInstanceOf(Refusal)
    await expect(notes.save(member, add('  '), now)).rejects.toBeInstanceOf(Refusal)
    await notes.save(member, add('private draft'), now)
    const { id } = (await read(member))[0]!
    expect(await read(owner)).toEqual([])
    expect(await read(member, other)).toEqual([])
    await expect(notes.save(owner, { op: 'edit', id, text: 'not yours' }, now)).rejects.toBeInstanceOf(Refusal)
    await expect(notes.save(member, { op: 'purge', id }, now)).rejects.toBeInstanceOf(Refusal)
    await notes.save(member, { op: 'edit', id, text: 'edited' }, now + 1)
    await notes.save(member, { op: 'confirm', id }, now + 2)
    expect(await read(member)).toMatchObject([{ text: 'edited', confirmedAt: now + 2, scope: personScope(member) }])
    await notes.save(member, { op: 'forget', id, reason: 'old' }, now + 3)
    expect(await read(member)).toMatchObject([{ state: 'forgotten', reason: 'old' }])
    await expect(notes.save(owner, { op: 'purge', id }, now)).rejects.toBeInstanceOf(Refusal)
    await notes.save(member, { op: 'purge', id }, now + 4)
    expect(await read(member)).toEqual([])
    expect(told).toEqual(Array(5).fill(member))
  })

  it('keeps private background out of channels, requests by others and summary generation', async () => {
    const requests: ReplyRequest[] = []
    const service: AgentService = { model: 'fake', reply: async (r) => { requests.push(r); return answer } }
    const w = agentChat(pool, { revocations: revocationsOf(alpha), service, deliver: () => {} })
    const summaries = new DmSummaries(pool, w.chat, service)
    const notes = new PersonalMemories(pool, () => {})
    await w.replies.start()
    const send = async (id: string, conversationId: string, text: string) => {
      const previous = requests.length
      await w.chat.sendMessage({ id }, { conversationId, text })
      await w.replies.idle()
      expect(requests).toHaveLength(previous + 1)
      return JSON.stringify(requests.at(-1))
    }
    try {
      const agent = await w.agents.create(owner, { name: 'Iris', handle: 'iris' })
      const dm = await w.agents.openDm(member, agent.id)
      const second = await w.agents.openDm(owner, agent.id)
      await notes.save(member, add('private reference'), Date.now())
      const id = (await openingFor(pool, { id: member })).memories![0]!.id
      await expect(summaries.save(owner, dm.id, 'not yours')).rejects.toBeInstanceOf(Refusal)
      await expect(summaries.save(owner, general, 'shared')).rejects.toBeInstanceOf(Refusal)
      await expect(summaries.generate(member, dm.id)).rejects.toBeInstanceOf(Refusal)
      await summaries.save(member, dm.id, 'private recap')
      expect((await w.agents.openDm(member, agent.id)).summary).toBe('private recap')
      const request = await send(member, dm.id, 'hello Iris')
      expect(request).toContain('private reference')
      expect(request).toContain('private recap')
      expect(requests[0]!.instructions).not.toContain('private reference')
      expect(requests[0]!.input.reduce((n, m) => n + m.text.length, 0)).toBeLessThanOrEqual(AGENT_LIMITS.context)
      expect(await send(member, general, '@iris anyone?')).not.toMatch(/private reference|private recap/)
      expect(await send(owner, second.id, 'test')).not.toMatch(/private reference|private recap/)
      await summaries.generate(member, dm.id)
      expect(requests.at(-1)!.input).toEqual([{ role: 'user', text: 'hello Iris' }, { role: 'assistant', text: answer.text }])
      expect(requests.at(-1)!.tools).toBeUndefined()
      expect(requests.at(-1)!.waits).toBeTypeOf('function')
      expect((await w.agents.openDm(member, agent.id)).summary).toBe(answer.text)
      await notes.save(member, { op: 'forget', id }, Date.now())
      expect(await send(member, dm.id, 'hello again')).not.toContain('private reference')

      const gate = paused()
      const slow = new DmSummaries(pool, w.chat, {
        model: 'fake', reply: (request, signal) => request.input[0]?.text === 'test' ? Promise.resolve(answer) : gate.service.reply(request, signal)
      })
      const inFlight = slow.generate(member, dm.id)
      await gate.ready
      await expect(slow.generate(member, dm.id)).rejects.toBeInstanceOf(Refusal)
      // Someone else may summarize their own DM while this request is waiting.
      await slow.generate(owner, second.id)
      await summaries.save(member, dm.id, 'newer edit')
      gate.release()
      await expect(inFlight).rejects.toBeInstanceOf(Refusal)
      expect((await w.agents.openDm(member, agent.id)).summary).toBe('newer edit')
    } finally {
      await w.replies.stop()
    }
  })

  it('a fixed agent needs a mention in a team, and loses its implicit request when unpinned', async () => {
    const calls: ReplyRequest[] = []
    const gate = paused()
    const service: AgentService = { model: 'fake', reply: async (request, signal) => {
      calls.push(request)
      return calls.length === 1 ? gate.service.reply(request, signal) : answer
    } }
    const w = agentChat(other, { revocations: revocationsOf(beta), service, deliver: () => {} })
    const channels = new PostgresChannels(other, w.chat)
    const notes = new PersonalMemories(other, () => {})
    await w.replies.start()
    try {
      const agent = await w.agents.create(owner, { name: 'Luz', handle: 'luz' })
      const id = await channels.createChannel({ id: owner }, { name: 'plain', agentIds: [agent.id] })
      const send = (text: string) => w.chat.sendMessage({ id: owner }, { conversationId: id, text })
      await send('just us')
      await w.replies.idle()
      expect(calls).toEqual([])
      await notes.save(member, add('delete on removal'), Date.now())
      const dm = await w.agents.openDm(member, agent.id)
      await new DmSummaries(other, w.chat).save(member, dm.id, 'discard this note')
      await new PostgresAdministration(other).removePerson(owner, member)
      expect((await other.query('SELECT summary, summary_at FROM conversations WHERE id = $1', [dm.id])).rows).toEqual([{ summary: null, summary_at: null }])
      expect((await other.query('SELECT * FROM personal_memories')).rows).toEqual([])
      await expect(notes.save(member, add('removed'), Date.now())).rejects.toBeInstanceOf(Refusal)
      await send('answer automatically')
      await gate.ready
      await channels.setChannelMembers({ id: owner }, { id, agentIds: [] })
      gate.release()
      await w.replies.idle()
      expect((await other.query('SELECT status, reason FROM agent_replies')).rows).toEqual([{ status: 'refused', reason: 'revoked' }])
      await send('@luz explicit')
      await w.replies.idle()
      expect(calls).toHaveLength(2)
      expect((await other.query("SELECT text FROM messages WHERE author_kind='agent'")).rows).toEqual([{ text: answer.text }])
    } finally {
      gate.release()
      await w.replies.stop()
    }
  })
})
