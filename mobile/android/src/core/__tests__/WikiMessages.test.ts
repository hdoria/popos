import { expect, test } from 'vitest'
import { Conversation, type JSON, Message } from '../Models'
import { wikiTakes } from '../WikiMessages'

const takes = (conversation: Record<string, JSON> = {}, message: Record<string, JSON> = {}): boolean =>
  wikiTakes(
    Message.decode({ id: 'm', conversationId: 'c', author: { kind: 'person', id: 'me' }, text: 'We open at nine', at: 1, ...message }),
    Conversation.decode({ id: 'c', kind: 'channel', name: 'team', members: [], ...conversation }),
  )

test('takes what a person or an agent said in an open channel', () => {
  expect([takes(), takes({}, { author: { kind: 'agent', id: 'a' } })]).toEqual([true, true])
})

test('takes nothing from a direct conversation, a closed channel, one of two people or one put away', () => {
  expect([takes({ kind: 'dm', name: 'a' }), takes({ people: [{ id: 'me', since: 1 }] }), takes({ pair: true }), takes({ archived: true })]).toEqual([false, false, false, false])
  expect(wikiTakes(Message.decode({ id: 'm', conversationId: 'c', author: { kind: 'person', id: 'me' }, text: 'x', at: 1 }), null)).toBe(false)
})

test('takes no failed answer, line of the app, routine or message without words', () => {
  expect([
    takes({}, { author: { kind: 'agent', id: 'a' }, failed: true }), takes({}, { author: { kind: 'system' } }), takes({}, { author: { kind: 'routine', id: 'r' } }), takes({}, { text: ' \n' }),
  ]).toEqual([false, false, false, false])
})
