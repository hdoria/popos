// Chat rules shared by the reference Runner and the server. Callers supply the conversation,
// visible history and current participants, and write the result in their own transaction.
import type { Conversation, Message, Person } from '../shared/types'

// A message written in a conversation: a person's or an agent's.
export type NewMessage = Message & { author: { kind: 'person' | 'agent' | 'routine'; id: string } }

// A message as the database holds it, for finding the thread a reply goes in.
export interface StoredMessage {
  conversationId: string
  threadId?: string | null
  at: number
}

// Whether a person may see a message written `at` in a conversation, as People.visibleAt decides it: before the
// history limit, a channel's messages are the owner's.
export function visibleAt(person: Pick<Person, 'role'>, conv: Pick<Conversation, 'kind'>, at: number, limit: number): boolean {
  return person.role === 'owner' || !limit || at >= limit || conv.kind !== 'channel'
}

// The thread a reply to `root` goes in, whoever writes it: the thread `root` is in, or the one it starts. None when
// `root` is not a message of this conversation.
export function threadIn(conv: Pick<Conversation, 'id'>, rootId: string, root: StoredMessage | undefined): string | undefined {
  return root?.conversationId === conv.id ? (root.threadId ?? rootId) : undefined
}

// A person's: none either when they may not see `root`.
export function threadOf(person: Pick<Person, 'role'>, conv: Conversation, rootId: string, root: StoredMessage | undefined, limit: number): string | undefined {
  return root && visibleAt(person, conv, root.at, limit) ? threadIn(conv, rootId, root) : undefined
}

// A reply stays in its thread. A team channel opens one for each new call, except when
// answering a question already asked in the channel. A private pair never starts one.
// Count the installation's active people, even when only one of them reads this channel.
export function replyThread(conv: Pick<Conversation, 'kind' | 'pair' | 'threads'>, message: Pick<Message, 'id' | 'threadId'>, team: boolean, answeringQuestion = false): string | undefined {
  if (message.threadId) return message.threadId
  if (conv.pair) return undefined
  return conv.threads || (conv.kind === 'channel' && team && !answeringQuestion) ? message.id : undefined
}

// Who a new message reaches, among those who read its conversation now: whoever may see a message of its moment.
// It is shown to all of them, and is news (unread) to all of them but whoever wrote it and whoever has the
// conversation open on a page. One who may not see it hears nothing of it, so no count goes up for a message they
// can't open.
export interface Addressees {
  shown: Person[]
  unread: string[]
}

export function addressees(message: NewMessage, conv: Conversation, readers: Person[], viewing: (personId: string) => boolean, limit: number): Addressees {
  const writer = message.author.kind === 'person' ? message.author.id : undefined
  const shown = readers.filter((q) => visibleAt(q, conv, message.at, limit))
  return { shown, unread: shown.filter((q) => q.id !== writer && !viewing(q.id)).map((q) => q.id) }
}
