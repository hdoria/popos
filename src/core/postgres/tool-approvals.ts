// Tools an agent proposes on PostgreSQL and the decision of whoever asked (src/shared/tool-approvals.ts, migration
// 0009). The first and only tool is create_channel: a closed channel with only that person in it.
//
// - Offered: a call to the AI service carries a tool only for whoever holds what running it takes now
//   (create_channels), read in the call's own transaction (AgentReplies.run).
// - Proposed: an answer with one valid call leaves one pending proposal, written with the agent's message in its
//   transaction, after it checked again that whoever called may still have the answer and still holds
//   create_channels (insertProposal). Nothing runs then.
// - Decided: only by whoever asked, with their sign-in (decide). In one transaction: the proposal locked, its time,
//   whoever asked as they are now (here, reading the conversation it came from and the message that called, allowed
//   to call the agent there, seeing the agent, holding create_channels), then the channel made by createChannel's own
//   rule (makeChannel) and the decision written with it. A decision already taken, a second click or a page racing
//   another page, finds it decided and changes nothing: one channel at most. Events go out after the commit, to whoever
//   asked only: the new channel (theirs alone) and their replies there.
//
// Whoever asked lost something before deciding: the proposal ends as revoked and runs nothing. A name taken in a
// channel they read: failed, and nothing is made. Past its time: expired.
import { randomUUID } from 'node:crypto'
import { and, eq } from 'drizzle-orm'
import type { Pool, PoolClient } from 'pg'
import { L } from '../../shared/lang'
import { type Proposal, type ProposalStatus, proposalView, TOOL_LIMITS, type ToolLimits, type ToolName, type ToolProposalView } from '../../shared/tool-approvals'
import { permissionsIn, shareAdministration } from './administration'
import { stillAsked } from './agent-access'
import { makeChannel } from './channels'
import type { ChatDelivery } from './chat'
import { drizzleOn } from './drizzle'
import { Refusal } from './refusal'
import { agentReplies, toolApprovals } from './schema'
import { transaction } from './transaction'

// The tools a call to the AI service may carry for this person now: none they couldn't run.
export async function offeredTools(c: PoolClient, personId: string): Promise<ToolName[]> {
  return (await permissionsIn(c, personId)).includes('create_channels') ? ['create_channel'] : []
}

// A reply's proposal, pending, in the transaction that writes the agent's message (the gate of AgentReplies.answer).
export async function insertProposal(c: PoolClient, reply: { id: string; agentId: string; conversationId: string; requestedBy: string }, p: Proposal, now: number, limits: ToolLimits): Promise<void> {
  await drizzleOn(c)
    .insert(toolApprovals)
    .values({ id: randomUUID(), replyId: reply.id, agentId: reply.agentId, conversationId: reply.conversationId, requestedBy: reply.requestedBy, tool: p.tool, args: p.args, createdAt: now, expiresAt: now + limits.ttlMs })
}

// The proposals on these replies, by reply, as whoever asked reads them.
export async function proposalsOn(c: PoolClient, personId: string, conversationId: string, now: number): Promise<Map<string, ToolProposalView>> {
  const rows = await drizzleOn(c).select().from(toolApprovals)
    .where(and(eq(toolApprovals.requestedBy, personId), eq(toolApprovals.conversationId, conversationId)))
  return new Map(rows.map((r) => [r.replyId, proposalOfRow(r, now)]))
}

type Row = typeof toolApprovals.$inferSelect

export const proposalOfRow = (r: Row, now: number): ToolProposalView => proposalView({ id: r.id, tool: r.tool, args: r.args, status: r.status, channelId: r.channelId, createdAt: r.createdAt, expiresAt: r.expiresAt, decidedAt: r.decidedAt }, now)

export interface ToolApprovalsOptions {
  // Where a committed change's events go (PostgresChat.announce).
  announce: (out: ChatDelivery[], conversationId?: string) => void
  // Told once a decision committed: whose replies changed and where (as AgentRepliesOptions.changed).
  changed?: (personId: string, conversationId: string) => void
  limits?: Partial<ToolLimits>
}

export class ToolApprovals {
  readonly limits: ToolLimits

  constructor(
    private readonly pool: Pool,
    private readonly o: ToolApprovalsOptions
  ) {
    this.limits = { ...TOOL_LIMITS, ...o.limits }
  }

  // Whoever asked approves or refuses their proposal `id`. Returns it as it ended. Someone else's, or one that isn't
  // there: not found. One decided already: refused, changing nothing.
  async decide(actorId: string, id: string, decision: 'approved' | 'refused', now = Date.now()): Promise<ToolProposalView> {
    const out = await transaction(this.pool, async (c) => {
      await shareAdministration(c)
      const db = drizzleOn(c)
      const [row] = await db.select().from(toolApprovals).where(eq(toolApprovals.id, id)).for('update')
      if (!row || row.requestedBy !== actorId) throw new Refusal(L('core.toolApprovals.notFound'))
      if (row.status !== 'pending') throw new Refusal(L('core.toolApprovals.decided'))
      const end = async (status: ProposalStatus, more: { channelId?: string; decidedBy?: string } = {}): Promise<Row> => {
        const [ended] = await db
          .update(toolApprovals)
          .set({ status, decidedAt: now, decidedBy: more.decidedBy ?? null, channelId: more.channelId ?? null })
          .where(and(eq(toolApprovals.id, id), eq(toolApprovals.status, 'pending')))
          .returning()
        return ended!
      }
      if (now >= row.expiresAt) return { row: await end('expired'), events: [] }
      if (decision === 'refused') return { row: await end('refused', { decidedBy: actorId }), events: [] }
      const [reply] = await db.select({ requestId: agentReplies.requestId }).from(agentReplies).where(eq(agentReplies.id, row.replyId))
      const asked = reply && (await stillAsked(c, { requested_by: row.requestedBy, conversation_id: row.conversationId, agent_id: row.agentId, request_id: reply.requestId }))
      if (!asked || !(await offeredTools(c, actorId)).includes(row.tool)) return { row: await end('revoked', { decidedBy: actorId }), events: [] }
      // createChannel's rule, in this transaction: closed, with only whoever asked in it. A name it refuses (taken in
      // a channel they read) leaves nothing of the attempt.
      await c.query('SAVEPOINT tool_run')
      let made: { id: string; events: ChatDelivery[] }
      try {
        made = await makeChannel(c, { id: actorId }, { name: row.args.name, people: [] }, now)
      } catch (error) {
        if (!(error instanceof Refusal)) throw error
        await c.query('ROLLBACK TO SAVEPOINT tool_run')
        return { row: await end('failed', { decidedBy: actorId }), events: [] }
      }
      await c.query('RELEASE SAVEPOINT tool_run')
      return { row: await end('done', { decidedBy: actorId, channelId: made.id }), events: made.events, channelId: made.id }
    })
    if (out.channelId) this.o.announce(out.events, out.channelId)
    try {
      this.o.changed?.(out.row.requestedBy, out.row.conversationId)
    } catch {
      // Committed: the decision stands whatever a listener does.
    }
    return proposalOfRow(out.row, now)
  }
}
