import { expect, test } from 'vitest'
import catalog from '../../generated/ai-catalog.json'
import { AiOptions, choiceKey, modelName, sameChoice } from '../AiOptions'
import { parseJSON } from '../Models'

const options = AiOptions.decode(parseJSON(`{
  "providers": ["anthropic", "um-novo"],
  "accounts": [{"id": "c1", "name": "ChatGPT do time", "provider": "openai", "answers": "everyone", "mine": false, "state": "ready"}, {"name": "sem id"}],
  "default": {"provider": "anthropic", "model": "claude-sonnet-5-6"}
}`))

test('offers what is connected here, the subscriptions first', () => {
  const entries = options.entries(catalog, null)
  expect(entries[0]).toEqual({ key: '', value: null, name: 'Claude Sonnet 5.6', from: '', gone: false })
  expect(entries[1]).toMatchObject({ value: { provider: 'openai', model: 'gpt-6.2-sol', account: 'c1' }, name: 'GPT-6.2 Sol', from: 'ChatGPT do time' })
  // A subscription offers less than the key.
  expect(entries.filter((e) => e.value?.account === 'c1')).toHaveLength(3)
  expect(entries.filter((e) => e.value?.provider === 'anthropic' && e.from === 'Anthropic')).toHaveLength(4)
  // A provider this app doesn't know has no models to show.
  expect(entries.some((e) => e.value?.provider === 'um-novo')).toBe(false)
  expect(new Set(entries.map((e) => e.key)).size).toBe(entries.length)
})

test('keeps what the agent uses when it is no longer connected, or newer than this app', () => {
  const gone = { provider: 'openai', model: 'gpt-6-luna', account: 'saiu' }
  expect(options.entries(catalog, gone)[1]).toEqual({ key: choiceKey(gone), value: gone, name: 'GPT-6 Luna', from: 'OpenAI', gone: true })
  const newer = { provider: 'anthropic', model: 'claude-do-futuro' }
  expect(options.entries(catalog, newer)[1]).toMatchObject({ value: newer, name: 'claude-do-futuro', gone: false })
  const listed = { provider: 'anthropic', model: 'claude-opus-5-6' }
  expect(options.entries(catalog, listed).filter((e) => sameChoice(e.value, listed))).toHaveLength(1)
})

test('with nothing connected there is nothing to pick, unless the agent has a choice', () => {
  expect(new AiOptions().offers(null)).toBe(false)
  expect(new AiOptions().offers({ provider: 'openai', model: 'gpt-6-luna' })).toBe(true)
  expect(options.offers(null)).toBe(true)
})

test('the thinking asked for is what the model in use takes', () => {
  expect(options.efforts(catalog, null)).toEqual(['low', 'medium', 'high'])
  expect(options.efforts(catalog, { provider: 'moonshot', model: 'kimi-k3' })).toEqual(['low', 'high'])
  expect(options.efforts(catalog, { provider: 'openai', model: 'gpt-5.4-mini' })).toEqual([])
  expect(new AiOptions().efforts(catalog, null)).toEqual([])
})

test('an answer that can not be read offers nothing', () => {
  for (const json of ['null', '[]', '{"providers":3,"accounts":{},"default":"x"}']) expect(AiOptions.decode(parseJSON(json))).toEqual(new AiOptions())
})

test('a model is called by its name, and by its id when unknown', () => {
  expect(modelName(catalog, 'gpt-6.2-sol')).toBe('GPT-6.2 Sol')
  expect(modelName(catalog, 'pi:algum-modelo')).toBe('algum-modelo')
})
