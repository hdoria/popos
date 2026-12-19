// Making a channel and opening a conversation with someone, as a signed-in page calls them on PostgreSQL
// (src/core/postgres/channels.ts): registered on the chat's pages, so the opening lists them and the app offers its
// new-channel button and the people to talk to (served.ts). The params are checked at the door as on SQLite; who
// may do it is decided in the database, from the signed-in person's id alone.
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
    // A channel's agents, threads and topic aren't kept on PostgreSQL: an agent answers where it is called by name.
    const { name, label, people } = params as Params<'createChannel'>
    return channels.createChannel(person, { name, ...(label !== undefined ? { label } : {}), ...(people ? { people } : {}) }, now)
  })
  pages.register('openPair', async ({ person, params, now }) => {
    checked('openPair', params)
    return channels.openPair(person, { personId: (params as Params<'openPair'>).personId }, now)
  })
  return channels
}

function checked(method: 'createChannel' | 'openPair', params: unknown): void {
  const wrong = paramsError(method, params) ?? limitError(method, params)
  if (wrong) throw new Refusal(wrong)
}
