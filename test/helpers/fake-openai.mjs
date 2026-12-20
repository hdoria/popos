// Loaded with `node --import` into a server a test starts (test/postgres-web-agents-ui.test.ts), never into a real
// one: the server's own OpenAI client (src/core/postgres/openai-responses.ts) goes out through fetch, and here fetch
// answers the Responses API itself, so nothing reaches OpenAI. It answers only a request made with the fixture key,
// and refuses any other address that isn't this machine's. The test releases a slow reply after reloading.
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as pause } from 'node:timers/promises'

const KEY = 'fixture-only-not-a-key'
const URL_ = 'https://api.openai.com/v1/responses'
const local = /^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?\//
const original = globalThis.fetch

globalThis.fetch = async (input, init = {}) => {
  const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
  if (local.test(url)) return original(input, init)
  if (url !== URL_ || init.method !== 'POST' || process.env.TUCANO_OPENAI_API_KEY !== KEY || init.headers?.authorization !== `Bearer ${KEY}`) {
    throw new Error('This test server reaches no one outside this machine')
  }
  const body = JSON.parse(init.body)
  // The one tool the server may offer (src/shared/tool-approvals.ts): create_channel, strict, at most one call.
  const tools = body.tools === undefined || (body.parallel_tool_calls === false && body.tools.length === 1 && body.tools[0].name === 'create_channel' && body.tools[0].strict === true)
  if (body.store !== false || !tools) throw new Error('Not the request the server should send')
  const asked = body.input.at(-1)?.content ?? ''
  if (/devagar/i.test(asked)) {
    while (!existsSync(join(process.env.TUCANO_DATA, 'allow-reply'))) await pause(50, undefined, { signal: init.signal })
  }
  const text = `Resposta simulada para: ${asked.slice(0, 60)}`
  return Response.json({ status: 'completed', output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] }] })
}
process.stdout.write('[test] simulated AI service: nothing leaves this machine\n')
