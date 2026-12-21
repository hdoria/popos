// Questions an agent asks in the DM of whoever called it on PostgreSQL (src/shared/agent-questions.ts, migration 0017).
//
// - Offered: a call carries ask_question only in the DM of whoever asked (AgentReplies.run).
// - Asked: an answer with one valid call writes the agent's message with the question in the answer's own transaction,
//   after its gate checked that whoever called may still have the answer there (insertQuestion). One question waits
//   per person and DM: asking another replaces the one before.
// - Answered: by a message of whoever asked in that DM, in that message's transaction, after the chat wrote it and its
//   receipt, and with the reply that message queues (settleQuestion, from AgentReplies.sent). The card's own send
//   names the question by its send id: a question no longer waiting refuses it, and nothing of it is written. Any
//   other message of theirs there answers the question waiting, since the agent reads it next.
//
// Both writes take the conversation's row first (the chat's turn and lock), so an answer never races the question it
// answers. Nothing here logs, and a question's words go only to whoever asked, in the DM they already read.
import { randomUUID } from 'node:crypto'
import type { PoolClient } from 'pg'
import { type AgentQuestionView, type Question, type QuestionLimits, questionIntent, type QuestionStatus, questionView } from '../../shared/agent-questions'
import { L } from '../../shared/lang'
import type { Conversation } from '../../shared/types'
import { Refusal } from './refusal'

interface QuestionRow {
  id: string
  reply_id: string
  question: string
  choices: string[]
  status: QuestionStatus
  message_id: string
  answer_id: string | null
  created_at: string
  expires_at: string
  closed_at: string | null
}

// The reply's question, open, in the transaction that writes the agent's message that asks it (the gate of
// AgentReplies.answer). A question still waiting from this person in this DM ends as replaced, or expired.
export async function insertQuestion(c: PoolClient, reply: { id: string; requestId: string; agentId: string; conversationId: string; requestedBy: string }, q: Question, messageId: string, now: number, limits: QuestionLimits): Promise<void> {
  // A newer user message can arrive before the model returns. Keep the older question in the
  // transcript, but it must never replace a newer card or consume the next unrelated message.
  const superseded = (await c.query(
    `SELECT 1 FROM messages WHERE conversation_id = $1 AND author_kind = 'person'
      AND author_id = $2 AND seq > (SELECT seq FROM messages WHERE id = $3) LIMIT 1`,
    [reply.conversationId, reply.requestedBy, reply.requestId]
  )).rows.length > 0
  if (!superseded) await c.query(
    `UPDATE agent_questions SET status = CASE WHEN expires_at <= $3 THEN 'expired' ELSE 'replaced' END, closed_at = $3
      WHERE conversation_id = $1 AND requested_by = $2 AND status = 'open'`,
    [reply.conversationId, reply.requestedBy, now]
  )
  await c.query(
    `INSERT INTO agent_questions (id, reply_id, agent_id, conversation_id, requested_by, message_id, question, choices, created_at, expires_at, status, closed_at)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9, $10, $11, $12)`,
    [randomUUID(), reply.id, reply.agentId, reply.conversationId, reply.requestedBy, messageId, q.question, JSON.stringify(q.choices), now, now + limits.ttlMs, superseded ? 'replaced' : 'open', superseded ? now : null]
  )
}

export interface QuestionAnswer {
  id: string
  status: 'answered' | 'declined' | 'expired'
  threadId?: string
}

// Hold the question in the send transaction, after checking the receipt and locking the DM.
// A card or a typed answer goes back to the question's thread. Writing in a different thread
// has no effect on the card. A task started on the board never goes through this step.
export async function questionFor(c: PoolClient, dm: Conversation, person: string, text: string, now: number, clientId?: string, threadId?: string): Promise<QuestionAnswer | undefined> {
  const named = questionIntent(clientId)
  const closed = (): never => { throw new Refusal(L('core.agentQuestions.closed')) }
  if (!text || dm.kind !== 'dm') return named ? closed() : undefined
  const { rows } = await c.query<{ id: string; expires_at: string; thread_id: string | null }>(
    `SELECT q.id, q.expires_at, r.thread_id FROM agent_questions q JOIN agent_replies r ON r.id = q.reply_id
      WHERE q.conversation_id = $1 AND q.requested_by = $2 AND q.status = 'open' FOR UPDATE OF q`,
    [dm.id, person]
  )
  const open = rows[0]
  if (!open || (threadId && open.thread_id !== threadId)) return named ? closed() : undefined
  if (now >= Number(open.expires_at)) return named ? closed() : { id: open.id, status: 'expired' }
  if (named && open.id !== named.questionId) return closed()
  return { id: open.id, status: named?.intent === 'decline' ? 'declined' : 'answered', ...(open.thread_id ? { threadId: open.thread_id } : {}) }
}

export async function settleQuestion(c: PoolClient, answer: QuestionAnswer, messageId: string, now: number): Promise<void> {
  await c.query('UPDATE agent_questions SET status = $2, answer_id = $3, closed_at = $4 WHERE id = $1',
    [answer.id, answer.status, answer.status === 'expired' ? null : messageId, now])
}

// How a message answered a question of this reply's agent, if it did: what the next reply reads with it.
export async function answeredBy(c: PoolClient, messageId: string, agentId: string): Promise<'answered' | 'declined' | undefined> {
  const row = (await c.query<{ status: QuestionStatus }>(`SELECT status FROM agent_questions WHERE answer_id = $1 AND agent_id = $2 AND status IN ('answered', 'declined')`, [messageId, agentId])).rows[0]
  return row?.status === 'answered' || row?.status === 'declined' ? row.status : undefined
}

// The questions on this person's replies in a conversation, by reply, as they read them.
export async function questionsOn(c: PoolClient, personId: string, conversationId: string, now: number): Promise<Map<string, AgentQuestionView>> {
  const { rows } = await c.query<QuestionRow>(
    `SELECT id, reply_id, question, choices, status, message_id, answer_id, created_at, expires_at, closed_at FROM agent_questions WHERE requested_by = $1 AND conversation_id = $2`,
    [personId, conversationId]
  )
  return new Map(
    rows.map((r) => [
      r.reply_id,
      questionView(
        {
          id: r.id,
          question: r.question,
          choices: Array.isArray(r.choices) ? r.choices : [],
          status: r.status,
          messageId: r.message_id,
          answerId: r.answer_id,
          createdAt: Number(r.created_at),
          expiresAt: Number(r.expires_at),
          closedAt: r.closed_at == null ? null : Number(r.closed_at)
        },
        now
      )
    ])
  )
}
