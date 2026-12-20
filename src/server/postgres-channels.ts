// Making a channel, renaming one, choosing whether its answers go in threads and opening a conversation with someone, as a signed-in page calls them on PostgreSQL
// (src/core/postgres/channels.ts): registered on the chat's pages, so the opening lists them and the app offers its
// new-channel button, the channel settings and the people to talk to (served.ts). The params are checked at the door as on SQLite; who may do it is decided in the database,
// from the signed-in person's id alone.
import type { Pool } from 'pg'
import { PostgresChannels } from '../core/postgres/channels'
import { Refusal } from '../core/postgres/refusal'
import type { Params } from '../shared/rpc'
import { limitError, paramsError } from '../shared/rpc-shapes'
import type { PostgresChatPages } from './postgres-chat'

export function serveChannels(pages: PostgresChatPages, pool: Pool): PostgresChannels {
  const channels = new PostgresChannels(pool, pages.chat)
  pages.register('createChannel', async ({ person, params, now }) => {
    checked('createChannel', params)
    // A channel's agents aren't kept on PostgreSQL: an agent answers where it is called by name.
    const { name, label, people, topic, threads } = params as Params<'createChannel'>
    return channels.createChannel(person, { name, ...(topic ? { topic } : {}), ...(threads ? { threads } : {}), ...(label !== undefined ? { label } : {}), ...(people ? { people } : {}) }, now)
  })
  pages.register('renameChannel', async ({ person, params }) => {
    checked('renameChannel', params)
    await channels.renameChannel(person, params as Params<'renameChannel'>)
  })
  pages.register('setTopic', async ({ person, params }) => {
    checked('setTopic', params)
    const { id, topic } = params as Params<'setTopic'>
    await channels.setTopic(person, { id, topic })
  })
  pages.register('setThreads', async ({ person, params }) => {
    checked('setThreads', params)
    const { conversationId, on } = params as Params<'setThreads'>
    await channels.setThreads(person, { conversationId, on })
  })
  pages.register('openPair', async ({ person, params, now }) => {
    checked('openPair', params)
    return channels.openPair(person, { personId: (params as Params<'openPair'>).personId }, now)
  })
  return channels
}

function checked(method: 'createChannel' | 'renameChannel' | 'setTopic' | 'setThreads' | 'openPair', params: unknown): void {
  const wrong = paramsError(method, params) ?? limitError(method, params)
  if (wrong) throw new Refusal(wrong)
}
