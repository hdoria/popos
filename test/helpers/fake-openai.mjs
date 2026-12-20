// Loaded with `node --import` into a server a test starts (test/postgres-web-agents-ui.test.ts), never into a real
// one: the server's own OpenAI client (src/core/postgres/openai-responses.ts) goes out through fetch, and here fetch
// answers the Responses API itself, so nothing reaches OpenAI. It answers only a request made with the fixture key,
// and refuses any other address that isn't this machine's. A message with "devagar" (slowly) is answered after a
// moment, so the page can show the reply being written.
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
  if (body.store !== false || 'tools' in body) throw new Error('Not the request the server should send')
  const asked = body.input.at(-1)?.content ?? ''
  if (/devagar/i.test(asked)) {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(resolve, 2500)
      init.signal?.addEventListener('abort', () => (clearTimeout(timer), reject(new Error('aborted'))), { once: true })
    })
  }
  const text = `Resposta simulada para: ${asked.slice(0, 60)}`
  return Response.json({ status: 'completed', output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] }] })
}
process.stdout.write('[test] simulated AI service: nothing leaves this machine\n')
