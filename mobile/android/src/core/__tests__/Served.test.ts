import { describe, expect, it } from 'vitest'
import { Snapshot, parseJSON } from '../Models'
import { Served } from '../Served'

const served = (json: string): Served => Snapshot.decode(parseJSON(json)).served

describe('Served', () => {
  it('answers everything when the server sends no list', () => {
    expect(served('{}').all('saveAgent')).toBe(true)
    expect(new Served().all('saveAgent', 'addConnector')).toBe(true)
  })

  it('answers what the list has', () => {
    const some = served('{"postgres":{"methods":["send","saveRoutine"]}}')
    expect(some.all('send')).toBe(true)
    expect(some.all('send', 'saveRoutine')).toBe(true)
    expect(some.all('saveAgent')).toBe(false)
    expect(some.all('send', 'saveAgent')).toBe(false)
  })

  // It says that it has a list, and the list can't be read: nothing is offered on a guess.
  it.each(['{"postgres":{}}', '{"postgres":{"methods":[]}}', '{"postgres":{"methods":"send"}}', '{"postgres":true}'])(
    'answers nothing with an unreadable list: %s',
    (json) => {
      expect(served(json).all('send')).toBe(false)
    },
  )

  it('takes a null list as no list', () => {
    expect(served('{"postgres":null}').all('send')).toBe(true)
  })
})
