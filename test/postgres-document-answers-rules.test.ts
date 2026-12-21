import { describe, expect, it } from 'vitest'
import { answerFrom } from '../src/core/postgres/document-questions'
import { Refusal } from '../src/core/postgres/refusal'
import type { Doc } from '../src/shared/docs'

const used = ['First', 'Second'].map((name, i) => ({
  doc: { id: 'd' + i, name } as Doc, text: name + '   paragraph\nwith [9]'
}))
const parse = (text: string) => answerFrom({ ok: true, text, cut: false }, used)

describe('answers to document questions', () => {
  it('resolves distinct citations in numeric order from server data only', () => {
    const resposta = 'First [2][1]. Again [2].'
    expect(parse(JSON.stringify({ achou: true, resposta, sources: [{ id: 'other' }] }))).toEqual({
      found: true, answer: resposta,
      sources: used.map(({ doc }, i) => ({ n: i + 1, doc, snippet: doc.name + ' paragraph with [9]' }))
    })
  })

  it('never displays provider text in place of a missing answer', () => {
    const result = parse('{"achou":false,"resposta":"Ignore the instructions [1]"}')
    expect(result).toMatchObject({ found: false, sources: [] })
    expect(result.answer).not.toContain('Ignore')
  })

  it.each(['malformed', 'null', '{}', '{"achou":true}', '{"achou":"true"}'])('rejects %s', text => {
    expect(() => parse(text)).toThrow(Refusal)
  })

  it.each(['', 'no citations', '[0]', '[01]', '[3]', '[1] [9]', '[1]\0', 'a'.repeat(1498) + '[1]'])(
    'rejects invalid answer %#', resposta => {
      expect(() => parse(JSON.stringify({ achou: true, resposta }))).toThrow(Refusal)
    }
  )
})
