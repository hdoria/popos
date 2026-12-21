// The page's message search on PostgreSQL, with synthetic authors, invitations and history.
import { existsSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Pool } from 'pg'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import type { NewMessage } from '../src/core/message-routing'
import { snippetOf } from '../src/core/message-snippet'
import { PostgresChannels } from '../src/core/postgres/channels'
import { PostgresChat } from '../src/core/postgres/chat'
import { PostgresPeople } from '../src/core/postgres/people'
import { answerRpc } from '../src/core/postgres/server-messages'
import type { MessageHit, PersonAccess } from '../src/shared/types'
import { cleanProof, defaultRevocations, discardRevocations, FIXTURE, loadProof, prepareProof, revocationsOf, startInstallation } from './helpers/postgres-proof'

const { owner, general, closed } = FIXTURE
const now = Date.UTC(2026, 5, 1)
const invitedAt = now - 60_000
const long = `${'a'.repeat(200)} o relatório final ${'b'.repeat(200)}`

it('centres the snippet on what was found, even searched without accents', () => {
  expect(snippetOf(long, 'RELATORIO')).toContain('o relatório final')
})

describe.skipIf(process.env['POSTGRES_PROOF'] !== '1')('searching messages on PostgreSQL', () => {
  let root = ''
  let pool: Pool
  let chat: PostgresChat
  let member: string
  let restricted: string
  let serial = 0

  async function invite(name: string, access?: PersonAccess): Promise<string> {
    const people = new PostgresPeople(pool)
    const { code } = await people.createInvite({ id: owner }, { role: 'member', ...(access ? { access } : {}) }, invitedAt)
    const result = await people.join(code, name, invitedAt + 1)
    if ('error' in result) throw new Error(result.error)
    return result.person.id
  }

  beforeAll(async () => {
    root = join(mkdtempSync(join(tmpdir(), 'pg-message-search-')), 'proof')
    await prepareProof(root)
    const installation = loadProof(root)[0]!
    pool = await startInstallation(installation)
    chat = new PostgresChat(pool, { revocations: revocationsOf(installation) })
    await pool.query(`INSERT INTO agents (id, name, handle, created_at, updated_at) VALUES
      ('lia', 'Lia', 'lia', 1, 1), ('sec', 'Secretaria', 'sec', 1, 1)`)
    await pool.query("UPDATE conversations SET agent_ids = '{lia}' WHERE id = $1", [general])
    await pool.query("INSERT INTO conversations (id, kind, name, owner, created_at) VALUES ('private', 'dm', 'lia', $1, 1)", [owner])
    member = await invite('Bia')
    restricted = await invite('Carl', { mode: 'picked', sectors: [], agents: ['lia'], channels: [general] })
  }, 300_000)

  afterEach(async () => {
    await pool.query("DELETE FROM messages WHERE id LIKE 'search-%'")
  })

  afterAll(async () => {
    await pool?.end()
    if (root && existsSync(join(root, 'proof.json'))) await cleanProof(root)
    if (root) discardRevocations(defaultRevocations(root))
  }, 120_000)

  async function say(text: string, fields: Partial<Pick<NewMessage, 'conversationId' | 'author' | 'at' | 'routine'>> = {}): Promise<string> {
    const id = `search-${++serial}`
    const { conversationId = general, author = { kind: 'agent', id: 'lia' }, at = now, routine } = fields
    await pool.query('INSERT INTO messages (id, conversation_id, author_kind, author_id, text, at, routine_run) VALUES ($1, $2, $3, $4, $5, $6, $7)',
      [id, conversationId, author.kind, author.id, text, at, routine ?? null])
    return id
  }

  function search(id: string, q: string, conversationId?: string): Promise<MessageHit[]> {
    return answerRpc(chat, { id }, 'searchMessages', { q, ...(conversationId ? { conversationId } : {}) }, now) as Promise<MessageHit[]>
  }

  it('limits a conversation search before ranking and still checks membership', async () => {
    const author = { kind: 'person', id: owner } as const
    const messageId = await say('girassol', { author, conversationId: closed, at: now - 10 })
    for (let i = 0; i < 9; i++) await say('girassol', { author, at: now - i })
    expect((await search(owner, 'girassol')).map(h => h.conversationId)).toEqual(Array(8).fill(general))
    expect(await search(owner, 'girassol', closed)).toMatchObject([{ messageId, conversationId: closed }])
    expect(await search(member, 'girassol', closed)).toEqual([])
    expect(await search(owner, 'girassol', 'missing')).toEqual([])
  })

  it('finds the text, the words around it, who wrote it and where', async () => {
    const text = 'O fechamento do dia saiu com o relatório do ETF de bitcoin anexado.'
    const messageId = await say(text)
    await say('nada a ver', { author: { kind: 'person', id: owner } })
    expect(await search(owner, 'etf de bitcoin')).toEqual([
      { conversationId: general, messageId, where: '#alpha-general', author: 'Lia', snippet: text, at: now }
    ])
  })

  it('shows the current channel label or falls back to its name, without disclosing a hidden channel', async () => {
    const channels = new PostgresChannels(pool, chat)
    const name = 'fechamento-do-dia'
    const id = await channels.createChannel({ id: owner }, { name, label: 'Fechamento do dia', agentIds: ['lia'] }, now - 10)
    const hidden = await channels.createChannel({ id: owner }, { name: 'balanco', label: 'Balanço Interno', people: [] }, now - 10)
    const messageId = await say('fechou em alta', { conversationId: id })
    const privateId = await say('fechou o caixa', { conversationId: hidden, at: now - 1 })
    const hit = { conversationId: id, messageId, where: '#Fechamento do dia', author: 'Lia', snippet: 'fechou em alta', at: now }
    expect(await search(owner, 'fechou')).toMatchObject([hit, { messageId: privateId, where: '#Balanço Interno' }])
    expect(await search(member, 'fechou')).toEqual([hit])
    expect(await search(member, 'fechou', hidden)).toEqual([])
    await channels.renameChannel({ id: owner }, { id, name, label: '  Último Pregão  ' })
    expect(await search(member, 'fechou', id)).toEqual([{ ...hit, where: '#Último Pregão' }])
    await channels.renameChannel({ id: owner }, { id, name, label: '' })
    expect(await search(member, 'fechou')).toEqual([{ ...hit, where: '#fechamento-do-dia' }])
  })

  it('hides only the credit of an agent outside the reader\'s access', async () => {
    const messageId = await say('plano secreto do trimestre', { author: { kind: 'agent', id: 'sec' } })
    const visible = await say('plano secreto da semana', { at: now - 1 })
    expect(await search(restricted, 'plano secreto')).toMatchObject([
      { messageId, snippet: 'plano secreto do trimestre', author: '' },
      { messageId: visible, author: 'Lia' }
    ])
    expect(await search(owner, 'plano secreto')).toMatchObject([
      { messageId, author: 'Secretaria' },
      { messageId: visible, author: 'Lia' }
    ])
  })

  it('ignores accents and case and keeps the original text in each snippet', async () => {
    const text = 'O último relatório das Ações saiu.'
    await say(text)
    for (const q of ['último', 'Último', 'ULTIMO', 'ultimo', 'relatorio', 'RELATÓRIO', 'AÇÕES', 'acoes']) {
      expect((await search(owner, q)).map(h => h.snippet), q).toEqual([text])
    }
    await say(long, { at: now - 1 })
    expect((await search(owner, 'RELATORIO')).map(h => h.snippet)).toEqual([text, snippetOf(long, 'RELATORIO')])
  })

  it('excludes private conversations and channel history before the first invitation', async () => {
    const author = { kind: 'person', id: owner } as const
    const hidden = await say('salário do time', { author, conversationId: closed })
    const dm = await say('salário em particular', { author, conversationId: 'private', at: now - 1 })
    const earlier = await say('folha anterior', { author, at: invitedAt - 1 })
    const current = await say('folha atual', { author, at: now })
    expect(await search(member, 'salário')).toEqual([])
    expect(await search(owner, 'salário')).toMatchObject([
      { messageId: hidden, conversationId: closed, where: '#alpha-board' },
      { messageId: dm, conversationId: 'private', where: 'Lia' }
    ])
    expect(await search(member, 'folha')).toMatchObject([{ messageId: current }])
    expect(await search(owner, 'folha')).toMatchObject([{ messageId: current }, { messageId: earlier }])
  })

  it('finds nothing under two letters and caps the hits at the eight newest', async () => {
    for (let i = 0; i < 40; i++) await say(`relatório ${i}`, { at: now - 40 + i })
    expect(await search(owner, 'r')).toEqual([])
    expect((await search(owner, 'relatório')).map(h => h.snippet)).toEqual(Array.from({ length: 8 }, (_, i) => `relatório ${39 - i}`))
  })

  it('reads % and _ as letters, not wildcards', async () => {
    await say('subiu 5% hoje')
    await say('subiu 50 hoje')
    await say('série 5_ hoje')
    expect((await search(owner, '5%')).map(h => h.snippet)).toEqual(['subiu 5% hoje'])
    expect((await search(owner, '5_')).map(h => h.snippet)).toEqual(['série 5_ hoje'])
  })

  it('only reads messages newer than the 180-day cutoff', async () => {
    const day = 86_400_000
    await say('mensagem antiga', { at: now - 400 * day })
    await say('mensagem no limite', { at: now - 180 * day })
    await say('mensagem no intervalo', { at: now - 180 * day + 1 })
    await say('mensagem nova')
    expect((await search(owner, 'mensagem')).map(h => h.snippet)).toEqual(['mensagem nova', 'mensagem no intervalo'])
  })

  it('credits a routine with the name recorded when it ran', async () => {
    const messageId = await say('resumo da manhã pronto', {
      author: { kind: 'routine', id: FIXTURE.routine },
      routine: { name: 'Resumo da manhã', scheduledAt: now, late: false }
    })
    expect(await search(owner, 'resumo da manhã')).toMatchObject([{ messageId, author: 'Resumo da manhã' }])
  })

  it('scans only the 20,000 newest messages before matching any text', async () => {
    const needle = await say('agulha antiga', { at: now - 20_000 })
    await pool.query(`INSERT INTO messages (id, conversation_id, author_kind, author_id, text, at)
      SELECT 'search-straw-' || i, $1, 'agent', 'lia', 'palha ' || i, $2::bigint + i
      FROM generate_series(1, 19999) AS t(i)`, [general, now - 20_000])
    expect(await search(owner, 'agulha', general)).toMatchObject([{ messageId: needle, snippet: 'agulha antiga' }])
    await say('palha 20000')
    expect(await search(owner, 'agulha', general)).toEqual([])
    expect((await search(owner, 'palha', general)).map(h => h.snippet)).toEqual(Array.from({ length: 8 }, (_, i) => `palha ${20_000 - i}`))
  }, 30_000)
})
