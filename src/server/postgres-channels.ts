// Making a channel, renaming one, choosing whether its answers go in threads, fixing its agents, leaving a closed one,
// handing it to someone else in it, bringing one back that was set aside and opening a conversation with someone, as a
// signed-in page calls them on PostgreSQL (src/core/postgres/channels.ts): registered on the chat's pages, so the
// opening lists them and the app offers its new-channel button, the channel settings, who reads a channel and the
// people to talk to (served.ts). The params are checked at the door as on SQLite; who may do it is decided in the
// database, from the signed-in person's id alone.
import type { Pool } from 'pg'
import { PostgresChannels } from '../core/postgres/channels'
import { Refusal } from '../core/postgres/refusal'
import type { Params } from '../shared/rpc'
import { limitError, paramsError } from '../shared/rpc-shapes'
import { serveChannelAnswers } from './postgres-channel-answers'
import type { PostgresChatPages } from './postgres-chat'

type ChannelMethod = 'deleteConversation' | 'createChannel' | 'renameChannel' | 'setTopic' | 'setThreads' | 'setChannelMembers' | 'leaveChannel' | 'passChannel' | 'restoreChannel' | 'openPair'

export function serveChannels(pages: PostgresChatPages, pool: Pool): PostgresChannels {
  const channels = new PostgresChannels(pool, pages.chat, (ids) => pages.replies.deleted(ids), (ended) => {
    pages.replies.archived(ended)
  })
  pages.register('deleteConversation', async ({ person, params, now }) => {
    checked('deleteConversation', params)
    await channels.deleteConversation(person, params as Params<'deleteConversation'>, now)
  })
  pages.register('createChannel', async ({ person, params, now }) => {
    checked('createChannel', params)
    const { name, label, people, topic, threads, agentIds } = params as Params<'createChannel'>
    return channels.createChannel(person, { name, ...(topic ? { topic } : {}), ...(threads ? { threads } : {}), ...(label !== undefined ? { label } : {}), ...(people ? { people } : {}), ...(agentIds?.length ? { agentIds } : {}) }, now)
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
  pages.register('setChannelMembers', async ({ person, params }) => {
    checked('setChannelMembers', params)
    const { id, agentIds, add, remove } = params as Params<'setChannelMembers'>
    await channels.setChannelMembers(person, agentIds ? { id, agentIds } : { id, add, remove })
  })
  serveChannelAnswers(pages, channels)
  pages.register('leaveChannel', async ({ person, params, now }) => {
    checked('leaveChannel', params)
    const { id, to } = params as Params<'leaveChannel'>
    await channels.leaveChannel(person, { id, ...(to ? { to } : {}) }, now)
  })
  pages.register('passChannel', async ({ person, params, now }) => {
    checked('passChannel', params)
    const { id, to } = params as Params<'passChannel'>
    await channels.passChannel(person, { id, to }, now)
  })
  pages.register('restoreChannel', async ({ person, params }) => {
    checked('restoreChannel', params)
    await channels.restoreChannel(person, { id: (params as Params<'restoreChannel'>).id })
  })
  pages.register('openPair', async ({ person, params, now }) => {
    checked('openPair', params)
    return channels.openPair(person, { personId: (params as Params<'openPair'>).personId }, now)
  })
  return channels
}

function checked(method: ChannelMethod, params: unknown): void {
  const wrong = paramsError(method, params) ?? limitError(method, params)
  if (wrong) throw new Refusal(wrong)
}
