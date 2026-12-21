import type { PoolClient } from 'pg'
import { seesAgent } from '../../shared/access'
import { type AgentRecord, mentionedHandles, missingFor } from '../../shared/agents'
import type { Conversation, Person } from '../../shared/types'
import { permissionsIn } from './administration'
import { activeAgent, ownerIdIn, presentPerson } from './agents'
import { conversationAt } from './chat'
import { historyLimit, sees } from './opening'

// Whoever called, where, and the agent, as they are now: while the call may still be answered.
export interface Asked {
  person: Person
  conversation: Conversation
  agent: AgentRecord
  seq: string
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
}

// Whoever called, the conversation and the agent, while the call may still be answered: they are here, read the
// conversation, hold what calling it takes there and see the agent, which is not set aside (and is the DM's
// own, in a DM); the calling message is still there, and from after they last came in. A proposal's decision
// (tool-approvals.ts) checks the same.
export async function stillAsked(c: PoolClient, row: AgentRequest, purpose?: 'offer' | 'attempt'): Promise<Asked | undefined> {
  const person = await presentPerson(c, row.requested_by)
  const conversation = await conversationAt(c, row.conversation_id, purpose === 'offer' ? undefined : 'FOR SHARE')
  if (!person || !conversation || conversation.archived || !sees(person, conversation, await ownerIdIn(c))) return undefined
  if (!(await canInvoke(c, conversation, person.id))) return undefined
  const agent = await activeAgent(c, row.agent_id)
  if (!agent || !seesAgent(person, [], agent.id) || (conversation.kind === 'dm' && conversation.name !== agent.id)) return undefined
  const { rows } = await c.query<{ seq: string; at: string; text: string; thread_id: string | null; joined_after_seq: string | null }>(
    `SELECT m.seq, m.at, m.text, m.thread_id, p.joined_after_seq FROM messages m
     LEFT JOIN conversation_people p ON p.conversation_id = m.conversation_id AND p.person_id = $3
     WHERE m.id = $1 AND m.conversation_id = $2 AND (p.kept_access OR p.joined_after_seq IS NULL OR m.seq > p.joined_after_seq)`,
    [row.request_id, row.conversation_id, person.id]
  )
  if (!rows[0]) return undefined
  // A later attempt must never resurface the private part of a channel from before its first invite.
  if (conversation.kind === 'channel' && (purpose || row.parent_reply_id) && Number(rows[0].at) < (await historyLimit(c))) return undefined
  // A call without an @ was for the sole agent fixed in a solo channel. Recheck before dispatch and publication.
  if (conversation.kind === 'channel' && !mentionedHandles(rows[0].text).length) {
    if (conversation.pair || conversation.members.length !== 1 || conversation.members[0] !== agent.id) return undefined
    if ((await c.query('SELECT 1 FROM people WHERE removed_at IS NULL AND id <> $1 LIMIT 1', [person.id])).rowCount) return undefined
  }
  return { person, conversation, agent, seq: rows[0].seq, requestThreadId: rows[0].thread_id, joinedAfter: rows[0].joined_after_seq }
}
