import type { PoolClient } from 'pg'
import { seesAgent } from '../../shared/access'
import { type AgentRecord, mentionedHandles, missingFor } from '../../shared/agents'
import type { Conversation, Person } from '../../shared/types'
import { isAdmin } from '../policy-people'
import { permissionsIn } from './administration'
import { activeAgent, ownerIdIn, presentPerson } from './agents'
import { conversationAt } from './chat'
import { historyLimit, sees } from './opening'

// Archived agents stay pinned for restoration. Only active pins participate in
// implicit routing, including agents outside the caller's visibility.
export async function soleActivePin(c: PoolClient, members: string[]): Promise<string | undefined> {
  if (members.length < 2) return members[0] // callers check the selected agent is active
  const { rows } = await c.query<{ id: string }>(
    'SELECT id FROM agents WHERE id = ANY($1::text[]) AND archived_at IS NULL LIMIT 2', [members])
  return rows.length === 1 ? rows[0]?.id : undefined
}

// Whoever called, where, and the agent, as they are now: while the call may still be answered.
export interface Asked {
  person: Person
  conversation: Conversation
  agent: AgentRecord
  seq: string
  routine?: { id: string; scope: string; owner: string }
  requestThreadId: string | null
  joinedAfter: string | null
}

export async function canInvoke(c: PoolClient, conversation: Conversation, personId: string): Promise<boolean> {
  return !missingFor(conversation.kind === 'dm' ? 'dm' : 'channel', await permissionsIn(c, personId)).length
}

interface AgentRequest {
  requested_by: string
  conversation_id: string
  agent_id: string
  request_id: string
  parent_reply_id?: string | null
  // Why this agent, when no one had mentioned it (channel-routing.ts).
  picked?: string | null
}

// Whoever called, the conversation and the agent, while the call may still be answered: they are here, read the
// conversation, hold what calling it takes there and see the agent, which is not set aside (and is the DM's
// own, in a DM); the calling message is still there, not deleted by its author, and from after they last came in.
// A proposal's decision (tool-approvals.ts) checks the same.
export async function stillAsked(c: PoolClient, row: AgentRequest, purpose?: 'offer' | 'attempt'): Promise<Asked | undefined> {
  const person = await presentPerson(c, row.requested_by)
  const conversation = await conversationAt(c, row.conversation_id, purpose === 'offer' ? undefined : 'FOR SHARE')
  if (!person || !conversation || conversation.archived || !sees(person, conversation, await ownerIdIn(c))) return undefined
  if (!(await canInvoke(c, conversation, person.id))) return undefined
  const agent = await activeAgent(c, row.agent_id)
  if (!agent || !seesAgent(person, [], agent.id) || (conversation.kind === 'dm' && conversation.name !== agent.id)) return undefined
  const { rows } = await c.query<{ seq: string; at: string; text: string; author_kind: string; author_id: string; thread_id: string | null; sent_with_handles: boolean | null; routine_revision: number | null; joined_after_seq: string | null }>(
    `SELECT m.seq, m.at, m.text, m.author_kind, m.author_id, m.thread_id, m.sent_with_handles, m.routine_revision, p.joined_after_seq FROM messages m
     LEFT JOIN conversation_people p ON p.conversation_id = m.conversation_id AND p.person_id = $3
     WHERE m.id = $1 AND m.conversation_id = $2 AND m.deleted_at IS NULL AND (p.kept_access OR p.joined_after_seq IS NULL OR m.seq > p.joined_after_seq)`,
    [row.request_id, row.conversation_id, person.id]
  )
  if (!rows[0]) return undefined
  // Only its files are left, and those alone call no one (AgentReplies.sent): there is nothing to ask again.
  if (purpose && !rows[0].text) {
    return undefined
  }
  // A later attempt must never resurface the private part of a channel from before its first invite.
  if (conversation.kind === 'channel' && (purpose || row.parent_reply_id) && Number(rows[0].at) < (await historyLimit(c))) return undefined
  // A call without an @ was for the channel's lead, for one of its agents the AI chose or is choosing among
  // (channel-routing.ts), or for the sole agent fixed in a solo channel.
  // Recheck before dispatch and publication. An edit since then chose no other agent: what counts is how the message was sent.
  let routine: Asked['routine']
  if (rows[0].author_kind === 'routine') {
    // The prompt never chooses an agent. A save that outdates the run (outdatesRuns), removing or moving the routine,
    // unpinning the agent or revoking the caller's role stops both dispatch and publication, and a new attempt. A run
    // from before they kept the routine's revision (0099) is of the one every routine had then, 0.
    // An offer is read in a read-only snapshot, which takes no lock.
    routine = (await c.query<NonNullable<Asked['routine']>>(
      `SELECT id, scope, owner FROM routines WHERE id = $1 AND agent_id = $2 AND conversation_id = $3 AND revision = coalesce($4, 0)${purpose === 'offer' ? '' : ' FOR SHARE'}`,
      [rows[0].author_id, agent.id, conversation.id, rows[0].routine_revision]
    )).rows[0]
    if (!routine || (routine.scope === 'channel' ? !isAdmin(person) : routine.owner !== person.id)) return undefined
    if (conversation.kind === 'channel' && (conversation.pair || !conversation.members.includes(agent.id))) return undefined
  } else if (conversation.kind === 'channel' && !(rows[0].sent_with_handles ?? mentionedHandles(rows[0].text).length > 0)) {
    if (conversation.answers) {
      const its = conversation.answers === 'auto' ? conversation.members.includes(agent.id) : conversation.lead === agent.id
      // One taken up under the other choice ends with it.
      const under = row.picked === 'choosing' ? 'auto' : (row.picked ?? conversation.answers)
      if (!its || under !== conversation.answers) {
        return undefined
      }
    } else {
      if (conversation.pair || await soleActivePin(c, conversation.members) !== agent.id) return undefined
      if ((await c.query('SELECT 1 FROM people WHERE active AND id <> $1 LIMIT 1', [person.id])).rowCount) return undefined
    }
  }
  return { person, conversation, agent, ...(routine ? { routine } : {}), seq: rows[0].seq, requestThreadId: rows[0].thread_id, joinedAfter: rows[0].joined_after_seq }
}
