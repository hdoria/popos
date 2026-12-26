// The web server's questions about people (src/server/index.ts), answered from PostgreSQL with the replies
// the server already reads from the SQLite core (src/core/index.ts): the person a key opens, what an
// invite's page shows, a join, and a key for a device a pairing code signs in. The requests and replies are
// the server's as they are: on PostgreSQL the server asks here instead of the core. A question this module
// doesn't answer gets no reply. A failure of the database rejects: a server hearing nothing says so on the page.
//
// answerRpc answers a page's calls (src/shared/rpc.ts) about talking in a conversation the same way, with the
// same params, checks at the door and replies. It answers only the methods PostgreSQL has so far.
import { limitError, paramsError } from '../../shared/rpc-shapes'
import type { Method, Params } from '../../shared/rpc'
import type { InviteInfo, Person } from '../../shared/types'
import type { PostgresChat } from './chat'
import type { PostgresPeople } from './people'
import { readAttachments } from './attachments'
import { Refusal } from './refusal'

export type CoreReply =
  | { type: 'auth-result'; id: string; person?: Person; removed?: true }
  | { type: 'invite-info-result'; id: string; data: InviteInfo }
  | { type: 'join-result'; id: string; data: { key?: string; person?: Person; error?: string } }
  | { type: 'device-key-result'; id: string; data: { key?: string; person?: Person } }

export async function answerServer(people: PostgresPeople, r: Record<string, unknown>, now = Date.now()): Promise<CoreReply | undefined> {
  const id = typeof r['id'] === 'string' ? r['id'] : ''
  switch (r['type']) {
    case 'auth': {
      const person = await people.authenticate(r['key'], now)
      return { type: 'auth-result', id, ...(person ? { person } : (await people.removedKey(r['key'])) ? { removed: true as const } : {}) }
    }
    case 'invite-info':
      return { type: 'invite-info-result', id, data: await people.inviteInfo(r['code'], now) }
    case 'join': {
      const out = await people.join(r['code'], r['name'], now, { about: r['about'], lang: r['lang'] })
      return { type: 'join-result', id, data: 'person' in out ? { person: out.person, key: out.key } : out }
    }
    case 'device-key':
      return { type: 'device-key-result', id, data: (await people.deviceKey(r['person'], r['label'], now, r['madeAt'], r['by'])) ?? {} }
    default:
      return undefined
  }
}

// The page's methods PostgreSQL answers. Any other is refused, so nothing reaches what this store doesn't
// guard yet.
export const CHAT_METHODS = ['snapshot', 'olderMessages', 'threadMessages', 'searchMessages', 'setChannelPeople', 'sendMessage', 'markRead', 'artifactText'] as const satisfies readonly Method[]
type ChatMethod = (typeof CHAT_METHODS)[number]
const isChatMethod = (method: string): method is ChatMethod => (CHAT_METHODS as readonly string[]).includes(method)

// A page's call by this person (only their id is taken), answered as the SQLite core answers it: the opening,
// a page further back, a thread, the search's hits, or nothing once the change committed. A refusal rejects with
// a Refusal (src/core/postgres/refusal.ts), whose words a page may show; a failure of the database rejects with
// its own error, for the server's log only.
export async function answerRpc(chat: PostgresChat, person: Pick<Person, 'id'>, method: string, params: unknown, now = Date.now()): Promise<unknown> {
  if (!isChatMethod(method)) throw new Refusal(`${method} is not available on PostgreSQL yet`)
  const wrong = paramsError(method, params) ?? limitError(method, params)
  if (wrong) throw new Refusal(wrong)
  switch (method) {
    case 'snapshot':
      return chat.snapshot(person)
    case 'olderMessages': {
      const { conversationId, before, through } = params as Params<'olderMessages'>
      return chat.olderMessages(person, { conversationId, before, ...(through !== undefined ? { through } : {}) })
    }
    case 'threadMessages':
      return chat.threadMessages(person, { rootId: (params as Params<'threadMessages'>).rootId })
    case 'searchMessages': {
      const { q, conversationId } = params as Params<'searchMessages'>
      return chat.searchMessages(person, { q, ...(conversationId !== undefined ? { conversationId } : {}) }, now)
    }
    case 'setChannelPeople':
      return void (await chat.setChannelPeople(person, params as Params<'setChannelPeople'>, now))
    case 'markRead':
      return void (await chat.markRead(person, params as Params<'markRead'>, now))
    case 'sendMessage': {
      // Validate uploads before hashing the send or taking the conversation lock.
      const { conversationId, text, threadId, images, files, mode, steerTo, clientId, shareFiles, shareAnyFile, sharePersonalDocs, searchWeb } = params as Params<'sendMessage'>
      const attachments = readAttachments(images ?? [], files ?? [])
      return void (await chat.sendMessage(person, { conversationId, text, threadId, attachments, mode, steerTo, clientId: clientId ?? undefined, ...(shareFiles ? { shareFiles: true, shareAnyFile: shareAnyFile === true } : {}), ...(sharePersonalDocs ? { sharePersonalDocs: true } : {}), searchWeb: searchWeb === true }, now))
    }
    case 'artifactText':
      // Only a text attachment of a message the person reads; anything else (an agent's file): nothing.
      return chat.attachmentText(person, (params as Params<'artifactText'>).id)
  }
}
