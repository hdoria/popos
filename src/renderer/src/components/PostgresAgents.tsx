// Agents on an installation whose data is in PostgreSQL (src/server/postgres-agents.ts): editing one (name, @handle,
// role, look, instructions, whether it reads the team wiki) for whoever may manage agents (NewAgent.tsx makes them), and what a
// conversation says of the replies its person asked for: waiting, being written, failed or cancelled, and when this
// server has no AI service. The server decides each of these; the page only says what it heard. A reply still
// waiting or being written has a stop button for its person (cancelAgentReply); once the server says it is
// cancelled, the stop line goes. The latest request can offer another attempt or a continuation. A question the
// agent asked in its DM shows over the field until it is answered (PostgresAgentQuestions.tsx).
import { useEffect, useId, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { AGENT_LIMITS } from '../../../shared/agents'
import type { AgentLook, AgentReplyView, ReplyFailure, ReplyStep } from '../../../shared/agents'
import type { AiChoice } from '../../../shared/ai-providers'
import { AGENT_EFFORTS } from '../../../shared/effort'
import type { AgentEffort } from '../../../shared/effort'
import { instructionLengthNote, RECOMMENDED_INSTRUCTION_LENGTH } from '../../../shared/instructions'
import { L } from '../../../shared/lang'
import type { Agent } from '../../../shared/types'
import { loadAgentReplies, useAgentAccess, useAgentReplies } from '../postgres-agents'
import { call } from '../rpc'
import { onPostgres, serves } from '../served'
import { agentById, openDm, toast, useStore, youPerson } from '../store'
import { AgentAiField } from './AgentAi'
import { AgentLookField, AgentRoleField, lookOf } from './AgentIdentityFields'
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

// Managing agents can be delegated to a member. Permanent deletion cannot.
export function useCanDeleteAgents(): boolean {
  const role = useStore((s) => youPerson(s)?.role)
  return onPostgres() && serves('deleteAgent') && (role === 'owner' || role === 'admin')
}

// An agent's settings: its name, the @handle it is called by, its role and look, its instructions and
// whether it reads the team wiki. Shown only to whoever manages agents; the server checks again on save. The wiki,
// the role and the look go with a save only once touched here: an edit that leaves it alone keeps whatever the server has,
// even a change another manager made while this page was open.
export function AgentEditor({ id, onClose }: { id: string; onClose: () => void }): ReactNode {
  const agent = useStore((s) => agentById(s, id))
  const access = useAgentAccess()
  const [name, setName] = useState(agent?.name ?? '')
  const [handle, setHandle] = useState(agent?.handle ?? '')
  const [instructions, setInstructions] = useState(agent?.instructions ?? '')
  const [readWiki, setReadWiki] = useState<boolean | undefined>(undefined)
  // As with the wiki: sent only once touched here.
  const [role, setRole] = useState<string>()
  const [look, setLook] = useState<AgentLook>()
  // The same. Null is the installation's default.
  const [ai, setAi] = useState<AiChoice | null | undefined>(undefined)
  const [effort, setEffort] = useState<AgentEffort>()
  const wikiShown = readWiki ?? agent?.wiki === 'read'
  const [error, setError] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  const submitted = useRef(false)
  const [archived] = useState(!!agent?.archived)
  const [confirming, setConfirming] = useState<'archive' | 'delete'>()
  const [typed, setTyped] = useState('')
  const deleting = confirming === 'delete'
  const canDelete = useCanDeleteAgents() && archived && !agent?.deleted
  // Another tab can retire or restore this agent while a confirmation is open. Never reverse
  // the action under the person's cursor. Losing access also hides the draft immediately.
  const stale = !access?.manage || !agent || agent.deleted || archived !== agent.archived || (archived && !serves('archiveAgent')) || (deleting && !canDelete)
  useEffect(() => {
    if (stale) onClose()
  }, [stale, onClose])
  // A pushed change can close this editor before the RPC returns. Leave the next dialog alone.
  useEffect(() => () => { submitted.current = false }, [])
  if (stale) return null
  const failed = (e: unknown): void => {
    submitted.current = false
    setSaving(false)
    setError(message(e))
  }
  if (archived || confirming) {
    const blocked = deleting && typed.trim().toLowerCase() !== agent.name.trim().toLowerCase()
    const cancel = (): void => {
      if (submitted.current) return
      setError(null)
      if (archived) onClose()
      else setConfirming(undefined)
    }
    const confirm = (): void => {
      if (submitted.current || blocked) return
      submitted.current = true
      setSaving(true)
      const done = deleting ? call('deleteAgent', { id: agent.id }) : call('archiveAgent', { id: agent.id, archived: !archived })
      done.then(() => { if (submitted.current) onClose() }, failed)
    }
    const title = deleting ? L('ui.postgresAgents.deleteTitle', { name: agent.name }) : archived ? L('ui.postgresAgents.restoreTitle', { name: agent.name }) : L('ui.pages.archiveName', { name: agent.name })
    const body = deleting ? L('ui.postgresAgents.deleteBody') : archived ? L('ui.postgresAgents.restoreBody') : L('ui.postgresAgents.archiveBody')
    return (
      <Modal title={title} onClose={cancel}>
        <p className="muted small">@{agent.handle}</p>
        <p className="small modal__lead">{body}</p>
        {deleting && (
          <label className="field">
            <span className="small">{L('ui.dialogs.typeTypetoconfirmToConfirm', { typeToConfirm: agent.name })}</span>
            <input type="text" autoFocus disabled={saving} value={typed} spellCheck={false} onChange={(e) => setTyped(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && confirm()} />
          </label>
        )}
        {error && <p className="field__error" role="alert">{error}</p>}
        <footer className="modal__foot row--wrap">
          {canDelete && !deleting && (
            <button className="btn btn--ghost btn--sm" disabled={saving} onClick={() => { setError(null); setConfirming('delete') }}>
              <Icon name="trash" size={14} /> {L('ui.dialogs.deleteForGood')}
            </button>
          )}
          <span className="grow" />
          <button className="btn btn--ghost btn--sm" autoFocus={!deleting} disabled={saving} onClick={cancel}>{L('ui.dialogs.cancel')}</button>
          <button className={`btn btn--sm ${deleting ? 'btn--danger' : 'btn--primary'}`} disabled={saving || blocked} onClick={confirm}>
            {deleting ? L('ui.postgresAgents.deleteConfirm') : archived ? L('ui.dialogs.reactivate') : L('ui.pages.archiveName2', { name: agent.name })}
          </button>
        </footer>
      </Modal>
    )
  }
  const save = (): void => {
    if (!name.trim()) return setError(L('ui.postgresAgents.nameNeeded'))
    setSaving(true)
    const fields = { name: name.trim(), ...(handle.trim() ? { handle: handle.trim().replace(/^@/, '') } : {}), ...(role === undefined ? {} : { role }), ...(look === undefined ? {} : { look }), instructions, ...(readWiki !== undefined ? { wiki: readWiki ? ('read' as const) : ('none' as const) } : {}), ...(ai === undefined ? {} : { ai }), ...(effort === undefined ? {} : { effort }) }
    call('updateAgent', { id, ...fields }).then(() => onClose(), failed)
  }
  return (
    <Modal title={L('ui.postgresAgents.editTitle', { name: agent.name })} onClose={onClose} className="agent-editor">
      <label className="field">
        <span className="field__label">{L('ui.postgresAgents.name')}</span>
        <input autoFocus value={name} maxLength={40} onChange={(e) => (setName(e.target.value), setError(null))} />
      </label>
      <label className="field">
        <span className="field__label">{L('ui.postgresAgents.handle')}</span>
        <span className="row row--center modal__input">
          <span className="muted">@</span>
          <input className="grow" value={handle} maxLength={32} placeholder={L('ui.postgresAgents.handlePlaceholder')} onChange={(e) => (setHandle(e.target.value), setError(null))} />
        </span>
        <span className="hint">{L('ui.postgresAgents.handleHint')}</span>
      </label>
      <AgentRoleField value={role ?? agent.role} onChange={(value) => { setRole(value); setError(null) }} />
      <AgentLookField name={name} value={look ?? lookOf(agent)} onChange={(value) => { setLook(value); setError(null) }} />
      <label className="field">
        <span className="field__label">{L('ui.postgresAgents.instructions')}</span>
        <textarea rows={6} value={instructions} maxLength={AGENT_LIMITS.instructions} placeholder={L('ui.postgresAgents.instructionsPlaceholder')} onChange={(e) => (setInstructions(e.target.value), setError(null))} />
        <span className="hint">{L('ui.postgresAgents.instructionsHint')}</span>
        {instructions.length > RECOMMENDED_INSTRUCTION_LENGTH && <span className="hint hint--warn">{instructionLengthNote(instructions.length)}</span>}
      </label>
      <label className="row">
        <input type="checkbox" checked={wikiShown} onChange={(e) => (setReadWiki(e.target.checked), setError(null))} />
        {L('ui.postgresAgents.readWiki')}
      </label>
      {serves('aiOptions') && <AgentAiField value={ai === undefined ? (agent.ai ?? null) : ai} onChange={(choice) => { setAi(choice); setError(null) }} effort={effort ?? AGENT_EFFORTS.find((e) => e === agent.effort) ?? 'low'} onEffort={(value) => { setEffort(value); setError(null) }} />}
      {access?.service === 'unavailable' && <p className="hint">{L('ui.postgresAgents.serviceOffEditor')}</p>}
      {error && (
        <p className="field__error" role="alert">
          {error}
        </p>
      )}
      <footer className="modal__foot row--wrap">
        {serves('archiveAgent') && (
          <button className="btn btn--ghost btn--sm" disabled={saving} onClick={() => { setError(null); setConfirming('archive') }}>
            <Icon name="archive" size={14} /> {L('ui.pages.archive')}
          </button>
        )}
        <span className="grow" />
        <button className="btn btn--ghost btn--sm" onClick={onClose}>
          {L('ui.dialogs.cancel')}
        </button>
        <button className="btn btn--primary btn--sm" disabled={saving || !name.trim()} onClick={save}>
          {L('ui.dialogs.save')}
        </button>
      </footer>
    </Modal>
  )
}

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
  'spending-limit': 'ui.postgresAgents.failSpendingLimit'
}

const STEP_KEYS: Record<Exclude<ReplyStep['kind'], 'service'>, string> = {
  wiki: 'ui.postgresAgents.stepWiki',
  documents: 'ui.postgresAgents.stepDocuments',
  skills: 'ui.postgresAgents.stepSkills',
  memories: 'ui.postgresAgents.stepMemories',
  threads: 'ui.postgresAgents.stepThreads'
}

// What a reply being written is doing. A page open since before an update may not know the step: it is writing.
function doing(name: string, step?: ReplyStep): string {
  if (step?.kind === 'service') {
    return L('ui.postgresAgents.stepService', { name, service: step.name })
  }
  return L(step !== undefined && Object.hasOwn(STEP_KEYS, step.kind) ? STEP_KEYS[step.kind] : 'ui.postgresAgents.writing', { name })
}

// What the line over the field says of one reply, and how it reads.
function said(r: AgentReplyView, name: string): { text: string; tone: 'wait' | 'work' | 'fail' } | undefined {
  // It may have nothing to add: nobody asked it. Nor is there a name yet, while the AI chooses among several.
  const choosing = r.picked === 'choosing'
  if (r.picked && (r.status === 'pending' || r.status === 'running')) {
    return { text: choosing ? L('ui.channelAnswers.choosing') : L('ui.channelAnswers.considering', { name }), tone: r.status === 'pending' ? 'wait' : 'work' }
  }
  if (r.status === 'pending') return { text: L('ui.postgresAgents.queued', { name }), tone: 'wait' }
  if (r.status === 'running') return { text: doing(name, r.step), tone: 'work' }
  if (r.picked && r.status === 'refused') {
    return undefined
  }
  if (r.status === 'refused') return { text: L('ui.postgresAgents.cancelled', { name }), tone: 'fail' }
  // None was fit for it, or what came back named none: an @ settles it.
  if (choosing && r.status === 'failed' && (r.reason === 'empty' || r.reason === 'incomplete' || r.reason === 'interrupted')) {
    return { text: L('ui.channelAnswers.notChosen'), tone: 'fail' }
  }
  if (r.status === 'failed' && r.reason && r.reason !== 'revoked') return { text: L(FAILURE_KEYS[r.reason], { name: choosing ? L('ui.channelAnswers.chooser') : name }), tone: 'fail' }
  return undefined
}

// Over the field: replies in progress and what the person can do with the latest request. An agent's DM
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
  // What keeps a lead, or the AI's choice, from answering goes with that choice.
  const answering = useStore((s) => {
    const c = s.conversations.find((x) => x.id === conversationId)
    return `${c?.answers ?? ''} ${c?.lead ?? ''}`
  })
  const enabled = !!access && !pair && hasAgents
  useEffect(() => {
    if (enabled) loadAgentReplies(conversationId)
  }, [conversationId, enabled, archived, answering])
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

function canAttempt(r: AgentReplyView): boolean {
  if (r.attemptUnavailable) return false
  if (r.status === 'done') return !!r.truncated && serves('continueAgentReply')
  return (r.status === 'cancelled' || (r.status === 'failed' && r.reason !== 'revoked')) && serves('retryAgentReply')
}

// While the AI chooses, the reply holds one of those it may choose: the name says nothing yet.
function stopped(reply: AgentReplyView, name: string): string {
  return reply.picked === 'choosing' ? L('ui.channelAnswers.stopped') : L('ui.postgresAgents.stopped', { name })
}

function directionsFor(reply: AgentReplyView, name: string): string {
  return reply.picked === 'choosing' ? L('ui.channelAnswers.retryNote') : L('ui.postgresAgents.retryNote', { name })
}

// Keyed by attempt: a draft or a late acknowledgement never belongs to a replacement reply.
function ReplyAttempt({ reply, name }: { reply: AgentReplyView; name: string }): ReactNode {
  const [state, setState] = useState<'ready' | 'editing' | 'sending' | 'closed'>('ready')
  const [note, setNote] = useState('')
  const submitted = useRef(false)
  const description = useId()
  if (state === 'closed') return null
  const resume = reply.status === 'done'
  const label = resume ? L('ui.conversation.continue') : L('ui.conversation.tryAgain')
  const text = resume ? L('ui.postgresAgents.truncated', { name })
    : reply.status === 'cancelled' ? stopped(reply, name)
    : said(reply, name)?.text ?? `${name} · ${L('ui.conversation.failed3')}`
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
        setState('closed')
        // The server can acknowledge a replay after the original status event was lost.
        loadAgentReplies(reply.conversationId)
      },
      (e: unknown) => {
        submitted.current = false
        loadAgentReplies(reply.conversationId)
        setState((current) => current === 'closed' ? current : 'ready')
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
        <button className="icon-btn icon-btn--sm" aria-label={L('ui.postgresAgents.dismiss')} title={L('ui.postgresAgents.dismiss')} onClick={() => setState('closed')}>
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
  const [closed, setClosed] = useState<string | null>(null)
  // Stops asked of the server and not yet answered: the button waits, and the line stays until the server's news.
  const [stopping, setStopping] = useState<ReadonlySet<string>>(new Set())
  const canStop = serves('cancelAgentReply')
  const stop = (id: string): void => {
    setStopping((s) => new Set(s).add(id))
    call('cancelAgentReply', { id })
      .catch((e: unknown) => toast(message(e)))
      .finally(() =>
        setStopping((s) => {
          const next = new Set(s)
          next.delete(id)
          return next
        })
      )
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
  const open = replies.filter((r) => r.status === 'pending' || r.status === 'running')
  // A lead still reading takes no one's place: it may end without a word, and what was asked before it keeps its line.
  const last = replies.find((r) => r.reading === undefined)
  // One message may have called several agents. The server returns the latest attempt for each.
  const attempts = replies.filter((r) => r.requestId === last?.requestId && canAttempt(r) && !names.find((a) => a.id === r.agentId)?.archived)
  const ended = last && last.id !== closed && !attempts.includes(last) && (last.status === 'failed' || last.status === 'refused') ? last : undefined
  const lines = [...open, ...(ended ? [ended] : [])].flatMap((r) => {
    const s = said(r, nameOf(r))
    return s ? [{ id: r.id, ...s }] : []
  })
  const status = lines.length > 0 && (
    <div className="agent-status" role="status" aria-live="polite">
      {lines.map((l) => (
        <div key={l.id} className={`agent-status__line is-${l.tone}`}>
          {l.tone === 'work' ? <span className="agent-status__dots" aria-hidden /> : <Icon name={l.tone === 'fail' ? 'stop' : 'clock'} size={13} />}
          <span className="grow">{l.text}</span>
          {l.tone !== 'fail' && canStop && (
            <button
              className="icon-btn icon-btn--sm"
              aria-label={L('ui.postgresAgents.cancelReply')}
              title={L('ui.postgresAgents.cancelReply')}
              disabled={stopping.has(l.id)}
              onClick={() => stop(l.id)}
            >
              <Icon name="stop" size={12} />
            </button>
          )}
          {l.tone === 'fail' && (
            <button className="icon-btn icon-btn--sm" aria-label={L('ui.postgresAgents.dismiss')} title={L('ui.postgresAgents.dismiss')} onClick={() => setClosed(l.id)}>
              <Icon name="x" size={12} />
            </button>
          )}
        </div>
      ))}
    </div>
  )
  return (
    <>
      {attempts.map((r) => <ReplyAttempt key={r.id} reply={r} name={nameOf(r)} />)}
      {status}
    </>
  )
}
