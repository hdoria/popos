// The team wiki as a signed-in page calls it on PostgreSQL (src/core/postgres/wiki.ts, docs/postgres-wiki.md): wiki,
// wikiPage, wikiSearch, wikiSave, wikiRemove, wikiHistory and wikiRestore, registered on the chat's pages. The params
// are checked at the door as on SQLite; whoever acts is read again in the database from the signed-in person's id.
// The wiki is the team's, so after a change commits every open page hears `wiki` and reads again; a refusal, or a
// call that changed nothing (saving the same text, deleting a page that isn't there), tells no page anything.
//
// The SQLite wiki's curator, sources, review, schema, held pages, import and git are not registered: the opening's
// `postgres.methods` leaves them out and the screen doesn't offer them (`serves` in src/renderer/src/served.ts).
import type { Pool } from 'pg'
import { Refusal } from '../core/postgres/refusal'
import { PostgresWiki } from '../core/postgres/wiki'
import type { Method, Params } from '../shared/rpc'
import { limitError, paramsError } from '../shared/rpc-shapes'
import type { PostgresChatPages } from './postgres-chat'

export const WIKI_METHODS = ['wiki', 'wikiPage', 'wikiSearch', 'wikiSave', 'wikiRemove', 'wikiHistory', 'wikiRestore'] as const satisfies readonly Method[]

export function serveWiki(pages: Pick<PostgresChatPages, 'register' | 'tell'>, pool: Pool): PostgresWiki {
  const wiki = new PostgresWiki(pool)
  const changed = (): void => pages.tell({ type: 'wiki' })
  pages.register('wiki', async ({ person }) => wiki.overview(person.id))
  pages.register('wikiPage', async ({ person, params }) => wiki.page(person.id, checked('wikiPage', params).title))
  pages.register('wikiSearch', async ({ person, params }) => wiki.search(person.id, checked('wikiSearch', params).q))
  pages.register('wikiSave', async ({ person, params, now }) => {
    const r = await wiki.save(person.id, checked('wikiSave', params), now)
    if (r.changed) changed()
    return r.value
  })
  pages.register('wikiRemove', async ({ person, params, now }) => {
    const p = checked('wikiRemove', params)
    if (await wiki.remove(person.id, p.title, now, p.expectedHash)) changed()
  })
  pages.register('wikiHistory', async ({ person, params }) => wiki.history(person.id, checked('wikiHistory', params).title))
  pages.register('wikiRestore', async ({ person, params, now }) => {
    const p = checked('wikiRestore', params)
    const r = await wiki.restore(person.id, p.id, now, p.expectedHash)
    if (r.changed) changed()
    return r.value
  })
  return wiki
}

function checked<M extends (typeof WIKI_METHODS)[number]>(method: M, params: unknown): Params<M> {
  const wrong = paramsError(method, params) ?? limitError(method, params)
  if (wrong) throw new Refusal(wrong)
  return (params ?? {}) as Params<M>
}
