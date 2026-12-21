// A question an agent asks in its DM on PostgreSQL, without a database (src/shared/agent-questions.ts): the tool as the
// Responses API takes it, what a structured call asks and what asks nothing, the message that asks it, how a question
// reads past its time, and the card's stable send id.
import { describe, expect, it } from 'vitest'
import { isClientId } from '../src/core/postgres/message-receipts'
import { QUESTION_LIMITS, QUESTION_SPEC, questionClientId, questionIntent, questionMessage, questionOf, questionView } from '../src/shared/agent-questions'

const call = (args: unknown, name = 'ask_question') => ({ name, arguments: typeof args === 'string' ? args : JSON.stringify(args) })

describe('an agent question', () => {
  it('is offered as a strict function tool with every property required', () => {
    expect(QUESTION_SPEC).toMatchObject({ type: 'function', name: 'ask_question', strict: true, parameters: { required: ['questions'], additionalProperties: false } })
    expect(Object.keys((QUESTION_SPEC.parameters as { properties: object }).properties).sort()).toEqual(['questions'])
  })

  it('keeps a batch together, rejects invalid decisions and still reads the first card format', () => {
    const options = ['Web', 'Mobile'].map(label => ({ label, description: '', recommended: false }))
    const first = { question: 'Language?', kind: 'text', options: [] }
    const second = { question: 'Platforms?', kind: 'multiple', options }
    const read = (questions: unknown[]) => questionOf([call({ questions })])
    const q = read([first, second])
    expect(q?.decisions).toEqual([{ question: first.question, kind: 'text' }, { ...second, options: [{ label: 'Web' }, { label: 'Mobile' }] }])
    expect(questionMessage(q!, 'a'.repeat(500), 90)).toContain('2. Platforms? (Web | Mobile)')
    for (const bad of [[], [null], [first, first, first, first, first], [{ ...first, options }], [{ ...second, options: [options[0], options[0]] }], [{ ...second, extra: 1 }], [{ ...second, options: [false] }]]) {
      expect(read(bad)).toBeUndefined()
    }
  })

  it('reads one call with a question and up to four distinct choices, on one line each', () => {
    expect(questionOf([call({ question: ' Which   report? ', choices: ['Sales', ' Costs\n'] })])).toEqual({ question: 'Which report?', choices: ['Sales', 'Costs'] })
    expect(questionOf([call({ question: 'What should I call it?', choices: [] })])).toEqual({ question: 'What should I call it?', choices: [] })
  })

  it('asks nothing from anything else', () => {
    const ok = { question: 'Go on?', choices: ['Yes'] }
    for (const calls of [
      [],
      [call(ok), call(ok)],
      [call(ok, 'create_channel')],
      [call('{not json')],
      [call([ok])],
      [call({ question: 'Go on?' })],
      [call({ ...ok, extra: true })],
      [call({ question: '   ', choices: [] })],
      [call({ question: 'x'.repeat(QUESTION_LIMITS.question + 1), choices: [] })],
      [call({ question: 'Go on?', choices: ['a', 'b', 'c', 'd', 'e'] })],
      [call({ question: 'Go on?', choices: ['Yes', 'yes'] })],
      [call({ question: 'Go on?', choices: [''] })],
      [call({ question: 'Go on?', choices: [1] })],
      [call({ question: 'Go on?', choices: ['y'.repeat(QUESTION_LIMITS.choice + 1)] })],
      [call({ question: 1, choices: [] })]
    ])
      expect(questionOf(calls)).toBeUndefined()
  })

  it('is written as the question and its choices, after what the answer said', () => {
    const q = { question: 'Which report?', choices: ['Sales', 'Costs'] }
    expect(questionMessage(q, '', 8000)).toBe('Which report?\n- Sales\n- Costs')
    expect(questionMessage(q, 'I can do both.', 8000)).toBe('I can do both.\n\nWhich report?\n- Sales\n- Costs')
    // Said already: not twice.
    expect(questionMessage(q, 'Which report?', 8000)).toBe('Which report?\n- Sales\n- Costs')
    expect(questionMessage(q, 'x'.repeat(100), 20)).toHaveLength(20)
  })

  it('reads as expired once past its time, whatever the row says', () => {
    const row = { id: 'q1', question: 'Go on?', choices: [], status: 'open' as const, messageId: 'm1', answerId: null, createdAt: 1, expiresAt: 10, closedAt: null }
    expect(questionView(row, 9)).toMatchObject({ status: 'open' })
    expect(questionView(row, 9)).not.toHaveProperty('answerId')
    expect(questionView(row, 10)).toMatchObject({ status: 'expired' })
    expect(questionView({ ...row, status: 'answered', answerId: 'm2', closedAt: 5 }, 10)).toMatchObject({ status: 'answered', answerId: 'm2', closedAt: 5 })
  })

  it('has a stable send id per question and intent, that the chat takes and that reads back', () => {
    const id = '0f8fad5b-d9cb-469f-a165-70867728950e'
    const answer = questionClientId(id, 'answer')
    expect(answer).toBe(questionClientId(id, 'answer'))
    expect(answer).not.toBe(questionClientId(id, 'decline'))
    expect(isClientId(answer) && isClientId(questionClientId(id, 'decline'))).toBe(true)
    expect(questionIntent(answer)).toEqual({ questionId: id, intent: 'answer' })
    expect(questionIntent(questionClientId(id, 'decline'))).toEqual({ questionId: id, intent: 'decline' })
    for (const other of [undefined, null, '', 'b5c0a4e2-page-own-id', 'agent-question:', 'agent-question::answer', `agent-question:${id}:approve`, `agent-question:${id}`]) expect(questionIntent(other)).toBeUndefined()
  })
})
