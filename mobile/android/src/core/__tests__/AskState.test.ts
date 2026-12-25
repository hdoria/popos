import { describe, expect, test } from 'vitest'
import { Ask, parseJSON } from '../Models'

/** A request as Tucano 0.2.34 sends it: the approval its work stopped on, and the thread it's worked in. */
describe('AskStateTests', () => {
  test("reads the approval and the thread it's worked in, and opens there", () => {
    const ask = Ask.decode(parseJSON('{"id":"d1","from":"orion","to":"vera","conversationId":"eng","rootId":"m9","threadId":"t1","state":"open","approval":"ap1","createdAt":1}'))
    expect(ask.approval).toBe('ap1')
    expect(ask.workThread).toBe('t1')
  })

  test("an older server's request works in its own thread", () => {
    const ask = Ask.decode(parseJSON('{"id":"d1","to":"bento","conversationId":"eng","rootId":"r1","state":"done","createdAt":1}'))
    expect(ask.approval).toBeNull()
    expect(ask.workThread).toBe('r1')
  })
})
