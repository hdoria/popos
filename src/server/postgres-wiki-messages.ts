import type { Pool } from 'pg'
import { Refusal } from '../core/postgres/refusal'
import { PostgresWikiMessages } from '../core/postgres/wiki-messages'
import type { Method, Params } from '../shared/rpc'
import { limitError, paramsError } from '../shared/rpc-shapes'
import type { PostgresChatPages } from './postgres-chat'

export const WIKI_MESSAGE_METHODS = ['wikiKeepMessage'] as const satisfies readonly Method[]

export function serveWikiMessages(pages: Pick<PostgresChatPages, 'register' | 'tell'>, pool: Pool): PostgresWikiMessages {
  const store = new PostgresWikiMessages(pool)
  pages.register('wikiKeepMessage', async ({ person, params, now }) => {
    const wrong = paramsError('wikiKeepMessage', params) ?? limitError('wikiKeepMessage', params)
    if (wrong) throw new Refusal(wrong)
    const { messageId } = params as Params<'wikiKeepMessage'>
    const changes = await store.keepMessage(person.id, messageId, now)
    pages.tell({ type: 'wiki' })
    return changes
  })
  return store
}
