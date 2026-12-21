// A local check finishes in the call. Every open page hears about the new result only after commit.
import type { Pool } from 'pg'
import { Refusal } from '../core/postgres/refusal'
import { PostgresWikiReview } from '../core/postgres/wiki-review'
import type { Method, Params } from '../shared/rpc'
import { limitError, paramsError } from '../shared/rpc-shapes'
import type { PostgresChatPages } from './postgres-chat'

export const WIKI_REVIEW_METHODS = ['wikiReview', 'wikiRunReview', 'wikiDismissFinding'] as const satisfies readonly Method[]

export function serveWikiReview(pages: Pick<PostgresChatPages, 'register' | 'tell'>, pool: Pool): PostgresWikiReview {
  const review = new PostgresWikiReview(pool)
  pages.register('wikiReview', async ({ person, params }) => {
    checked('wikiReview', params)
    return review.status(person.id)
  })
  pages.register('wikiRunReview', async ({ person, params, now }) => {
    checked('wikiRunReview', params)
    await review.run(person.id, now)
    pages.tell({ type: 'wiki' })
  })
  pages.register('wikiDismissFinding', async ({ person, params }) => {
    if (await review.dismiss(person.id, checked('wikiDismissFinding', params).id)) pages.tell({ type: 'wiki' })
  })
  return review
}

function checked<M extends (typeof WIKI_REVIEW_METHODS)[number]>(method: M, params: unknown): Params<M> {
  const wrong = paramsError(method, params) ?? limitError(method, params)
  if (wrong) throw new Refusal(wrong)
  return (params ?? {}) as Params<M>
}
