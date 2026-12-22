// Who may leave a closed channel, hand it on or bring it back once set aside on PostgreSQL (src/core/postgres/
// channel-keeping.ts): the SQLite core's rules (leaveChannel, passChannel and restoreChannel in src/core/index.ts),
// decided without a database. The people and channels are made up.
import { beforeAll, describe, expect, it } from 'vitest'
import { leaving, passing, restoring, setAsideError } from '../src/core/postgres/channel-keeping'
import { setLang } from '../src/shared/lang'
import type { Conversation, Person } from '../src/shared/types'

const OWNER = 'person-owner'
const ana: Person = { id: 'person-ana', name: 'Ana Ficticia', role: 'member', about: '' }
const bia: Person = { id: 'person-bia', name: 'Bia Ficticia', role: 'admin', about: '' }
const caio: Person = { id: 'person-caio', name: 'Caio Ficticio', role: 'member', about: '' }

const closed = (people: string[], extra: Partial<Conversation> = {}): Conversation => ({
  id: 'conversation-board',
  kind: 'channel',
  name: 'board',
  members: [],
  createdBy: ana.id,
  people: people.map((id) => ({ id, since: 0 })),
  createdAt: 0,
  ...extra
})

const why = (f: () => unknown): string => {
  try {
    f()
  } catch (error) {
    return (error as Error).message
  }
  return 'ok'
}

const ONLY_CLOSED = "You can only leave a closed group you're in."
const PICK_KEEPER = 'Before leaving, pick who looks after the group.'
const PICK_SOMEONE = "Pick someone who's in the group."
const NOT_AVAILABLE = "That channel isn't available to you."

beforeAll(() => setLang('en'))

describe('leaving a closed channel', () => {
  it('takes out someone who does not look after it, whatever they name', () => {
    expect(leaving(closed([ana.id, bia.id, caio.id]), bia.id, undefined, OWNER)).toEqual({ kind: 'leave', stay: [ana.id, caio.id] })
    expect(leaving(closed([ana.id, bia.id]), bia.id, ana.id, OWNER)).toEqual({ kind: 'leave', stay: [ana.id] })
  })

  it('asks its keeper who looks after it next, one of the others', () => {
    const conv = closed([ana.id, bia.id, caio.id])
    expect(why(() => leaving(conv, ana.id, undefined, OWNER))).toBe(PICK_KEEPER)
    expect(why(() => leaving(conv, ana.id, ana.id, OWNER))).toBe(PICK_KEEPER)
    expect(why(() => leaving(conv, ana.id, 'person-outside', OWNER))).toBe(PICK_KEEPER)
    expect(leaving(conv, ana.id, caio.id, OWNER)).toEqual({ kind: 'leave', stay: [bia.id, caio.id], keeper: caio.id })
  })

  it("reads a channel with no maker recorded as the owner's", () => {
    const conv = closed([OWNER, bia.id], { createdBy: undefined })
    expect(why(() => leaving(conv, OWNER, undefined, OWNER))).toBe(PICK_KEEPER)
    expect(leaving(conv, bia.id, undefined, OWNER)).toEqual({ kind: 'leave', stay: [OWNER] })
  })

  it('sets it aside when its only person leaves, once', () => {
    expect(leaving(closed([ana.id]), ana.id, undefined, OWNER)).toEqual({ kind: 'set-aside' })
    expect(leaving(closed([ana.id], { archived: true }), ana.id, undefined, OWNER)).toEqual({ kind: 'nothing' })
  })

  it('waits for whoever is suspended: the last one here leaves it, unless they look after it', () => {
    expect(leaving(closed([bia.id]), bia.id, undefined, OWNER, true)).toEqual({ kind: 'leave', stay: [] })
    expect(leaving(closed([ana.id]), ana.id, undefined, OWNER, true)).toEqual({ kind: 'set-aside' })
    // Alone for good, whoever they are: as before.
    expect(leaving(closed([bia.id]), bia.id, undefined, OWNER)).toEqual({ kind: 'set-aside' })
  })

  it("refuses alike an open channel, a pair, a DM, one they aren't in and one that isn't there", () => {
    const refused = [
      closed([ana.id, bia.id], { people: undefined }),
      closed([ana.id, bia.id], { pair: true }),
      { ...closed([]), kind: 'dm' as const, people: undefined, owner: ana.id },
      closed([bia.id, caio.id]),
      undefined
    ]
    for (const conv of refused) expect(why(() => leaving(conv, ana.id, bia.id, OWNER))).toBe(ONLY_CLOSED)
  })
})

describe('passing a closed channel on', () => {
  const conv = closed([ana.id, bia.id, caio.id])

  it('lets whoever looks after it hand it to someone else in it', () => {
    expect(passing(ana, conv, caio.id, OWNER, true)).toBe(caio.id)
    expect(why(() => passing(ana, conv, ana.id, OWNER, true))).toBe(PICK_SOMEONE)
    expect(why(() => passing(ana, conv, 'person-outside', OWNER, true))).toBe(PICK_SOMEONE)
  })

  it('refuses anyone else in it, admins too', () => {
    expect(why(() => passing(bia, conv, caio.id, OWNER, true))).toMatch(/^Only whoever created the channel/)
    expect(why(() => passing(caio, conv, bia.id, OWNER, true))).toMatch(/^Only whoever created the channel/)
  })

  it("answers one the caller doesn't read as one that isn't there", () => {
    expect(why(() => passing(bia, closed([ana.id, caio.id]), caio.id, OWNER, false))).toBe(NOT_AVAILABLE)
    expect(why(() => passing(bia, undefined, caio.id, OWNER, false))).toBe(NOT_AVAILABLE)
  })

  it('changes nothing in an open channel or a pair the caller reads', () => {
    expect(passing(ana, closed([], { people: undefined }), bia.id, OWNER, true)).toBeUndefined()
    expect(passing(ana, closed([ana.id, bia.id], { pair: true }), bia.id, OWNER, true)).toBeUndefined()
  })
})

describe('bringing a channel back', () => {
  it('is for its people, and only when it was set aside', () => {
    expect(restoring(closed([ana.id], { archived: true }), ana.id)).toBe(true)
    expect(restoring(closed([ana.id], { archived: true }), bia.id)).toBe(false)
    expect(restoring(closed([ana.id]), ana.id)).toBe(false)
    expect(restoring(undefined, ana.id)).toBe(false)
  })

  it('says why nothing is written while it is set aside', () => {
    expect(setAsideError()).toBe('This group is set aside. Bring it back to write here.')
  })
})
