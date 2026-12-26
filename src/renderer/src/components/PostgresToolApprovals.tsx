// What an agent's answer proposed on PostgreSQL (src/core/postgres/tool-approvals.ts), over the field of the
// conversation it was asked in: only to whoever asked, since only their own replies reach their pages. Each pending
// proposal is a card with what it would do and two buttons; the server decides (decideApproval) and checks everything
// again, and the card says what it heard: done (with the new channel, or where a to-do, a routine, a wiki page or a document went),
// refused, expired, not run or failed; a memory, a wiki page and a document show whole, as they would be kept, and a change to a page
// as the lines that go and those that come in; a call to a connected service also running, or with a result nobody knows. Read from the replies
// the server keeps, so a reload or a restart shows the same.
//
// They may change its words first (ProposalEditor.tsx): the card then reads as it would run, and only from there can it
// be approved, with those words.
import { useEffect, useReducer, useRef, useState, type ReactNode } from 'react'
import { L, locale } from '../../../shared/lang'
import { previewOf, typedIn, typedOver, withWords } from '../../../shared/proposal-edits'
import type { EditableProposal, ProposalTexts } from '../../../shared/proposal-edits'
import type { ToolProposalView } from '../../../shared/tool-approvals'
import type { AgentReplyView } from '../../../shared/agents'
import { describeSchedule } from '../../../shared/types'
import type { Inbox } from '../../../shared/types'
import { loadAgentReplies, useProposalsSaid } from '../postgres-agents'
import { dropProposalDraft, keepProposalDraft, proposalDraft } from '../proposal-drafts'
import type { ProposalDraft } from '../proposal-drafts'
import { serves, serverTimeZone } from '../served'
import { agentById, decideApproval, navigate, useStore } from '../store'
import { ProposalEditor } from './ProposalEditor'
import { ProposedDocument } from './ProposedDocument'
import { ProposedPage } from './ProposedPage'
import type { OwnWords, ProposalEditorProps } from './ProposalEditor'
import { ScrolledText } from './ScrolledText'
import { Icon } from './ui'

const STATUS_KEYS: Record<ToolProposalView['status'], { key: string; tone: 'wait' | 'ok' | 'error' | 'muted' }> = {
  pending: { key: 'ui.conversation.waitingForYou', tone: 'wait' },
  done: { key: 'ui.conversation.completed', tone: 'ok' },
  refused: { key: 'ui.conversation.refused2', tone: 'error' },
  expired: { key: 'ui.conversation.expired', tone: 'muted' },
  revoked: { key: 'ui.conversation.approvedDidntRun', tone: 'muted' },
  failed: { key: 'ui.conversation.failed3', tone: 'error' },
  running: { key: 'ui.toolApprovals.badgeRunning', tone: 'wait' },
  changed: { key: 'ui.conversation.approvedDidntRun', tone: 'muted' },
  unknown: { key: 'ui.toolApprovals.badgeUnknown', tone: 'error' },
  reconnected: { key: 'ui.toolApprovals.badgeNotSent', tone: 'muted' },
  blocked: { key: 'ui.toolApprovals.badgeNotSent', tone: 'muted' }
}

// What the card says once it is decided, by what it would do.
const CHANNEL_KEYS: Partial<Record<ToolProposalView['status'], string>> = {
  done: 'ui.toolApprovals.done',
  refused: 'ui.toolApprovals.refused',
  expired: 'ui.toolApprovals.expired',
  revoked: 'ui.toolApprovals.revoked',
  failed: 'ui.toolApprovals.failed'
}
const TASK_KEYS: Partial<Record<ToolProposalView['status'], string>> = {
  ...CHANNEL_KEYS,
  done: 'ui.toolApprovals.taskDone',
  failed: 'ui.toolApprovals.taskFailed'
}
const MEMORY_KEYS: Partial<Record<ToolProposalView['status'], string>> = {
  done: 'ui.toolApprovals.memoryDone',
  expired: 'ui.toolApprovals.memoryExpired',
  failed: 'ui.toolApprovals.memoryFailed',
  refused: 'ui.toolApprovals.memoryRefused',
  revoked: 'ui.toolApprovals.memoryRevoked'
}
const ROUTINE_KEYS: Partial<Record<ToolProposalView['status'], string>> = {
  ...CHANNEL_KEYS,
  done: 'ui.toolApprovals.routineDone',
  failed: 'ui.toolApprovals.routineFailed'
}
const PAGE_KEYS: Partial<Record<ToolProposalView['status'], string>> = {
  done: 'ui.toolApprovals.pageDone',
  expired: 'ui.toolApprovals.pageExpired',
  failed: 'ui.toolApprovals.pageFailed',
  refused: 'ui.toolApprovals.pageRefused',
  revoked: 'ui.toolApprovals.pageRevoked'
}
const PAGE_EDIT_KEYS: Partial<Record<ToolProposalView['status'], string>> = {
  ...PAGE_KEYS,
  changed: 'ui.toolApprovals.pageChanged',
  failed: 'ui.toolApprovals.pageEditFailed'
}
const DOCUMENT_KEYS: Partial<Record<ToolProposalView['status'], string>> = {
  ...PAGE_KEYS,
  changed: 'ui.toolApprovals.documentChanged',
  done: 'ui.toolApprovals.documentDone',
  failed: 'ui.toolApprovals.documentFailed'
}
const SERVICE_KEYS: Partial<Record<ToolProposalView['status'], string>> = {
  done: 'ui.toolApprovals.serviceDone',
  refused: 'ui.toolApprovals.serviceRefused',
  expired: 'ui.toolApprovals.serviceExpired',
  revoked: 'ui.toolApprovals.serviceRevoked',
  failed: 'ui.toolApprovals.serviceFailed',
  running: 'ui.toolApprovals.serviceRunning',
  changed: 'ui.toolApprovals.serviceChanged',
  unknown: 'ui.toolApprovals.serviceUnknown',
  reconnected: 'ui.toolApprovals.serviceReconnected',
  blocked: 'ui.toolApprovals.serviceBlocked'
}

const KEYS: Record<ToolProposalView['tool'], Partial<Record<ToolProposalView['status'], string>>> = { create_channel: CHANNEL_KEYS, create_document: DOCUMENT_KEYS, create_routine: ROUTINE_KEYS, create_task: TASK_KEYS, create_wiki_page: PAGE_KEYS, edit_wiki_page: PAGE_EDIT_KEYS, remember: MEMORY_KEYS, service_propose: SERVICE_KEYS }

// How it ended, in words. A document in a folder that asks for approval is there, but isn't official yet.
const endKey = (proposal: ToolProposalView, ended: ToolProposalView['status']): string | undefined =>
  proposal.tool === 'create_document' && proposal.waits === true && ended === 'done' ? 'ui.toolApprovals.documentDoneWaits' : KEYS[proposal.tool][ended]

// A to-do whole, as the board would keep it.
function ProposedTask({ agent, proposal }: { agent?: string; proposal: Extract<ToolProposalView, { tool: 'create_task' }> }): ReactNode {
  const { byAgent, due, notes, title } = proposal
  return (
    <>
      <h3 className="approval__title" tabIndex={-1}>
        {L('ui.toolApprovals.addTask')} <strong>{title}</strong>
      </h3>
      {notes !== undefined && (
        <ScrolledText label={L('ui.toolApprovals.taskNotes')} text={notes} />
      )}
      {due !== undefined && <p className="approval__why">{L('ui.toolApprovals.taskDue', { day: new Date(`${due}T00:00:00Z`).toLocaleDateString(locale(), { dateStyle: 'full', timeZone: 'UTC' }) })}</p>}
      <p className="approval__why">{byAgent ? L('ui.toolApprovals.taskByAgent', { agent: agent ?? L('ui.pages.agent') }) : L('ui.toolApprovals.taskUnassigned')}</p>
      {proposal.status === 'pending' && <p className="approval__why">{L('ui.toolApprovals.taskOnlyYou')}</p>}
    </>
  )
}

// A routine whole, as it would run. The server keeps the times by its own clock, so the card names it.
function ProposedRoutine({ agent, proposal }: { agent?: string; proposal: Extract<ToolProposalView, { tool: 'create_routine' }> }): ReactNode {
  const { name, prompt, schedule, status } = proposal
  return (
    <>
      <h3 className="approval__title" tabIndex={-1}>
        {L('ui.toolApprovals.addRoutine')} <strong>{name}</strong>
      </h3>
      <p className="approval__why">{L('ui.toolApprovals.routineWhen', { when: describeSchedule(schedule), zone: serverTimeZone() ?? 'UTC' })}</p>
      <ScrolledText label={L('ui.toolApprovals.routineRequest')} text={prompt} />
      {agent !== undefined && <p className="approval__why">{L('ui.toolApprovals.routineHere', { agent })}</p>}
      {status === 'pending' && <p className="approval__why">{L('ui.toolApprovals.routineOnlyYou')}</p>}
    </>
  )
}

// What was read before a service's call that may have shaped it, in one sentence, whatever it was: while it waits, with
// what to check, and once decided, as what happened.
function cameBefore({ ranCode, readOutside, status }: { ranCode?: true; readOutside?: true; status: ToolProposalView['status'] }): string | undefined {
  const waits = status === 'pending'
  if (ranCode && readOutside) {
    return waits ? 'ui.toolApprovals.serviceAfterBoth' : 'ui.toolApprovals.serviceCameAfterBoth'
  }
  if (ranCode) {
    return waits ? 'ui.toolApprovals.serviceAfterCode' : 'ui.toolApprovals.serviceCameAfterCode'
  }
  if (readOutside) {
    return waits ? 'ui.toolApprovals.serviceAfterReading' : 'ui.toolApprovals.serviceCameAfterReading'
  }
  return undefined
}

// What it would do. A service's call shows whole, exactly as it goes: the person approves these words and no others.
function Proposed({ agent, proposal }: { agent?: string; proposal: ToolProposalView }): ReactNode {
  if (proposal.tool === 'create_task') {
    return <ProposedTask agent={agent} proposal={proposal} />
  }
  if (proposal.tool === 'remember') {
    return (
      <>
        <h3 className="approval__title" tabIndex={-1}>
          {L('ui.toolApprovals.remember', { agent: agent ?? L('ui.pages.agent') })}
        </h3>
        <ScrolledText label={L('ui.toolApprovals.memoryWords')} text={proposal.text} />
        {proposal.status === 'pending' && <p className="approval__why">{L('ui.toolApprovals.memoryHere')}</p>}
      </>
    )
  }
  if (proposal.tool === 'create_routine') {
    return <ProposedRoutine agent={agent} proposal={proposal} />
  }
  if (proposal.tool === 'create_wiki_page' || proposal.tool === 'edit_wiki_page') {
    return <ProposedPage proposal={proposal} />
  }
  if (proposal.tool === 'create_document') {
    return <ProposedDocument proposal={proposal} />
  }
  if (proposal.tool === 'service_propose') {
    const before = cameBefore(proposal)
    return (
      <>
        <h3 className="approval__title" tabIndex={-1}>
          {L('ui.toolApprovals.runInService', { service: proposal.service })}
        </h3>
        {proposal.status === 'pending' && <p className="approval__why">{L('ui.toolApprovals.serviceExactly')}</p>}
        {before !== undefined && <p className="approval__why">{L(before)}</p>}
        <div className="approval__call">
          <code>{proposal.call}</code>
          <pre className="approval__sent" role="region" aria-label={L('ui.toolApprovals.serviceArguments')}>{proposal.arguments}</pre>
        </div>
      </>
    )
  }
  return (
    <>
      <h3 className="approval__title" tabIndex={-1}>
        {L('ui.toolApprovals.createClosedChannel')} <strong>#{proposal.channelName}</strong>
      </h3>
      {proposal.channelTopic !== undefined && <p className="approval__why">{L('ui.toolApprovals.topic', { topic: proposal.channelTopic })}</p>}
      <p className="approval__why">{L('ui.toolApprovals.onlyYou')}</p>
    </>
  )
}

const TITLE = '.approval__title'
const focusOn = (card: HTMLElement | null, what: string): void => {
  card?.querySelector<HTMLElement>(what)?.focus()
}

// What someone wrote on a card, kept by proposal: it's still there when they leave the conversation and come back, or
// when the page reloads by itself.
function useDraft(id: string): [ProposalDraft, (next: ProposalDraft) => void] {
  const [draft, setDraft] = useState<ProposalDraft>(() => proposalDraft(id))
  const keep = (next: ProposalDraft): void => {
    keepProposalDraft(id, next)
    setDraft(next)
  }
  return [draft, keep]
}

interface Editing {
  editable: EditableProposal
  own: OwnWords | undefined
  // What the fields start from.
  started: ProposalTexts
  typed: ProposalTexts | undefined
}

// What may change now, with what they wrote there: nothing once it is decided, or on a server that doesn't take it.
function editingOf(proposal: ToolProposalView, { typed, words }: ProposalDraft): Editing | undefined {
  const editable = proposal.status === 'pending' ? proposal.editable : undefined
  if (!editable) {
    return undefined
  }
  const next = words && withWords(editable, words)
  const own = next && Object.keys(next.texts).length > 0 ? next : undefined
  return { editable, own, started: typedIn(own?.proposal ?? editable), typed: typed && typedOver(editable, typed) }
}

// The fields in place of the card. Where a call goes stays in sight, and is not theirs to change here.
function EditedProposal({ proposal, ...editor }: ProposalEditorProps & { proposal: ToolProposalView }): ReactNode {
  return (
    <>
      {proposal.tool === 'service_propose' && (
        <h3 className="approval__title">
          {L('ui.toolApprovals.runInService', { service: proposal.service })} <code>{proposal.call}</code>
        </h3>
      )}
      <ProposalEditor {...editor} />
    </>
  )
}

// What it would do, in the words they put in place of the agent's once they did.
function Reading({ agent, asking, onUndo, own, proposal }: { agent?: string; asking: boolean; onUndo: () => void; own: OwnWords | undefined; proposal: ToolProposalView }): ReactNode {
  return (
    <>
      <Proposed agent={agent} proposal={own ? previewOf(proposal, own.proposal) : proposal} />
      {own && (
        <p className="approval__why approval__edited">
          {L('ui.toolApprovals.editedNow')}{' '}
          <button type="button" className="link" disabled={asking} onClick={onUndo}>
            {L('ui.toolApprovals.undoEdit')}
          </button>
        </p>
      )}
      {proposal.status !== 'pending' && proposal.edited && <p className="approval__why approval__edited">{L('ui.toolApprovals.editedThen')}</p>}
    </>
  )
}

function Decision({ asking, onDecide, onEdit, unconfirmed }: { asking: boolean; onDecide: (how: 'approved' | 'refused') => void; onEdit: (() => void) | undefined; unconfirmed: boolean }): ReactNode {
  return (
    <div className="approval__actions">
      <button className="btn btn--primary approval__approve" disabled={asking} onClick={() => onDecide('approved')}>
        {asking ? L('ui.conversation.submitting') : L('ui.conversation.approve')}
      </button>
      {onEdit && (
        <button type="button" className="btn approval__edit" disabled={asking} onClick={onEdit}>
          {L('ui.toolApprovals.edit')}
        </button>
      )}
      <button className="btn approval__refuse-btn" disabled={asking} onClick={() => onDecide('refused')}>
        {L('ui.conversation.refuse')}
      </button>
      {unconfirmed && <span className="approval__unconfirmed">{L('ui.conversation.couldntConfirmTheDecision')}</span>}
    </div>
  )
}

// Where what it made is now, for whoever may open that page.
function WhereItWent({ proposal }: { proposal: ToolProposalView }): ReactNode {
  return (
    <>
      {proposal.tool === 'create_channel' && proposal.channelId && (
        <>
          {' '}
          <button className="link" onClick={() => navigate({ kind: 'conversation', id: proposal.channelId! })}>
            {L('ui.toolApprovals.open', { name: proposal.channelName })}
          </button>
        </>
      )}
      {proposal.tool === 'create_task' && serves('tasks') && (
        <>
          {' '}
          <button
            type="button"
            className="link"
            onClick={() => {
              navigate({ kind: 'board' })
            }}
          >
            {L('ui.toolApprovals.openBoard')}
          </button>
        </>
      )}
      {proposal.tool === 'create_routine' && serves('listRoutines') && (
        <>
          {' '}
          <button
            type="button"
            className="link"
            onClick={() => {
              navigate({ kind: 'routines' })
            }}
          >
            {L('ui.toolApprovals.openRoutines')}
          </button>
        </>
      )}
      {(proposal.tool === 'create_wiki_page' || proposal.tool === 'edit_wiki_page') && serves('wiki') && (
        <>
          {' '}
          <button
            type="button"
            className="link"
            onClick={() => {
              navigate({ kind: 'wiki', title: proposal.title })
            }}
          >
            {L('ui.toolApprovals.openPage')}
          </button>
        </>
      )}
      {proposal.tool === 'create_document' && proposal.folderId !== undefined && serves('docs') && (
        <>
          {' '}
          <button
            type="button"
            className="link"
            onClick={() => {
              navigate({ folder: proposal.folderId, kind: 'documents' })
            }}
          >
            {L('ui.toolApprovals.openFolder')}
          </button>
        </>
      )}
      {proposal.tool === 'remember' && serves('agentMemories') && (
        <>
          {' '}
          <button
            type="button"
            className="link"
            onClick={() => {
              navigate({ kind: 'memory' })
            }}
          >
            {L('ui.toolApprovals.openMemory')}
          </button>
        </>
      )}
    </>
  )
}

// How many decisions were sent from this page: only the last one takes the keyboard along.
let sent = 0

export function ToolProposalCard({ agentId, onDecide, proposal }: { agentId: string; onDecide?: () => void; proposal: ToolProposalView }): ReactNode {
  const agent = useStore((s) => agentById(s, agentId))
  const [asking, setAsking] = useState(false)
  const [unconfirmed, setUnconfirmed] = useState(false)
  const [draft, keep] = useDraft(proposal.id)
  const { words } = draft
  const editing = editingOf(proposal, draft)
  const own = editing?.own
  const open = editing?.typed !== undefined
  const card = useRef<HTMLDivElement>(null)
  const wasOpen = useRef(open)
  // Into the fields and out of them, a keyboard or a screen reader goes on from there. Never on arriving: the
  // conversation has its own field.
  useEffect(() => {
    if (wasOpen.current !== open) {
      focusOn(card.current, open ? 'form input, form textarea' : TITLE)
    }
    wasOpen.current = open
  }, [open])
  const ended = proposal.status === 'pending' ? undefined : proposal.status
  // This card's, while its end is awaited.
  const mine = useRef<number>(undefined)
  // The buttons go once it is decided, and the keyboard's place with them: it goes on from the title. Whoever went on
  // to something else meanwhile, another card too, stays there.
  useEffect(() => {
    if (ended && mine.current === sent && (document.activeElement ?? document.body) === document.body) {
      focusOn(card.current, TITLE)
    }
    mine.current = undefined
  }, [ended])
  const decide = (how: 'approved' | 'refused'): void => {
    if (asking) return
    setAsking(true)
    setUnconfirmed(false)
    sent += 1
    mine.current = sent
    onDecide?.()
    void decideApproval(proposal.id, how, undefined, undefined, undefined, how === 'approved' ? own?.texts : undefined).then((ok) => {
      setAsking(false)
      setUnconfirmed(!ok)
      if (ok) {
        dropProposalDraft(proposal.id)
      } else {
        mine.current = undefined
      }
    })
  }
  const status = STATUS_KEYS[proposal.status]
  return (
    <div className={`approval approval--${proposal.state} ${status.tone === 'error' ? 'approval--error' : ''} ${proposal.result === 'not_run' ? 'approval--not-run' : ''}`} data-proposal={proposal.id} ref={card}>
      <div className="approval__head">
        <span className="approval__badge">
          <Icon name="shield" size={13} />
          {L(status.key)}
        </span>
        {agent && <span className="approval__who">{agent.name}</span>}
      </div>
      {editing?.typed ? (
        <EditedProposal
          editable={editing.editable}
          proposal={proposal}
          started={editing.started}
          typed={editing.typed}
          onCancel={() => {
            keep({ words })
          }}
          onType={(next) => {
            keep({ typed: next, words })
          }}
          onUse={(next) => {
            setUnconfirmed(false)
            keep({ words: next?.texts })
          }}
        />
      ) : (
        <>
          <Reading
            agent={agent?.name}
            asking={asking}
            own={own}
            proposal={proposal}
            onUndo={() => {
              keep({})
              focusOn(card.current, TITLE)
            }}
          />
          {!ended && (
            <Decision
              asking={asking}
              unconfirmed={unconfirmed}
              onDecide={decide}
              onEdit={
                editing &&
                (() => {
                  keep({ typed: editing.started, words })
                })
              }
            />
          )}
        </>
      )}
      {/* Here from the start: a screen reader says what changes in it. */}
      <div className="approval__decided" role="status">
        {ended && L(endKey(proposal, ended) ?? status.key)}
        {ended === 'done' && <WhereItWent proposal={proposal} />}
      </div>
    </div>
  )
}

// The proposals whose cards don't come back while the page is open, by conversation: those this person closed, and those
// that gave way to a newer one on the list (isOver). That one may leave it, with the message that asked for it or with
// its file, and the one before is the first again.
const pastCards = new Map<string, ReadonlySet<string>>()

// A proposal and the conversation it was made in, from its reply or from what waits "For you".
type Made = Pick<AgentReplyView, 'conversationId' | 'proposal'>

const isPast = ({ conversationId, proposal }: Made): boolean => proposal !== undefined && pastCards.get(conversationId)?.has(proposal.id) === true

const stillWaits = ({ proposal }: Pick<Made, 'proposal'>): boolean => proposal?.status === 'pending'

// A call still running has yet to say how it went.
const hasEnded = ({ proposal }: Pick<Made, 'proposal'>): boolean => proposal !== undefined && proposal.status !== 'pending' && proposal.status !== 'running'

const closeCard = ({ conversationId, proposal }: Made): void => {
  if (proposal) {
    pastCards.set(conversationId, new Set([...(pastCards.get(conversationId) ?? []), proposal.id]))
  }
}

// Those this person decided on this page, by conversation, each with when the newest one on the list was asked for as it
// ended: they are told how it ended whatever else is on the list. Marked as they press, since the news of the end may
// come before the answer to it.
const decidedCards = new Map<string, ReadonlyMap<string, number | undefined>>()

const decidedOf = ({ conversationId }: Pick<Made, 'conversationId'>): ReadonlyMap<string, number | undefined> => decidedCards.get(conversationId) ?? new Map<string, number | undefined>()

const markDecided = (reply: Made): void => {
  if (reply.proposal) {
    decidedCards.set(reply.conversationId, new Map([...decidedOf(reply), [reply.proposal.id, undefined]]))
  }
}

const askedAt = ({ proposal }: AgentReplyView): number => proposal?.createdAt ?? 0

// Of a list of those with a proposal, newest first: whether this one's card is over. The newest one's is there until they
// close it. That of an older one they decided too, or until another that was asked for after it ended has ended as well.
function isOver(reply: AgentReplyView, at: number, listed: AgentReplyView[]): boolean {
  if (isPast(reply)) {
    return true
  }
  if (at === 0 || !hasEnded(reply)) {
    return false
  }
  const decided = decidedOf(reply)
  const id = reply.proposal?.id ?? ''
  const newestThen = decided.get(id)
  return !decided.has(id) || (newestThen !== undefined && listed.some((r) => hasEnded(r) && askedAt(r) > newestThen))
}

// With each list, newest first. Only what is still on it is remembered.
function leaveBehind(replies: AgentReplyView[]): void {
  const [latest] = replies
  // Not read yet, or being read again.
  if (!latest) {
    return
  }
  const listed = replies.filter((r) => r.proposal)
  const past = listed.filter(isOver)
  const newest = Math.max(...listed.map(askedAt))
  const decided = decidedOf(latest)
  const kept = listed.flatMap((r): [string, number | undefined][] => {
    const id = r.proposal?.id ?? ''
    return decided.has(id) && !past.includes(r) ? [[id, decided.get(id) ?? (hasEnded(r) ? newest : undefined)]] : []
  })
  pastCards.set(latest.conversationId, new Set(past.flatMap((r) => r.proposal?.id ?? [])))
  decidedCards.set(latest.conversationId, new Map(kept))
}

// A card, with the button that closes it once it has ended.
function ClosableCard({ agentId, onClose, onDecide, proposal }: { agentId: string; onClose: () => void; onDecide: () => void; proposal: ToolProposalView }): ReactNode {
  return (
    <>
      <ToolProposalCard agentId={agentId} proposal={proposal} onDecide={onDecide} />
      {hasEnded({ proposal }) && (
        <button type="button" className="icon-btn icon-btn--sm tool-proposals__close" aria-label={L('ui.postgresAgents.dismiss')} title={L('ui.postgresAgents.dismiss')} onClick={onClose}>
          <Icon name="x" size={12} />
        </button>
      )}
    </>
  )
}

// Over the field, oldest first: this person's pending proposals here, those they decided on this page and the last one
// that ended, until they close it.
export function ToolProposals({ replies }: { replies: AgentReplyView[] }): ReactNode {
  const [, drawAgain] = useReducer((times: number) => times + 1, 0)
  useEffect(() => {
    leaveBehind(replies)
  }, [replies])
  // Decided, here or on another device, or out of time: what was written there and not used goes.
  useEffect(() => {
    for (const { proposal } of replies) {
      if (proposal && proposal.status !== 'pending') {
        dropProposalDraft(proposal.id)
      }
    }
  }, [replies])
  if (!serves('decideApproval')) return null
  const shown = replies
    .filter((r) => r.proposal)
    .filter((r, at, listed) => stillWaits(r) || ((at === 0 || decidedOf(r).has(r.proposal!.id)) && !isOver(r, at, listed)))
    .reverse()
  if (!shown.length) return null
  return (
    <div className="tool-proposals tool-proposals--stack" role="region" aria-label={L('ui.toolApprovals.region')}>
      {shown.map((r) => (
        <div key={r.proposal!.id} className={`tool-proposals__item ${shown.length > 1 && !stillWaits(r) ? 'tool-proposals__item--told' : ''}`}>
          <ClosableCard
            agentId={r.agentId}
            proposal={r.proposal!}
            onClose={() => {
              closeCard(r)
              drawAgain()
            }}
            onDecide={() => {
              markDecided(r)
            }}
          />
        </div>
      ))}
    </div>
  )
}

type Waiting = NonNullable<Inbox['toolProposals']>[number]

const byAsked = ({ proposal: a }: Waiting, { proposal: b }: Waiting): number => a.createdAt - b.createdAt || (a.id < b.id ? -1 : 1)

// "For you" (Pages.tsx): the proposals that wait and, among them, each in its place, those this person decided since they
// came to the page, until they close them or leave it. All of them: that page scrolls, so none has to give way to another
// as over the field (isOver). They count as decided and as closed in the conversation too. Only which ones is kept here.
// What a card says is what the server last said of it, so it goes with the message that asked for it, and once they no
// longer read the conversation or see the agent.
export function useProposalsForYou(waiting: readonly Waiting[]): { close: (item: Waiting) => void; decide: (item: Waiting) => void; shown: readonly Waiting[]; waits: number } {
  const [decided, setDecided] = useState<readonly { agentId: string; conversationId: string; id: string }[]>([])
  const readable = useStore((s) => decided.filter(({ agentId, conversationId }) => agentById(s, agentId) !== undefined && s.conversations.some((c) => c.id === conversationId)))
  const said = useProposalsSaid(readable)
  // Its words are at hand before the list of what waits comes without it, which may be before the news of its end.
  const unread = [...new Set(readable.flatMap(({ conversationId, id }) => (said.has(id) ? [] : [conversationId])))].join(' ')
  useEffect(() => {
    for (const id of unread.split(' ').filter(Boolean)) {
      loadAgentReplies(id)
    }
  }, [unread])
  const told = readable.flatMap(({ agentId, conversationId, id }): Waiting[] => {
    const proposal = said.get(id)
    return proposal ? [{ agentId, conversationId, proposal }] : []
  })
  // The list may still bring one they closed as soon as it ended.
  const shown = [...waiting.filter((item) => !said.has(item.proposal.id) && !isPast(item)), ...told].toSorted(byAsked)
  return {
    close: (item) => {
      closeCard(item)
      setDecided((before) => before.filter(({ id }) => id !== item.proposal.id))
    },
    decide: (item) => {
      const { agentId, conversationId, proposal } = item
      markDecided(item)
      setDecided((before) => [...before.filter(({ id }) => id !== proposal.id), { agentId, conversationId, id: proposal.id }])
    },
    shown,
    waits: shown.filter(stillWaits).length
  }
}

export function ProposalForYou({ item, onClose, onDecide }: { item: Waiting; onClose: (item: Waiting) => void; onDecide: (item: Waiting) => void }): ReactNode {
  return (
    <div className="tool-proposals__item">
      <ClosableCard
        agentId={item.agentId}
        proposal={item.proposal}
        onClose={() => {
          onClose(item)
        }}
        onDecide={() => {
          onDecide(item)
        }}
      />
    </div>
  )
}
