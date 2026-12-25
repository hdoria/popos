import { expect, test } from 'vitest'
import { type DecodableLike, Message, Run, Snapshot, decodeWith, parseJSON } from '../Models'
import { Incoming } from '../Wire'

const decode = <T,>(json: string, type: DecodableLike<T>): T => decodeWith(parseJSON(json), type)

test('reads the work one agent handed another, as the server sends it (AsksTests.swift)', () => {
  const m = decode('{"id":"m","conversationId":"dm","author":{"kind":"agent","id":"lia"},"text":"Pedi.","at":1,"run":{"status":"done","steps":[],"delegations":[{"id":"d1","to":"theo","conversationId":"dados","rootId":"r1"}]}}', Message)
  expect(m.run?.asks[0]?.rootId).toBe('r1')
  expect(m.run?.ask).toBeNull()
  const back = decode('{"id":"m2","conversationId":"dm","author":{"kind":"agent","id":"theo"},"text":"Sobre o pedido em #dados:\\n\\nFeito.","at":2,"run":{"status":"done","steps":[],"delegation":{"id":"d1","to":"theo","conversationId":"dados","rootId":"r1","back":"result"}}}', Message)
  expect(back.run?.ask?.back).toBe('result')
  const event = '{"event":{"type":"delegations","delegations":[{"id":"d1","from":"lia","to":"theo","conversationId":"dados","rootId":"r1","text":"veja a conversão","state":"open","createdAt":5,"asking":"m9"}]}}'
  const parsed = Incoming.parse('message', event)
  const list = parsed?.kind === 'event' && parsed.event.kind === 'asks' ? parsed.event.asks : null
  if (list === null) throw new Error('asks')
  expect(list.length).toBe(1)
  expect(list[0].isOpen).toBe(true)
  expect(list[0].asking).toBe('m9')
  expect(list[0].from).toBe('lia')
  const old = decode('{}', Snapshot)
  expect(old.asks.length).toBe(0)
  // A reply that handed nothing.
  const r = decode('{"status":"done","steps":[]}', Run)
  expect(r.ask === null && r.asks.length === 0).toBe(true)
})
