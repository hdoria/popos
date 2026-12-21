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
  // Strict tools. Only DMs may ask a question and summaries have no tools.
  const names = (body.tools ?? []).map((t) => t.name)
  const tools = body.tools === undefined || (body.parallel_tool_calls === false && new Set(names).size === names.length &&
    body.tools.every((t) => t.strict === true && (t.name === 'create_channel' || (t.name === 'ask_question' && body.instructions.includes('talking privately')))))
  if (body.store !== false || !tools) throw new Error('Not the request the server should send')
  const asked = body.input.at(-1)?.content ?? ''
  if (asked === 'Pergunte sobre o projeto') {
    const questions = [
      { question: 'Qual linguagem?', kind: 'text', options: [] },
      { question: 'Qual plataforma?', kind: 'single', options: ['Web', 'Desktop'].map(label => ({ label, description: '', recommended: false })) }
    ]
    return Response.json({ status: 'completed', output: [{ type: 'function_call', name: 'ask_question', arguments: JSON.stringify({ questions }) }] })
  }
  if (asked === 'Pergunte o mês') {
    if (!names.includes('ask_question') || !body.input[0].content.includes('nota pessoal fictícia') || !body.input[0].content.includes('resumo de exemplo')) throw new Error('Missing question or background')
    return Response.json({ status: 'completed', output: [{ type: 'function_call', name: 'ask_question',
      arguments: JSON.stringify({ question: 'Qual mês?', choices: ['Março', 'Abril'] }) }] })
  }
  if (body.instructions.startsWith('Summarize the recent exchange')) {
    if (body.tools || JSON.stringify(body.input).includes('nota pessoal fictícia')) throw new Error('A summary has no tools or notes')
    return Response.json({ status: 'completed', output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Resumo gerado localmente' }] }] })
  }
  if (/devagar/i.test(asked)) {
    while (!existsSync(join(process.env.TUCANO_DATA, 'allow-reply'))) await pause(50, undefined, { signal: init.signal })
  }
  const text = `Resposta simulada para: ${asked.slice(0, 60)}`
  return Response.json({ status: 'completed', output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] }] })
}
process.stdout.write('[test] simulated AI service: nothing leaves this machine\n')
