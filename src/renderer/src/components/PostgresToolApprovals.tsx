// What an agent's answer proposed on PostgreSQL (src/core/postgres/tool-approvals.ts), over the field of the
// conversation it was asked in: only to whoever asked, since only their own replies reach their pages. Each pending
// proposal is a card with what it would do and two buttons; the server decides (decideApproval) and checks everything
// again, and the card says what it heard: done (with the new channel), refused, expired, not run or failed. Read
// from the replies the server keeps, so a reload or a restart shows the same.
import { useEffect, useState, type ReactNode } from 'react'
import { L } from '../../../shared/lang'
import type { ToolProposalView } from '../../../shared/tool-approvals'
import { loadAgentReplies, useAgentAccess, useAgentReplies } from '../postgres-agents'
import { serves } from '../served'
import { agentById, decideApproval, navigate, useStore } from '../store'
import { Icon } from './ui'

const STATUS_KEYS: Record<ToolProposalView['status'], { key: string; tone: 'wait' | 'ok' | 'error' | 'muted' }> = {
  pending: { key: 'ui.conversation.waitingForYou', tone: 'wait' },
  done: { key: 'ui.conversation.completed', tone: 'ok' },
  refused: { key: 'ui.conversation.refused2', tone: 'error' },
  expired: { key: 'ui.conversation.expired', tone: 'muted' },
  revoked: { key: 'ui.conversation.approvedDidntRun', tone: 'muted' },
  failed: { key: 'ui.conversation.failed3', tone: 'error' }
}

const ENDED_KEYS: Record<Exclude<ToolProposalView['status'], 'pending'>, string> = {
  done: 'ui.toolApprovals.done',
  refused: 'ui.toolApprovals.refused',
  expired: 'ui.toolApprovals.expired',
  revoked: 'ui.toolApprovals.revoked',
  failed: 'ui.toolApprovals.failed'
}

export function ToolProposalCard({ proposal, agentId }: { proposal: ToolProposalView; agentId: string }): ReactNode {
  const agent = useStore((s) => agentById(s, agentId))
  const [asking, setAsking] = useState(false)
  const [unconfirmed, setUnconfirmed] = useState(false)
  const decide = (how: 'approved' | 'refused'): void => {
    if (asking) return
    setAsking(true)
    setUnconfirmed(false)
    void decideApproval(proposal.id, how).then((ok) => {
      setAsking(false)
      setUnconfirmed(!ok)
    })
  }
  const status = STATUS_KEYS[proposal.status]
  const ended = proposal.status === 'pending' ? undefined : proposal.status
  return (
    <div className={`approval approval--${proposal.state} ${status.tone === 'error' ? 'approval--error' : ''} ${proposal.result === 'not_run' ? 'approval--not-run' : ''}`} data-proposal={proposal.id}>
      <div className="approval__head">
        <span className="approval__badge">
          <Icon name="shield" size={13} />
          {L(status.key)}
        </span>
        {agent && <span className="approval__who">{agent.name}</span>}
      </div>
      <h3 className="approval__title" tabIndex={-1}>
        {L('ui.toolApprovals.createClosedChannel')} <strong>#{proposal.channelName}</strong>
      </h3>
      <p className="approval__why">{L('ui.toolApprovals.onlyYou')}</p>
      {!ended ? (
        <div className="approval__actions">
          <button className="btn btn--primary approval__approve" disabled={asking} onClick={() => decide('approved')}>
            {asking ? L('ui.conversation.submitting') : L('ui.conversation.approve')}
          </button>
          <button className="btn approval__refuse-btn" disabled={asking} onClick={() => decide('refused')}>
            {L('ui.conversation.refuse')}
          </button>
          {unconfirmed && <span className="approval__unconfirmed">{L('ui.conversation.couldntConfirmTheDecision')}</span>}
        </div>
      ) : (
        <div className="approval__decided">
          {L(ENDED_KEYS[ended])}
          {proposal.channelId && (
            <>
              {' '}
              <button className="link" onClick={() => navigate({ kind: 'conversation', id: proposal.channelId! })}>
                {L('ui.toolApprovals.open', { name: proposal.channelName })}
              </button>
            </>
          )}
        </div>
      )}
    </div>
  )
}

// Over the field: this person's pending proposals here, oldest first, and the last one that ended until they close it.
export function ToolProposals({ conversationId }: { conversationId: string }): ReactNode {
  const access = useAgentAccess()
  const replies = useAgentReplies(conversationId)
  const [closed, setClosed] = useState<string | null>(null)
  // Proposals wait whether or not the AI service answers now: read them on every PostgreSQL page.
  useEffect(() => {
    if (access) loadAgentReplies(conversationId)
  }, [conversationId, access])
  if (!access || !serves('decideApproval')) return null
  const withProposal = replies.filter((r) => r.proposal)
  const pending = withProposal.filter((r) => r.proposal!.status === 'pending').reverse()
  const last = withProposal.find((r) => r.proposal!.status !== 'pending' && r.proposal!.id !== closed)
  const shown = [...pending, ...(last && last === withProposal[0] ? [last] : [])]
  if (!shown.length) return null
  return (
    <div className="tool-proposals" role="region" aria-label={L('ui.toolApprovals.region')}>
      {shown.map((r) => (
        <div key={r.proposal!.id} className="tool-proposals__item">
          <ToolProposalCard proposal={r.proposal!} agentId={r.agentId} />
          {r.proposal!.status !== 'pending' && (
            <button className="icon-btn icon-btn--sm tool-proposals__close" aria-label={L('ui.postgresAgents.dismiss')} title={L('ui.postgresAgents.dismiss')} onClick={() => setClosed(r.proposal!.id)}>
              <Icon name="x" size={12} />
            </button>
          )}
        </div>
      ))}
    </div>
  )
}
