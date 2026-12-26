// Agents on an installation whose data is in PostgreSQL (src/server/postgres-agents.ts): whether they answer on
// this server, whether this person makes and edits them, and the replies they asked for, conversation by
// conversation, as the server last said. Kept apart from the store's state: only PostgreSQL sends them, and only
// the agents' own lines read them. They decide what the page offers, never what the server allows.
import { useCallback, useRef, useSyncExternalStore } from 'react'
import type { AgentReplyView, BoardReplyProgress } from '../../shared/agents'
import type { AgentAccess, CoreEvent } from '../../shared/rpc'
import type { ToolProposalView } from '../../shared/tool-approvals'
import type { Message } from '../../shared/types'
import { call } from './rpc'
import { serves } from './served'

let access: AgentAccess | null = null
const replies = new Map<string, AgentReplyView[]>()
let board = new Map<string, BoardReplyProgress[]>()
const readBoard = () => board
export function useBoardReplies(): ReadonlyMap<string, BoardReplyProgress[]> {
  return useSyncExternalStore(subscribe, readBoard, readBoard)
}

// The last words heard of each reply being written, by conversation: '' once they left. News of them comes in order,
// and what a read brings may be older.
const words = new Map<string, Map<string, string>>()

function remember(id: string, list: AgentReplyView[]): void {
  const heard = words.get(id)
  // One read without words may be from after this person lost them: it is taken as it came.
  replies.set(id, list.map((r) => (r.draft === undefined ? r : { ...r, draft: heard?.get(r.id) ?? r.draft })))
  board = new Map(board).set(id, list.filter((r) => !r.leadOut).map((r) => ({
    conversationId: id, requestId: r.requestId, agentId: r.agentId, status: r.status,
    answerId: r.answerId ?? null, picked: r.picked ?? null, finishedAt: r.finishedAt ?? null,
    threadId: r.threadId ?? null, questionUntil: r.question?.status === 'open' ? r.question.expiresAt : null,
    approvalUntil: r.proposal?.state === 'pending' ? r.proposal.expiresAt : null
  })))
}

let pendingAtOpen = new Set<string>()
// How many times something was said of a conversation's replies, by the news or by an answer: a read that started before is older.
const said = new Map<string, number>()
// Their last news of each conversation. Never what a read brought, which may be ahead of the news still to come.
const news = new Map<string, AgentReplyView[]>()
const listeners = new Set<() => void>()
const wake = (): void => listeners.forEach((l) => l())
const subscribe = (l: () => void): (() => void) => {
  listeners.add(l)
  return () => void listeners.delete(l)
}

// Drop cached progress and invalidate a slow reply read when access ends.
export function forgetAgentReplies(id: string): void {
  said.set(id, (said.get(id) ?? 0) + 1)
  pendingAtOpen.delete(id)
  news.delete(id)
  words.delete(id)
  replies.delete(id)
  if (board.has(id)) {
    board = new Map(board)
    board.delete(id)
  }
  wake()
}

// From the opening: unset on SQLite.
export function setAgentAccess(a: AgentAccess | undefined, pendingDms: string[] = [], progress: BoardReplyProgress[] = []): void {
  access = a ?? null
  pendingAtOpen = new Set(pendingDms)
  board = new Map()
  for (const r of progress) {
    const list = board.get(r.conversationId) ?? []
    list.push(r)
    board.set(r.conversationId, list)
  }
  replies.clear()
  news.clear()
  words.clear()
  said.clear()
  wake()
}

// How older runs of routines went (loadRuns in store.ts). What is known of a request since then is newer.
export function addProgress(progress: BoardReplyProgress[]): void {
  const next = new Map(board)
  for (const r of progress) {
    const list = next.get(r.conversationId) ?? []
    if (!list.some((had) => had.requestId === r.requestId && had.agentId === r.agentId)) {
      next.set(r.conversationId, [...list, r])
    }
  }
  board = next
  wake()
}

const stepsOf = (list: AgentReplyView[]): string => JSON.stringify(list.map((r) => [r.step, r.draft]))
const restOf = (list: AgentReplyView[]): string => JSON.stringify(list.map(({ step: _step, draft: _draft, ...rest }) => rest))

// Whether all this news says is what a reply went to read or wrote so far. Asked before agentNews takes it in.
export function onlyStepsMoved(e: Extract<CoreEvent, { type: 'agent_replies' }>): boolean {
  const last = news.get(e.conversationId)
  return last !== undefined && restOf(last) === restOf(e.replies) && stepsOf(last) !== stepsOf(e.replies)
}

// The server's news about them (store.ts's apply).
export function agentNews(e: Extract<CoreEvent, { type: 'agent_replies' | 'agent_access' }>): void {
  if (e.type === 'agent_access') access = e.access
  else {
    if (!e.replies.some((r) => r.status === 'running')) {
      words.delete(e.conversationId)
    }
    remember(e.conversationId, e.replies)
    news.set(e.conversationId, e.replies)
    said.set(e.conversationId, (said.get(e.conversationId) ?? 0) + 1)
  }
  wake()
}

// Empty when its model was asked again, from the start.
export const writing = (r: AgentReplyView): boolean => (r.draft ?? '') !== ''

function heardWords(conversationId: string, replyId: string, draft: string): void {
  const heard = words.get(conversationId) ?? new Map<string, string>()
  words.set(conversationId, heard.set(replyId, draft))
}

// The words so far of one of them. A page that doesn't know it yet shows them with the replies it is about to read.
export function draftNews({ conversationId, draft, replyId }: Extract<CoreEvent, { type: 'agent_draft' }>): void {
  heardWords(conversationId, replyId, draft)
  const list = replies.get(conversationId)
  if (list?.some((r) => r.id === replyId && r.status === 'running') === true) {
    replies.set(conversationId, list.map((r) => (r.id === replyId ? { ...r, draft } : r)))
    wake()
  }
}

// The messages that took the place of what this page showed being written: they were on the screen already.
const settled = new Set<string>()
export const wasDraft = (messageId: string): boolean => settled.has(messageId)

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

// What the server last said of these proposals, by id: nothing of one that left its conversation's replies, and none at
// all of a conversation this page didn't read. The same map until one of them changes, whatever is being written there.
export function useProposalsSaid(asked: readonly { conversationId: string; id: string }[]): ReadonlyMap<string, ToolProposalView | undefined> {
  const last = useRef<ReadonlyMap<string, ToolProposalView | undefined>>(new Map())
  const read = (): ReadonlyMap<string, ToolProposalView | undefined> => {
    const now = new Map<string, ToolProposalView | undefined>()
    for (const { conversationId, id } of asked) {
      const list = replies.get(conversationId)
      if (list) {
        now.set(id, list.find((r) => r.proposal?.id === id)?.proposal)
      }
    }
    if (now.size !== last.current.size || [...now].some(([id, proposal]) => !last.current.has(id) || last.current.get(id) !== proposal)) {
      last.current = now
    }
    return last.current
  }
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
      remember(conversationId, list)
      wake()
    },
    () => undefined
  )
}

// An agent's message comes before the news that its reply ended: what it was doing goes at once, so the two never show
// together. It may be the answer to someone else there, so the server is asked again, and what was asked before is left.
// It never is, to one that shows words it doesn't go on from.
export function answerCame({ author, conversationId, id, text, threadId }: Message): void {
  const list = replies.get(conversationId)
  const here = list?.filter((r) => author.kind === 'agent' && r.agentId === author.id && r.threadId === threadId && r.picked !== 'choosing' && text.startsWith((r.draft ?? '').trimEnd()))
  // The one whose words it goes on from, before an older one still at work. One that failed at once may end before the page
  // hears that it began.
  const answered = here?.findLast((r) => r.status === 'running' && writing(r)) ?? here?.findLast((r) => r.status === 'running') ?? here?.findLast((r) => r.status === 'pending')
  if (!list || !answered) {
    return
  }
  if (writing(answered)) {
    settled.add(id)
    heardWords(conversationId, answered.id, '')
  }
  replies.set(conversationId, list.map((r) => (r === answered ? { ...r, status: 'done', answerId: id } : r)))
  said.set(conversationId, (said.get(conversationId) ?? 0) + 1)
  wake()
  loadAgentReplies(conversationId)
}
