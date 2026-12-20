// Agents on an installation whose data is in PostgreSQL (src/server/postgres-agents.ts): whether they answer on
// this server, whether this person makes and edits them, and the replies they asked for, conversation by
// conversation, as the server last said. Kept apart from the store's state: only PostgreSQL sends them, and only
// the agents' own lines read them. They decide what the page offers, never what the server allows.
import { useCallback, useSyncExternalStore } from 'react'
import type { AgentReplyView } from '../../shared/agents'
import type { AgentAccess, CoreEvent } from '../../shared/rpc'
import { call } from './rpc'
import { serves } from './served'

let access: AgentAccess | null = null
const replies = new Map<string, AgentReplyView[]>()
let pendingAtOpen = new Set<string>()
// How many times the server said something of a conversation's replies: a read that started before is older news.
const said = new Map<string, number>()
const listeners = new Set<() => void>()
const wake = (): void => listeners.forEach((l) => l())
const subscribe = (l: () => void): (() => void) => {
  listeners.add(l)
  return () => void listeners.delete(l)
}

// From the opening: unset on SQLite.
export function setAgentAccess(a: AgentAccess | undefined, pendingDms: string[] = []): void {
  access = a ?? null
  pendingAtOpen = new Set(pendingDms)
  replies.clear()
  said.clear()
  wake()
}

// The server's news about them (store.ts's apply).
export function agentNews(e: Extract<CoreEvent, { type: 'agent_replies' | 'agent_access' }>): void {
  if (e.type === 'agent_access') access = e.access
  else {
    replies.set(e.conversationId, e.replies)
    said.set(e.conversationId, (said.get(e.conversationId) ?? 0) + 1)
  }
  wake()
}

const readAccess = (): AgentAccess | null => access
export const agentsCanAnswer = (): boolean => access?.service === 'available'
export const useAgentAccess = (): AgentAccess | null => useSyncExternalStore(subscribe, readAccess, readAccess)

// May this person make and edit agents here: on PostgreSQL, as the server said; elsewhere, an admin's.
export const managesAgents = (admin: boolean): boolean => (access ? access.manage && serves('createAgent', 'updateAgent') : admin)

const NONE: AgentReplyView[] = []
export function useAgentBusy(id: string): boolean {
  const read = () => replies.get(id)?.some((r) => r.status === 'pending' || r.status === 'running') ?? pendingAtOpen.has(id)
  return useSyncExternalStore(subscribe, read, read)
}

export function useAgentReplies(conversationId: string): AgentReplyView[] {
  const read = useCallback(() => replies.get(conversationId) ?? NONE, [conversationId])
  return useSyncExternalStore(subscribe, read, read)
}

// Reads the person's replies in a conversation once (opened, or came back): what is still waiting shows again.
export function loadAgentReplies(conversationId: string): void {
  if (!access || !serves('agentReplies')) return
  const before = said.get(conversationId) ?? 0
  const opening = pendingAtOpen
  call('agentReplies', { conversationId }).then(
    (list) => {
      if (opening !== pendingAtOpen || (said.get(conversationId) ?? 0) !== before) return
      replies.set(conversationId, list)
      wake()
    },
    () => undefined
  )
}
