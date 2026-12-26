// Agents on PostgreSQL without a database (src/shared/agents.ts, src/core/postgres/openai-responses.ts): who may call
// one, what @ calls, what a page reads of an agent, and the AI service as the server talks to it. The service is
// always a transport of the test's own: nothing here reads the machine's environment or reaches OpenAI.
import { readdirSync, readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { toRecord } from '../src/core/postgres/agent-rows'
import { MIGRATIONS_DIR } from '../src/core/postgres/migrations'
import { DEFAULT_OPENAI_MODEL, type HttpAnswer, OPENAI_RESPONSES_URL, openAiService, type ReplyRequest, type Transport } from '../src/core/postgres/openai-responses'
import { MEMBER_DEFAULTS } from '../src/shared/administration'
import { agentsMentioned, failureNote, handleFrom, INVOKE_NEEDS, mentionedHandles, missingFor, REPLY_FAILURES, routineFailureNote, toAgent } from '../src/shared/agents'
import { FACE } from '../src/shared/felt'
import { inLang, LANGS } from '../src/shared/lang'

const KEY = 'test-key-not-real-0000'
const record = { wiki: 'none' as const, id: 'agent-1', name: 'Helper', handle: 'helper', instructions: 'Internal: answer as the sales desk.', createdAt: 1, updatedAt: 2 }
const request: ReplyRequest = { instructions: 'Be brief.', input: [{ role: 'user', text: 'Ana: hello' }, { role: 'assistant', text: 'Hi Ana' }, { role: 'user', text: 'Ana: and now?' }], maxOutputTokens: 64 }

// A transport that answers what the test says and keeps what it was sent.
function fake(answer: (signal: AbortSignal) => Promise<HttpAnswer> | HttpAnswer): { transport: Transport; sent: { url: string; headers: Record<string, string>; body: Record<string, unknown> }[] } {
  const sent: { url: string; headers: Record<string, string>; body: Record<string, unknown> }[] = []
  return {
    sent,
    transport: async (url, init) => {
      sent.push({ url, headers: init.headers, body: JSON.parse(init.body) as Record<string, unknown> })
      return answer(init.signal)
    }
  }
}
const json = (status: number, body: unknown): HttpAnswer => ({ status, json: async () => body })
const completed = (text: string): unknown => ({ id: 'resp_1', status: 'completed', output: [{ type: 'reasoning', summary: [] }, { type: 'message', role: 'assistant', content: [{ type: 'output_text', text, annotations: [] }] }] })

describe('who may call an agent', () => {
  it('asks for writing and calling agents in a channel, and writing to an agent too in a DM', () => {
    expect(INVOKE_NEEDS.channel).toEqual(['post', 'talk_to_agents'])
    expect(INVOKE_NEEDS.dm).toEqual(['post', 'talk_to_agents', 'dm_agents'])
    expect(missingFor('dm', MEMBER_DEFAULTS)).toEqual([])
    expect(missingFor('dm', ['post', 'talk_to_agents'])).toEqual(['dm_agents'])
    expect(missingFor('channel', ['dm_agents'])).toEqual(['post', 'talk_to_agents'])
  })

  it('calls only by explicit @handle, once each, and never from inside code', () => {
    expect(mentionedHandles('@Helper can you look? cc @helper and @sales-bot')).toEqual(['helper', 'sales-bot'])
    expect(mentionedHandles('mail ana@helper.com, `@helper` and ```\n@helper\n```')).toEqual([])
    expect(mentionedHandles('no one here')).toEqual([])
  })

  it('makes a handle from a name', () => {
    expect(handleFrom('Ana Lúcia (Vendas)')).toBe('ana-lucia-vendas')
    expect(handleFrom('  --Bot__ ')).toBe('bot')
    expect(handleFrom('x'.repeat(50))).toHaveLength(32)
  })

  it('routes a reused handle only to its current holder', () => {
    const replacement = { id: 'new', handle: 'helper' }
    expect(agentsMentioned(['helper'], [{ id: 'old', handle: null }, { id: 'older', handle: '' }, replacement])).toEqual([replacement])
  })
})

describe('an agent as a page reads it', () => {
  it('gives its instructions only to whoever may manage agents, and nothing of a model, key or tools', () => {
    const managed = toAgent(record, true)
    const seen = toAgent(record, false)
    expect(managed.instructions).toBe(record.instructions)
    expect(seen.instructions).toBe('')
    expect(JSON.stringify(seen)).not.toContain('Internal')
    expect(seen).toMatchObject({ id: 'agent-1', name: 'Helper', handle: 'helper', modelId: '', computer: false, web: false, browser: false, grants: {}, archived: false })
    expect(toAgent(record, false).color).toBe(seen.color)
  })

  it('shows its role and look to everyone who sees it, and the color made from its id until someone chooses', () => {
    const plain = toAgent(record, false)
    expect(plain.role).toBe('')
    expect(plain).not.toHaveProperty('avatar')
    const chosen = toAgent({ ...record, look: { avatar: FACE, avatarFinish: 'felt', color: 'rose' }, role: 'Answers suppliers' }, false)
    expect(chosen).toMatchObject({ avatar: FACE, avatarFinish: 'felt', color: 'rose', role: 'Answers suppliers' })
    expect(toAgent({ ...record, deleted: true, role: 'Answers suppliers' }, true).role).toBe('')
  })

  it('wears the plush when its look was saved with the fur it replaced', () => {
    const row = { id: record.id, name: record.name, handle: record.handle, role: '', effort: 'low' as const, instructions: '', wiki: 'none', ai_provider: null, ai_model: null, ai_account: null, testing: false, web: false, web_search: false, created_at: '1', updated_at: '1', archived_at: null, deleted_at: null }
    const saved = JSON.parse(JSON.stringify({ avatar: FACE, avatarFinish: 'fluffy', color: 'rose' }))
    expect(toRecord({ ...row, look: saved }).look).toEqual({ avatar: FACE, avatarFinish: 'felt', color: 'rose' })
    expect(toRecord({ ...row, look: { color: 'rose' } }).look).toEqual({ color: 'rose' })
  })

  it('keeps the deleted author recognizable and exposes no handle, instructions or wiki access', () => {
    const row = { id: record.id, name: record.name, handle: null, role: '', look: null, effort: 'low' as const, instructions: '', wiki: 'none', ai_provider: null, ai_model: null, ai_account: null, testing: false, web: false, web_search: false, created_at: '1', updated_at: '4', archived_at: '3', deleted_at: '4' }
    const author = toRecord(row)
    expect(author).toMatchObject({ deleted: true, archived: true, handle: '' })
    const expected = { id: record.id, name: record.name, color: toAgent(record, false).color, deleted: true, archived: true, handle: '', instructions: '', wiki: 'none' }
    expect(toAgent(author, false)).toMatchObject(expected)
    expect(toAgent({ ...record, deleted: true, wiki: 'read' }, true)).toMatchObject(expected)
    const archived = toRecord({ ...row, handle: record.handle, deleted_at: null })
    expect(archived).not.toHaveProperty('deleted')
    expect(toAgent(archived, true)).not.toHaveProperty('deleted')
    expect(toAgent(archived, true).handle).toBe(record.handle)
    expect(toAgent(record, true)).not.toHaveProperty('deleted')
  })

  it('has the migration hold the same failure codes as the code, and a note for every failure people see', () => {
    // Each migration that adds one says them all again: the last is what the database holds.
    const lists = readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith('.sql')).toSorted()
      .flatMap((f) => /agent_replies_reason_check\s+CHECK \(reason IN \(([^)]*)\)\)/.exec(readFileSync(`${MIGRATIONS_DIR}${f}`, 'utf8'))?.[1] ?? [])
    const reasons = lists.at(-1)!.split(',').map((x) => x.trim().replace(/'/g, ''))
    expect(reasons).toEqual([...REPLY_FAILURES])
    const seen = REPLY_FAILURES.filter((r) => r !== 'revoked')
    const notesIn = (code: string): string[] => inLang(code, () => seen.map((r) => failureNote(r)))
    // One of its own for each, in every language, and nothing of the service.
    const all = LANGS.flatMap(notesIn)
    expect(new Set(all).size).toBe(seen.length * LANGS.length)
    for (const note of all) expect(note).not.toMatch(/^core\.|openai|api key|http|status|\d{3}/i)
    expect(inLang('pt', () => failureNote('timeout'))).toContain('Não consegui responder')
  })

  it('tells nobody to ask again after a routine, but how the routine runs again', () => {
    const asks = /ask again|try asking|send your|answer you:|pergunte|tente|mande|a você|yeniden sor|tekrar sor|sormayı|yeniden gönder|sana /iu
    const seen = REPLY_FAILURES.filter((r) => r !== 'revoked')
    for (const code of LANGS) {
      const asking = (note: typeof failureNote) => inLang(code, () => seen.filter((r) => asks.test(note(r))))
      // The words are found where they are said to a person.
      expect(asking(failureNote)).toStrictEqual(['timeout', 'rate-limited', 'incomplete', 'empty', 'network', 'interrupted', 'plan-limit', 'account-private', 'page-edited'])
      expect(asking(routineFailureNote)).toStrictEqual([])
      expect(new Set(inLang(code, () => seen.map((r) => routineFailureNote(r)))).size).toBe(seen.length)
    }
    inLang('pt', () => {
      expect(routineFailureNote('page-edited')).toBe('Não consegui terminar esta resposta: uma página da wiki que eu estava lendo foi editada enquanto eu escrevia. A rotina roda de novo no próximo horário, se houver, ou por Rodar agora.')
      // What waits for someone to see to it says so, as anywhere.
      expect(routineFailureNote('signed-out')).toBe(failureNote('signed-out'))
      expect(routineFailureNote('plan-limit', 1)).toBe(failureNote('plan-limit', 1))
    })
  })
})

describe('the AI service', () => {
  it('is set up only by TUCANO_OPENAI_API_KEY, on gpt-5.4-mini unless TUCANO_OPENAI_MODEL says otherwise', () => {
    expect(openAiService({})).toBeUndefined()
    expect(openAiService({ OPENAI_API_KEY: KEY })).toBeUndefined()
    expect(openAiService({ TUCANO_OPENAI_API_KEY: '   ' })).toBeUndefined()
    expect(openAiService({ TUCANO_OPENAI_API_KEY: KEY, TUCANO_OPENAI_MODEL: 'bad model; rm' })).toBeUndefined()
    expect(openAiService({ TUCANO_OPENAI_API_KEY: KEY })?.model).toBe(DEFAULT_OPENAI_MODEL)
    expect(DEFAULT_OPENAI_MODEL).toBe('gpt-5.4-mini')
    expect(openAiService({ TUCANO_OPENAI_API_KEY: KEY, TUCANO_OPENAI_MODEL: 'gpt-5.5' })?.model).toBe('gpt-5.5')
  })

  it('sends one Responses request with store false and no tools, and reads the text of its output', async () => {
    const { transport, sent } = fake(() => json(200, completed('Hello Ana.')))
    const service = openAiService({ TUCANO_OPENAI_API_KEY: KEY }, transport)!
    expect(await service.reply(request, new AbortController().signal)).toEqual({ ok: true, text: 'Hello Ana.', cut: false })
    expect(sent).toHaveLength(1)
    expect(sent[0]!.url).toBe(OPENAI_RESPONSES_URL)
    expect(OPENAI_RESPONSES_URL).toBe('https://api.openai.com/v1/responses')
    expect(sent[0]!.headers).toEqual({ authorization: `Bearer ${KEY}`, 'content-type': 'application/json' })
    expect(sent[0]!.body).toEqual({
      model: 'gpt-5.4-mini',
      instructions: 'Be brief.',
      input: [
        { role: 'user', content: 'Ana: hello' },
        { role: 'assistant', content: 'Hi Ana' },
        { role: 'user', content: 'Ana: and now?' }
      ],
      max_output_tokens: 64,
      store: false
    })
    expect(sent[0]!.body).not.toHaveProperty('tools')
    expect(sent[0]!.body).not.toHaveProperty('previous_response_id')
  })

  it('keeps what an answer cut at the token limit said, and names why there is no answer otherwise', async () => {
    const cases: [HttpAnswer, unknown][] = [
      [json(200, { status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' }, output: [{ type: 'message', content: [{ type: 'output_text', text: 'Half an' }] }] }), { ok: true, text: 'Half an', cut: true }],
      [json(200, { status: 'incomplete', output: [] }), { ok: false, reason: 'incomplete' }],
      [json(200, { status: 'completed', output: [{ type: 'message', content: [{ type: 'refusal', refusal: 'No.' }] }] }), { ok: false, reason: 'refusal' }],
      [json(200, { status: 'completed', output: [] }), { ok: false, reason: 'empty' }],
      [json(200, { status: 'failed', error: { code: 'server_error', message: `boom ${KEY}` } }), { ok: false, reason: 'unavailable' }],
      [json(200, 'not json at all'), { ok: false, reason: 'unavailable' }],
      [json(429, { error: { message: 'slow down' } }), { ok: false, reason: 'rate-limited' }],
      [json(500, { error: { message: 'oops' } }), { ok: false, reason: 'unavailable', unbilled: true }],
      [json(401, { error: { message: `Incorrect API key provided: ${KEY}` } }), { ok: false, reason: 'rejected' }],
      [json(400, { error: { message: 'Unsupported model' } }), { ok: false, reason: 'rejected' }],
      [{ status: 200, json: async () => Promise.reject(new Error(`bad body with ${KEY}`)) }, { ok: false, reason: 'unavailable' }]
    ]
    for (const [answer, outcome] of cases) {
      const service = openAiService({ TUCANO_OPENAI_API_KEY: KEY }, fake(() => answer).transport)!
      const got = await service.reply(request, new AbortController().signal)
      expect(got).toEqual(outcome)
      expect(JSON.stringify(got)).not.toContain(KEY)
    }
  })

  it('names a network failure and an aborted call without the error’s words', async () => {
    const down = openAiService({ TUCANO_OPENAI_API_KEY: KEY }, async () => Promise.reject(new Error(`connect ECONNREFUSED with ${KEY}`)))!
    expect(await down.reply(request, new AbortController().signal)).toEqual({ ok: false, reason: 'network' })
    const slow = openAiService(
      { TUCANO_OPENAI_API_KEY: KEY },
      fake((signal) => new Promise((_, reject) => signal.addEventListener('abort', () => reject(new Error('aborted'))))).transport
    )!
    const stop = new AbortController()
    const pending = slow.reply(request, stop.signal)
    stop.abort()
    expect(await pending).toEqual({ ok: false, reason: 'timeout' })
  })
})
