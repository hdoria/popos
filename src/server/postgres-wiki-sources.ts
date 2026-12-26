// The wiki's sources and writing instructions. Only a committed change tells other pages to reload.
import type { Pool } from 'pg'
import type { AiSource } from '../core/postgres/ai-services'
import { PostgresWikiCuration } from '../core/postgres/wiki-curation'
import { Refusal } from '../core/postgres/refusal'
import { PostgresWikiSources, type WikiSourcesOptions } from '../core/postgres/wiki-sources'
import type { Method, Params } from '../shared/rpc'
import { limitError, paramsError } from '../shared/rpc-shapes'
import { documentReader, linkReader } from './document-reader'
import type { PostgresChatPages } from './postgres-chat'

export const WIKI_SOURCE_METHODS = ['wikiSources', 'wikiSource', 'wikiRemoveSource', 'wikiAddNote', 'wikiAddFile', 'wikiAddLink', 'wikiOpenOriginal', 'wikiSchema', 'wikiSaveSchema', 'wikiIngestAgain', 'wikiRedoChange'] as const satisfies readonly Method[]

export function serveWikiSources(pages: Pick<PostgresChatPages, 'onAccess' | 'register' | 'tell'>, pool: Pool, options: WikiSourcesOptions & { service?: AiSource } = {}): PostgresWikiSources {
  const store = new PostgresWikiSources(pool, { extract: options.extract ?? documentReader(), readLink: options.readLink ?? linkReader() })
  const changed = (): void => pages.tell({ type: 'wiki' })
  pages.onAccess(() => {
    store.accessMoved()
  })
  pages.register('wikiSources', async ({ person, params }) => {
    checked('wikiSources', params)
    return store.list(person.id)
  })
  pages.register('wikiSource', async ({ person, params }) => store.source(person.id, checked('wikiSource', params).id))
  pages.register('wikiOpenOriginal', async ({ person, params }) => store.original(person.id, checked('wikiOpenOriginal', params).id))
  pages.register('wikiRemoveSource', async ({ person, params, now }) => {
    if (await store.removeSource(person.id, checked('wikiRemoveSource', params).id, now)) changed()
  })
  pages.register('wikiAddNote', async ({ person, params, now }) => {
    const source = await store.addNote(person.id, checked('wikiAddNote', params), now)
    changed()
    return source
  })
  pages.register('wikiAddFile', async ({ person, params, now, stopped }) => {
    const source = await store.addFile(person.id, checked('wikiAddFile', params), now, stopped)
    changed()
    return source
  })
  pages.register('wikiAddLink', async ({ person, params, now, stopped }) => {
    const source = await store.addLink(person.id, checked('wikiAddLink', params), now, stopped)
    changed()
    return source
  })
  pages.register('wikiSchema', async ({ person, params }) => {
    checked('wikiSchema', params)
    return store.schema(person.id)
  })
  pages.register('wikiSaveSchema', async ({ person, params, now }) => {
    if (await store.saveSchema(person.id, checked('wikiSaveSchema', params).text, now)) changed()
  })
  const curator = new PostgresWikiCuration(pool, options.service)
  pages.register('wikiIngestAgain', async ({ person, params }) => {
    await curator.generate(person.id, checked('wikiIngestAgain', params).id)
    changed()
  })
  pages.register('wikiRedoChange', async ({ person, params }) => {
    const count = await curator.redo(person.id, checked('wikiRedoChange', params).id)
    changed()
    return count
  })
  return store
}

function checked<M extends (typeof WIKI_SOURCE_METHODS)[number]>(method: M, params: unknown): Params<M> {
  const wrong = paramsError(method, params) ?? limitError(method, params)
  if (wrong) throw new Refusal(wrong)
  return (params ?? {}) as Params<M>
}
