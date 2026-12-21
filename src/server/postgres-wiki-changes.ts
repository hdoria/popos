// Only ingestion may propose. Pages inspect and decide packages by id. A change becomes visible
// to the installation after the transaction commits, once per call even for a whole batch.
import type { Pool } from 'pg'
import { Refusal } from '../core/postgres/refusal'
import { PostgresWikiChanges } from '../core/postgres/wiki-changes'
import type { Method, Params } from '../shared/rpc'
import { limitError, paramsError } from '../shared/rpc-shapes'
import type { PostgresChatPages } from './postgres-chat'

export const WIKI_CHANGE_METHODS = ['wikiChanges', 'wikiChange', 'wikiApplyChange', 'wikiRefuseChange', 'wikiApplyWaiting', 'wikiUndoChange'] as const satisfies readonly Method[]

export function serveWikiChanges(pages: Pick<PostgresChatPages, 'register' | 'tell'>, pool: Pool): PostgresWikiChanges {
  const store = new PostgresWikiChanges(pool)
  const changed = (): void => pages.tell({ type: 'wiki' })
  pages.register('wikiChanges', async ({ person, params }) => store.changes(person.id, checked('wikiChanges', params).state ?? undefined))
  pages.register('wikiChange', async ({ person, params }) => store.change(person.id, checked('wikiChange', params).id))
  pages.register('wikiApplyChange', async ({ person, params, now }) => {
    const result = await store.applyChange(person.id, checked('wikiApplyChange', params).id, now)
    if (result.changed) changed()
    return result.value
  })
  pages.register('wikiRefuseChange', async ({ person, params, now }) => {
    if (await store.refuseChange(person.id, checked('wikiRefuseChange', params).id, now)) changed()
  })
  pages.register('wikiApplyWaiting', async ({ person, params, now }) => {
    const result = await store.applyWaiting(person.id, checked('wikiApplyWaiting', params).ids, now)
    if (result.changed) changed()
    return result.value
  })
  pages.register('wikiUndoChange', async ({ person, params, now }) => {
    if (await store.undoChange(person.id, checked('wikiUndoChange', params).id, now)) changed()
  })
  return store
}

function checked<M extends (typeof WIKI_CHANGE_METHODS)[number]>(method: M, params: unknown): Params<M> {
  const wrong = paramsError(method, params) ?? limitError(method, params)
  if (wrong) throw new Refusal(wrong)
  return (params ?? {}) as Params<M>
}
