import { expect, it } from 'vitest'
import { openAiService, type ReplyRequest } from '../src/core/postgres/openai-responses'
import { READ_TOOLS } from '../src/shared/agent-knowledge-tools'

const ask: ReplyRequest = {
  instructions: 'Read only what was asked for.',
  input: [{ role: 'user', text: 'What is on the team page?' }],
  tools: [READ_TOOLS.wiki_read],
  maxOutputTokens: 100
}
const item = { type: 'function_call', name: 'wiki_read', arguments: '{"page":"Team"}', call_id: 'call_12' }
const opaque = { type: 'reasoning', id: 'rs_abc', encrypted_content: 'opaque-fixture', summary: [] }
function fake(output: unknown[]) {
  const sent: Record<string, unknown>[] = []
  const service = openAiService({ TUCANO_OPENAI_API_KEY: 'fake' }, async (_, request) => {
    sent.push(JSON.parse(request.body))
    return { status: 200, json: async () => ({ status: 'completed', output }) }
  })!
  return { service, sent }
}

it('continues a stateless read with its own call id and prior output, only within this reply', async () => {
  const { service, sent } = fake([opaque, item])
  const signal = new AbortController().signal
  const result = await service.reply(ask, signal)
  if (!result.ok || !result.continuation) throw new Error('missing continuation')
  await service.reply({ ...ask, reads: [{ items: result.continuation.items, results: [{ callId: 'call_12', output: 'approved source' }] }] }, signal)
  await service.reply(ask, signal)
  expect(sent[1]!.input).toEqual([
    { role: 'user', content: ask.input[0]!.text }, opaque, item,
    { type: 'function_call_output', call_id: 'call_12', output: 'approved source' }
  ])
  expect(sent[2]).toEqual(sent[0])
  for (const body of sent) {
    expect(body.store).toBe(false)
    expect(body).not.toHaveProperty('previous_response_id')
  }
})

it('cannot continue a malformed or unsolicited read, or calls it cannot tell apart', async () => {
  for (const output of [[item, item], [item, { ...item, call_id: '' }], [item, { ...item, call_id: undefined }], [item, { ...item, call_id: 'call 7' }], [{ ...item, call_id: null }], [{ ...item, call_id: '' }], [{ ...item, name: 'docs_read' }], [{ type: 'unrecognized' }, item]]) {
    const { service } = fake(output)
    expect(await service.reply(ask, new AbortController().signal)).not.toHaveProperty('continuation')
  }
})
