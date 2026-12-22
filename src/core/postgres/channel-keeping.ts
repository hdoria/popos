// Who may leave a closed channel, hand it to someone else in it or bring it back once set aside, as the SQLite core
// decides it (leaveChannel, passChannel and restoreChannel in src/core/index.ts). Only the decision: PostgresChannels
// (channels.ts) reads the channel and the people in its transaction, asks here, then writes what was decided.
//
// A channel the caller doesn't read gets the same answer as one that isn't there, so none of these tells anyone
// that a closed channel exists. A conversation between two people is never left, passed or set aside: the one who
// stays still reads it.
import { L } from '../../shared/lang'
import { inChannel, type Conversation, type Person } from '../../shared/types'
import { channelEditError, mayEditChannel } from '../people-rules'
import { Refusal } from './refusal'

type Channel = Pick<Conversation, 'id' | 'kind' | 'pair' | 'people' | 'createdBy' | 'archived'>

// What leaving does: nothing, when its last person already set it aside; set it aside, when the caller is its only
// person; otherwise take the caller out, and when they looked after it, `keeper` looks after it from now on.
export type Leaving = { kind: 'nothing' } | { kind: 'set-aside' } | { kind: 'leave'; stay: string[]; keeper?: string }

// Whoever looks after a closed channel: its maker, or the owner for one with no maker recorded.
export const keeperOf = (conv: Pick<Conversation, 'createdBy'>, ownerId: string): string => conv.createdBy ?? ownerId

// The caller out of a closed channel they are in. Whoever looks after it names who does next (`to`, one of the
// others); someone else just leaves. Its only person sets it aside instead, and keeps reading it. `waited`: suspended
// people are in it too. The channel is theirs as well, so the last one with access leaves it for them, unless it is the
// keeper, who has no one to hand it to.
export function leaving(conv: Channel | undefined, personId: string, to: string | undefined, ownerId: string, waited = false): Leaving {
  if (conv?.kind !== 'channel' || conv.pair || !conv.people || !inChannel(conv, personId)) throw new Refusal(L('core.index.youCanOnlyLeaveAClosedGroup'))
  const stay = conv.people.map((p) => p.id).filter((id) => id !== personId)
  const keeps = keeperOf(conv, ownerId) === personId
  if (!stay.length && (keeps || !waited)) return conv.archived ? { kind: 'nothing' } : { kind: 'set-aside' }
  if (!keeps) return { kind: 'leave', stay }
  if (!to || !stay.includes(to)) throw new Refusal(L('core.index.beforeLeavingPickWhoLooks'))
  return { kind: 'leave', stay, keeper: to }
}

// Who looks after a closed channel from now on, handed over by whoever does now: someone else in it. `visible`:
// whether the caller reads the channel now. A channel the caller doesn't read: refused as one that isn't there.
// One they read that isn't a closed channel (an open one, a pair, their DM): nothing, as on SQLite.
export function passing(person: Person, conv: Channel | undefined, to: string, ownerId: string, visible: boolean): string | undefined {
  if (!conv || !visible) throw new Refusal(L('core.accessPolicy.thatChannelIsntAvailable'))
  if (conv.kind !== 'channel' || conv.pair || !conv.people) return undefined
  if (!mayEditChannel(person, conv, ownerId)) throw new Refusal(channelEditError())
  if (to === person.id || !inChannel(conv, to)) throw new Refusal(L('core.index.pickSomeoneWhosInTheGroup'))
  return to
}

// Whether the caller brings this channel back: one set aside, that they are in. Anything else changes nothing and
// says nothing, as on SQLite, so it tells no one whether a channel is there.
export const restoring = (conv: Channel | undefined, personId: string): boolean => !!conv?.archived && inChannel(conv, personId)

// A message refused in a channel set aside, until one of its people brings it back.
export const setAsideError = (): string => L('core.index.thisGroupIsSetAsideBring')
