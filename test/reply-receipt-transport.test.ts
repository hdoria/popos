import { expect, it } from 'vitest'
import { openAiService } from '../src/core/postgres/openai-responses'

const text = { type: 'message', content: [{ type: 'output_text', text: 'Answer' }] }
function ask(usage: unknown, status = 'completed') {
  const service = openAiService({ TUCANO_OPENAI_API_KEY: 'fake' }, async () => ({
    status: 200, json: async () => ({ usage, status, model: 'untrusted', output: [text] })
  }))!
  return service.reply({ instructions: 'Be brief', input: [], maxOutputTokens: 50 }, new AbortController().signal)
}

it('keeps only the reported total, including zero, on a complete, truncated or failed response', async () => {
  const usage = { total_tokens: 42, output_tokens_details: { reasoning_tokens: 7 }, extra: 'private' }
  expect(await ask(usage)).toEqual({ ok: true, text: 'Answer', cut: false, tokens: 42 })
  expect(await ask(usage, 'incomplete')).toEqual({ ok: true, text: 'Answer', cut: true, tokens: 42 })
  expect(await ask({ total_tokens: 0 }, 'failed')).toEqual({ ok: false, reason: 'unavailable', tokens: 0 })
})

it('leaves unknown totals absent without inferring, rounding, coercing or overflowing PostgreSQL integers', async () => {
  const totals = [-1, 0.9, 2 ** 31, NaN, Infinity, '42', false, null, [42], { count: 42 }]
  for (const usage of [undefined, null, { input_tokens: 3, output_tokens: 5 }, ...totals.map(total_tokens => ({ total_tokens }))]) {
    expect(await ask(usage)).toEqual({ ok: true, text: 'Answer', cut: false })
  }
  expect(await ask({ total_tokens: 2 ** 31 - 1 })).toHaveProperty('tokens', 2 ** 31 - 1)
})
