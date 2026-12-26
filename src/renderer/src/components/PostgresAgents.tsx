// Agents on an installation whose data is in PostgreSQL (src/server/postgres-agents.ts; PostgresAgentPage.tsx edits
// one, NewAgent.tsx makes one): what a conversation says of the replies its person asked for that failed or were
// cancelled, and when this server has no AI service. The server decides each of these; the page only says what it
// heard. One still waiting or being written shows in the conversation (ReplyRows.tsx). The latest request can offer another attempt or a continuation. A question the
// agent asked in its DM shows over the field until it is answered (PostgresAgentQuestions.tsx).
import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { AGENT_LIMITS, LASTING_FAILURES } from '../../../shared/agents'
import type { AgentReplyView, ReplyFailure } from '../../../shared/agents'
import { L } from '../../../shared/lang'
import type { Agent } from '../../../shared/types'
import { SEARCH_SERVICE } from '../../../shared/web-search'
import { loadAgentReplies, useAgentAccess, useAgentReplies } from '../postgres-agents'
import { call } from '../rpc'
import { serves } from '../served'
import { openDm, toast, useStore } from '../store'
import { message } from './Invite'
import { LeadOut } from './LeadOut'
import { Modal } from './Modal'
import { AgentQuestions } from './PostgresAgentQuestions'
import { ToolProposals } from './PostgresToolApprovals'
import { Icon } from './ui'
import '../postgres-agents.css'

// An agent's DM, from a click: opened, or a refusal said (an agent no longer there, a permission taken away), with
// nothing typed anywhere touched.
export const talkTo = (agentId: string): void =>
  void Promise.resolve(openDm(agentId)).catch((e: unknown) => toast(`${L('ui.store.iCouldntOpenTheConversation')} ${message(e)}`.trim()))

const FAILURE_KEYS: Record<Exclude<ReplyFailure, 'revoked'>, string> = {
  'not-configured': 'ui.postgresAgents.failNotConfigured',
  timeout: 'ui.postgresAgents.failTimeout',
  'rate-limited': 'ui.postgresAgents.failBusy',
  unavailable: 'ui.postgresAgents.failUnavailable',
  rejected: 'ui.postgresAgents.failRejected',
  refusal: 'ui.postgresAgents.failRefusal',
  incomplete: 'ui.postgresAgents.failIncomplete',
  empty: 'ui.postgresAgents.failEmpty',
  network: 'ui.postgresAgents.failNetwork',
  interrupted: 'ui.postgresAgents.failInterrupted',
  'provider-unavailable': 'ui.postgresAgents.failProvider',
  'files-unsupported': 'ui.postgresAgents.failFiles',
  'signed-out': 'ui.postgresAgents.failSignedOut',
  'plan-limit': 'ui.postgresAgents.failPlanLimit',
  'program-missing': 'ui.postgresAgents.failProgram',
  'account-managed': 'ui.postgresAgents.failManaged',
  'account-private': 'ui.postgresAgents.failPrivate',
  'spending-limit': 'ui.postgresAgents.failSpendingLimit',
  'page-edited': 'ui.postgresAgents.failPageEdited'
}

function canAttempt(r: AgentReplyView): boolean {
  if (r.attemptUnavailable) return false
  if (r.status === 'done') return !!r.truncated && serves('continueAgentReply')
  return (r.status === 'cancelled' || (r.status === 'failed' && r.reason !== 'revoked')) && serves('retryAgentReply')
}

// What the line over the field says of a reply that ended without an answer.
function said(r: AgentReplyView, name: string): string | undefined {
  // Nobody asked it.
  if (r.picked && r.status === 'refused') return undefined
  // The routine it ran for is what changed, not what its person may see.
  if (r.status === 'refused') return L(r.reason === 'interrupted' ? 'ui.postgresAgents.routineChanged' : 'ui.postgresAgents.cancelled', { name })
  // None was fit for it, or what came back named none: an @ settles it.
  const choosing = r.picked === 'choosing'
  // With no one left to choose, nor a button to do it again: whatever ended it, but for what someone has to see to.
  if (choosing && r.status === 'failed' && !canAttempt(r) && !LASTING_FAILURES.some((reason) => reason === r.reason)) {
    return L('ui.channelAnswers.mentionOne')
  }
  if (choosing && r.status === 'failed' && (r.reason === 'empty' || r.reason === 'incomplete' || r.reason === 'interrupted')) {
    return L('ui.channelAnswers.notChosen')
  }
  if (r.status === 'failed' && r.reason && r.reason !== 'revoked') return L(FAILURE_KEYS[r.reason], { name: choosing ? L('ui.channelAnswers.chooser') : name })
  return undefined
}

// Over the field: how the latest request ended and what the person can do with it. What goes on shows in the
// conversation (ReplyRows.tsx). An agent's DM
// without an AI service, or while agents are paused, says that the message is kept and no answer will come.
export function AgentReplyStatus({ conversationId, dmAgent }: { conversationId: string; dmAgent?: Agent }): ReactNode {
  const access = useAgentAccess()
  const replies = useAgentReplies(conversationId)
  // One read for both the pending replies and decisions, including decisions made before
  // the service went offline. Between two people an agent can never be called.
  const pair = useStore((s) => s.conversations.some((c) => c.id === conversationId && c.pair))
  const hasAgents = useStore((s) => s.agents.length > 0)
  const paused = useStore((s) => s.settings.paused === true)
  // A retry or continuation can become available again when another tab restores an agent.
  const archived = useStore((s) => s.agents.filter((a) => a.archived).map((a) => a.id).join(' '))
  // What keeps a lead, or the AI's choice, from answering goes with that choice. Whether the AI may choose again goes with
  // the channel's agents.
  const answering = useStore((s) => {
    const c = s.conversations.find((x) => x.id === conversationId)
    return [c?.answers ?? '', c?.lead ?? '', ...(c?.members ?? [])].join(' ')
  })
  // A run can't be tried again once its routine is deleted, or saved as another one (outdatesRuns in
  // src/core/postgres/routine-runs.ts).
  const routines = useStore((s) => s.routines)
  const runsOf = useMemo(
    () => JSON.stringify(routines.filter((r) => r.conversationId === conversationId).map((r) => [r.id, r.agentId, r.enabled, r.owner, r.prompt])),
    [routines, conversationId]
  )
  const enabled = !!access && !pair && hasAgents
  useEffect(() => {
    if (enabled) loadAgentReplies(conversationId)
  }, [conversationId, enabled, archived, answering, runsOf])
  if (!access || pair || !hasAgents) return null
  return (
    <>
      <ToolProposals replies={replies} />
      <AgentQuestions conversationId={conversationId} replies={replies} />
      <ReplyLines replies={replies.filter((r) => !r.leadOut)} offline={access.service !== 'available'} paused={paused} dmAgent={dmAgent} />
      {access.service === 'available' && !paused && <LeadOut because={FAILURE_KEYS} reply={replies.find((r) => r.leadOut)} />}
    </>
  )
}

// While the AI chooses, the reply holds one of those it may choose: the name says nothing yet.
function stopped(reply: AgentReplyView, name: string): string {
  if (reply.picked === 'choosing') {
    return L('ui.channelAnswers.stopped')
  }
  const text = L('ui.postgresAgents.stopped', { name })
  // No answer comes to show what went out before that.
  const { webSearches: searches = [] } = reply
  return searches.length === 0 ? text : `${text} ${L('ui.postgresAgents.stoppedSearched', { searches: searches.map((s) => `“${s}”`).join(', '), service: SEARCH_SERVICE })}`
}

function directionsFor(reply: AgentReplyView, name: string): string {
  return reply.picked === 'choosing' ? L('ui.channelAnswers.retryNote') : L('ui.postgresAgents.retryNote', { name })
}

// Keyed by attempt: a draft or a late acknowledgement never belongs to a replacement reply.
function ReplyAttempt({ reply, name, onClose }: { reply: AgentReplyView; name: string; onClose: () => void }): ReactNode {
  const [state, setState] = useState<'ready' | 'editing' | 'sending'>('ready')
  const [note, setNote] = useState('')
  const submitted = useRef(false)
  const description = useId()
  const resume = reply.status === 'done'
  const label = resume ? L('ui.conversation.continue') : L('ui.conversation.tryAgain')
  const text = resume ? L('ui.postgresAgents.truncated', { name })
    : reply.status === 'cancelled' ? stopped(reply, name)
    : said(reply, name) ?? `${name} · ${L('ui.conversation.failed3')}`
  const cancel = (): void => {
    setNote('')
    setState('ready')
  }
  const send = (): void => {
    if (submitted.current) return
    submitted.current = true
    setState('sending')
    const id = reply.id
    const direction = note.trim()
    const request = resume ? call('continueAgentReply', { id }) : call('retryAgentReply', { id, ...(direction ? { note: direction } : {}) })
    request.then(
      () => {
        onClose()
        // The server can acknowledge a replay after the original status event was lost.
        loadAgentReplies(reply.conversationId)
      },
      (e: unknown) => {
        submitted.current = false
        loadAgentReplies(reply.conversationId)
        setState('ready')
        toast(message(e))
      }
    )
  }
  return (
    <div className="tool-proposals">
      <div className={`agent-status__line${reply.status === 'failed' ? ' is-fail' : ''}`}>
        <span className="grow" id={description} role="status">{text}</span>
        <button className="btn btn--sm" aria-describedby={description} aria-haspopup="dialog" disabled={state === 'sending'} onClick={() => setState('editing')}>
          {label}
        </button>
        <button className="icon-btn icon-btn--sm" aria-label={L('ui.postgresAgents.dismiss')} title={L('ui.postgresAgents.dismiss')} onClick={onClose}>
          <Icon name="x" size={12} />
        </button>
      </div>
      {state === 'editing' && createPortal(
        <Modal title={label} onClose={cancel}>
          {resume ? <p className="modal__lead">{text}</p> : (
            <label className="field">
              <span className="field__label">{directionsFor(reply, name)}</span>
              <textarea autoFocus rows={3} maxLength={AGENT_LIMITS.retryNote} value={note} placeholder={L('ui.conversation.whatShouldBeDifferentThis')} onChange={(e) => setNote(e.target.value)} />
            </label>
          )}
          <p className="hint">{L('ui.postgresAgents.attemptHint')}</p>
          <footer className="modal__foot">
            <span className="grow" />
            <button className="btn btn--ghost btn--sm" onClick={cancel}>{L('ui.dialogs.cancel')}</button>
            <button className="btn btn--primary btn--sm" onClick={send}>{label}</button>
          </footer>
        </Modal>,
        document.body
      )}
    </div>
  )
}

function ReplyLines({ replies, offline, paused, dmAgent }: { replies: AgentReplyView[]; offline: boolean; paused: boolean; dmAgent?: Agent }): ReactNode {
  const names = useStore((s) => s.agents)
  // By reply, whatever each says by now: one dismissed doesn't come back in other words when the agents it may be asked
  // of change.
  const [closed, setClosed] = useState<ReadonlySet<string>>(() => new Set())
  const close = (id: string): void => {
    setClosed((before) => new Set(before).add(id))
  }
  if (offline || paused) {
    // In a channel, only for whoever has a reply that the pause stopped there: the sidebar tells everyone.
    if (!dmAgent && (offline || !replies.some((r) => r.requestId === replies[0]?.requestId && canAttempt(r)))) return null
    const text = dmAgent ? L(offline ? 'ui.postgresAgents.serviceOffDm' : 'ui.postgresAgents.pausedDm', { name: dmAgent.name }) : L('ui.postgresAgents.paused')
    return (
      <div className="agent-status is-off" role="status">
        <Icon name={offline ? 'bell' : 'pause'} size={13} />
        <span>{text}</span>
      </div>
    )
  }
  const nameOf = (r: AgentReplyView): string => names.find((a) => a.id === r.agentId)?.name ?? L('ui.postgresAgents.theAgent')
  // A lead still reading takes no one's place: it may end without a word, and what was asked before it keeps its line.
  const last = replies.find((r) => r.reading === undefined)
  // One message may have called several agents. The server returns the latest attempt for each. The one a choice held
  // says nothing: archived, there may be others to choose.
  const attempts = replies.filter((r) => r.requestId === last?.requestId && canAttempt(r) && (r.picked === 'choosing' || !names.find((a) => a.id === r.agentId)?.archived))
  const ended = last && !closed.has(last.id) && !attempts.includes(last) && (last.status === 'failed' || last.status === 'refused' || last.webSearches) ? last : undefined
  const text = ended && (ended.webSearches ? stopped(ended, nameOf(ended)) : said(ended, nameOf(ended)))
  const status = ended !== undefined && text !== undefined && (
    <div className="agent-status" role="status" aria-live="polite">
      <div className="agent-status__line is-fail">
        <Icon name="stop" size={13} />
        <span className="grow">{text}</span>
        <button className="icon-btn icon-btn--sm" aria-label={L('ui.postgresAgents.dismiss')} title={L('ui.postgresAgents.dismiss')} onClick={() => close(ended.id)}>
          <Icon name="x" size={12} />
        </button>
      </div>
    </div>
  )
  return (
    <>
      {attempts.filter((r) => !closed.has(r.id)).map((r) => <ReplyAttempt key={r.id} reply={r} name={nameOf(r)} onClose={() => close(r.id)} />)}
      {status}
    </>
  )
}
