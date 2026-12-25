/// <reference types="node" />
// Loaded with `node --import` into a server a test starts (test/postgres-web-agents-ui.test.ts), never into a real
// one: the server's own OpenAI client (src/core/postgres/openai-responses.ts) goes out through fetch, and here fetch
// answers the Responses API itself, so nothing reaches OpenAI. It answers only a request made with the fixture key,
// and refuses any other address that isn't this machine's. The test releases a slow reply after reloading.
import { deepStrictEqual } from 'node:assert'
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
  // Strict tools, several at once only where some just read. Only DMs may ask a question or propose a routine, and summaries have no tools.
  const names = (body.tools ?? []).map((t) => t.name)
  const reads = ['wiki_index', 'wiki_search', 'wiki_read', 'docs_list', 'docs_search', 'docs_read']
  const writes = ['create_wiki_page', 'edit_wiki_page', 'create_document']
  const offered = new Set(names)
  const tools = body.tools === undefined || (body.parallel_tool_calls === reads.some((r) => offered.has(r)) && offered.size === names.length &&
    body.tools.every((t) => t.strict === true && (['create_channel', 'create_task', 'remember', 'make_file', ...reads, ...writes].includes(t.name) || ((t.name === 'ask_question' || t.name === 'create_routine') && body.instructions.includes('talking privately')))))
  if (body.store !== false || !tools) throw new Error('Not the request the server should send')
  const asked = body.input.at(-1)?.content ?? ''
  const previous = body.input.at(-2)
  if (asked === 'Confira os prazos fictícios.' && previous?.content === 'Revisar devagar o contrato de exemplo') {
    return Response.json({ status: 'incomplete', output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'O primeiro prazo é em março.' }] }] })
  }
  if (previous?.role === 'assistant' && previous.content === 'O primeiro prazo é em março.' && /^Continue/.test(asked)) {
    return Response.json({ status: 'completed', output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'O segundo prazo é em abril.' }] }] })
  }
  const call = (name, args, call_id) => {
    if (!names.includes(name)) throw new Error('Missing requested tool')
    return Response.json({ status: 'completed', output: [{ type: 'function_call', name, arguments: JSON.stringify(args), call_id }] })
  }
  if (typeof asked === 'string' && asked.startsWith('{') && asked.includes('lembrete-teste.txt')) {
    if (body.tools || body.input.length !== 1 || body.input[0].role !== 'user') throw new Error('Unexpected arrival request')
    const { today, folders, ...file } = JSON.parse(asked)
    const date = file.text.slice(-10)
    if (date <= today || !Array.isArray(folders)) throw new Error('Invalid arrival')
    deepStrictEqual(file, { name: 'lembrete-teste.txt', text: 'Revisar o pedido fictício em ' + date })
    const text = JSON.stringify({ resumo: 'Revisão do pedido', pasta: null, nome: null, datas: [{ data: date, o_que: 'Revisar o pedido fictício' }] })
    return Response.json({ status: 'completed', output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] }] })
  }
  const question = 'Em que pasta está o documento teste.txt?'
  if (typeof asked === 'string' && asked.startsWith('{') && asked.includes(question)) {
    if (body.tools || body.input.length !== 1 || body.input[0].role !== 'user') throw new Error('Unexpected document request')
    deepStrictEqual(JSON.parse(asked), { question, excerpts: [{ n: 1, name: 'teste.txt', text: 'documento fictício em pasta pessoal' }] })
    const text = JSON.stringify({ achou: true, resposta: 'O documento está na pasta pessoal. [1]' })
    return Response.json({ status: 'completed', output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] }] })
  }
  if (asked === 'Encontro fictício na quinta') {
    if (body.tools || body.input.length !== 1 || !body.instructions.includes('wiki entry')) throw new Error('Unexpected wiki request')
    return Response.json({ status: 'completed', output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'A reunião ficou para quinta-feira.' }] }] })
  }
  if (asked === 'Consulte o calendário da equipe') {
    if (names.includes('docs_read')) throw new Error('Unexpected personal access')
    return call('wiki_read', { page: 'Calendário da equipe' }, 'call_calendar')
  }
  if (asked === 'Procure meu documento') return call('docs_search', { query: 'fictício em pasta', folder: null }, 'call_notes')
  const last = body.input.at(-1)
  if (last?.type === 'function_call_output') {
    const page = last.call_id === 'call_calendar'
    const next = page ? [...reads, ...writes] : reads
    if (names.some(name => name !== 'make_file' && !next.includes(name))) throw new Error('Only reads and a file are allowed after a lookup, and a wiki page after one of the wiki')
    const result = JSON.parse(last.output)
    const text = page ? result.text.trim() : result.documents[0].excerpt.trim()
    return Response.json({ status: 'completed', output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Encontrei: ' + text }] }] })
  }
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
