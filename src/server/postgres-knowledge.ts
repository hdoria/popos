// A note's owner always comes from the session, including for administrators.
import type { Pool } from 'pg'
import { ChannelSummaries } from '../core/postgres/channel-summaries'
import { ThreadSummaries } from '../core/postgres/thread-summaries'
import { DocumentQuestions } from '../core/postgres/document-questions'
import { DmSummaries } from '../core/postgres/dm-summaries'
import { PersonalMemories } from '../core/postgres/memories'
import type { AgentService } from '../core/postgres/openai-responses'
import { Refusal } from '../core/postgres/refusal'
import { L } from '../shared/lang'
import type { Params } from '../shared/rpc'
import { limitError, paramsError } from '../shared/rpc-shapes'
import type { PostgresChatPages } from './postgres-chat'

type Method = 'addMemory' | 'editMemory' | 'confirmMemory' | 'forgetMemory' | 'purgeMemory' | 'editSummary' | 'summarizeNow' | 'editThreadSummary' | 'summarizeThreadNow'

export function serveKnowledge(pages: Pick<PostgresChatPages, 'register' | 'tell' | 'chat'>, pool: Pool, service?: AgentService): void {
  const questions = new DocumentQuestions(pool, service)
  pages.register('docAsk', async ({ person, params }) => {
    const wrong = paramsError('docAsk', params) ?? limitError('docAsk', params)
    if (wrong) throw new Refusal(wrong)
    return questions.ask(person.id, params as Params<'docAsk'>)
  })
  const notes = new PersonalMemories(pool, (event, person) => pages.tell(event, person))
  const summaries = new DmSummaries(pool, pages.chat, service)
  const channels = new ChannelSummaries(pool, service, (id) => pages.chat.refreshChannelSummary(id))
  pages.register('channelSummary', async ({ person, params }) => {
    const wrong = paramsError('channelSummary', params) ?? limitError('channelSummary', params)
    if (wrong) throw new Refusal(wrong)
    return channels.read(person.id, (params as Params<'channelSummary'>).conversationId)
  })
  const threads = new ThreadSummaries(pool, service, (id, root) => pages.chat.refreshThreadSummary(id, root))
  const on = <M extends Method>(method: M, apply: (who: string, p: Params<M>, now: number) => Promise<void>): void => {
    pages.register(method, async ({ person, params, now }) => {
      const wrong = paramsError(method, params) ?? limitError(method, params)
      if (wrong) throw new Refusal(wrong)
      await apply(person.id, params as Params<M>, now)
    })
  }
  on('addMemory', (who, { text, scope }, now) => notes.save(who, { op: 'add', scope, text }, now))
  on('editMemory', (who, { id, text }, now) => notes.save(who, { op: 'edit', id, text }, now))
  on('confirmMemory', (who, { id }, now) => notes.save(who, { op: 'confirm', id }, now))
  on('forgetMemory', (who, { id, reason }, now) => notes.save(who, { op: 'forget', id, reason }, now))
  on('purgeMemory', (who, { id }, now) => notes.save(who, { op: 'purge', id }, now))
  on('editSummary', async (who, { conversationId, text, expectedAt }) => {
    if (expectedAt === undefined) return summaries.save(who, conversationId, text)
    await channels.edit(who, conversationId, text, expectedAt === 0 ? null : expectedAt)
  })
  on('editThreadSummary', (who, { rootId, text, expectedAt }) => {
    if (expectedAt === undefined) throw new Refusal(L('core.postgresTasks.invalid'))
    return threads.edit(who, rootId, text, expectedAt)
  })
  on('summarizeThreadNow', (who, { rootId }) => threads.summarize(who, rootId))
  on('summarizeNow', async (who, { conversationId, expectedAt }) => {
    if (expectedAt === undefined) return summaries.generate(who, conversationId)
    await channels.generate(who, conversationId, expectedAt === 0 ? null : expectedAt)
  })
}
