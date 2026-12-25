// Questions an agent asks in the DM of whoever called it on PostgreSQL (src/shared/agent-questions.ts, migration 0017).
//
// - Offered: a call carries ask_question only in the DM of whoever asked (AgentReplies.run).
// - Asked: an answer with one valid call writes the agent's message with the question in the answer's own transaction,
//   after its gate checked that whoever called may still have the answer there (insertQuestion). One question waits
//   per person and DM: asking another replaces the one before.
// - Answered: by a message of whoever asked in that DM, in that message's transaction, after the chat wrote it and its
//   receipt, and with the reply that message queues (settleQuestion, from AgentReplies.sent). The card's own send
//   names the question by its send id: a question no longer waiting refuses it, and nothing of it is written. Any
//   other message of theirs there answers the question waiting, since the agent reads it next. While agents are paused
//   none would: the card's send is refused, any other message is only a message, and the question keeps waiting.
//
// Both writes take the conversation's row first (the chat's turn and lock), so an answer never races the question it
// answers. Nothing here logs, and a question's words go only to whoever asked, in the DM they already read.
import { randomUUID } from 'node:crypto'
import { and, eq } from 'drizzle-orm'
import { cleanAnswer, firstUnanswered, formatAnswers, type Answer, type Decision } from '../../shared/questions'
import { AGENT_LIMITS } from '../../shared/agents'
import { agentsPaused, refuseWhilePaused } from './agent-pause'
import { messageById, messageReceipt } from './message-store'
import { agentQuestions } from './schema'
import { drizzleOn } from './drizzle'
import type { Pool, PoolClient } from 'pg'
import { type AgentQuestionView, type Question, type QuestionLimits, questionClientId, questionIntent, type QuestionStatus, questionView } from '../../shared/agent-questions'
import { L } from '../../shared/lang'
import type { Conversation } from '../../shared/types'
import { Refusal } from './refusal'

interface QuestionRow {
  id: string
  reply_id: string
  question: string
  choices: string[]
  decisions: Decision[] | null
  answers: (Answer | null)[] | null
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
  // transcript, but it must never replace a newer card or consume the next unrelated message. What they go on saying
  // in a call answers nothing here, unless it asked for work.
  const superseded = (await c.query(
    `SELECT 1 FROM messages WHERE conversation_id = $1 AND author_kind = 'person'
      AND author_id = $2 AND seq > (SELECT seq FROM messages WHERE id = $3)
      AND (NOT EXISTS (SELECT 1 FROM spoken_lines s WHERE s.message_id = messages.id)
        OR EXISTS (SELECT 1 FROM agent_replies r WHERE r.request_id = messages.id)) LIMIT 1`,
    [reply.conversationId, reply.requestedBy, reply.requestId]
  )).rows.length > 0
  if (!superseded) await c.query(
    `UPDATE agent_questions SET status = CASE WHEN expires_at <= $3 THEN 'expired' ELSE 'replaced' END, answers = NULL, closed_at = $3
      WHERE conversation_id = $1 AND requested_by = $2 AND status = 'open'`,
    [reply.conversationId, reply.requestedBy, now]
  )
  await c.query(
    `INSERT INTO agent_questions (id, reply_id, agent_id, conversation_id, requested_by, message_id, question, choices, created_at, expires_at, status, closed_at, decisions)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9, $10, $11, $12, $13::jsonb)`,
    [randomUUID(), reply.id, reply.agentId, reply.conversationId, reply.requestedBy, messageId, q.question, JSON.stringify(q.choices), now, now + limits.ttlMs, superseded ? 'replaced' : 'open', superseded ? now : null, q.decisions ? JSON.stringify(q.decisions) : null]
  )
}

export const closed = (): never => { throw new Refusal(L('core.agentQuestions.closed')) }
const invalid = (): never => { throw new Refusal(L('shared.rpcShapes.invalidRequestField', { field: 'answer' })) }
// Called on server start and periodically even when no one reopens this DM.
export async function expireQuestions(pool: Pool, now: number): Promise<void> {
  await pool.query(
    "UPDATE agent_questions SET status = 'expired', closed_at = $1, answers = NULL WHERE status = 'open' AND expires_at <= $1", [now])
}

export type DecisionChange = { index: number; answer: Answer | null }

// Discover only the caller's DM. The send takes its usual turn and checks access again.
export async function questionDm(pool: Pool, person: string, message: string): Promise<string> {
  const result = await pool.query<{ conversation_id: string }>(
    'SELECT conversation_id FROM agent_questions WHERE requested_by = $1 AND message_id = $2', [person, message])
  return result.rows[0]?.conversation_id ?? closed()
}

function checkedAnswer(q: Decision, answer: Answer): Answer {
  if (!answer || (typeof answer.text === 'string' && answer.text.length > AGENT_LIMITS.input) ||
    (typeof answer.other === 'string' && answer.other.length > AGENT_LIMITS.input)) return invalid()
  return cleanAnswer(q, answer) ?? invalid()
}

// Call only while holding the DM lock. Partial answers never enter chat or the model context.
export async function changeDecision(c: PoolClient, person: string, message: string, change: DecisionChange | null, now: number): Promise<void> {
  const db = drizzleOn(c)
  const [q] = await db.select().from(agentQuestions)
    .where(and(eq(agentQuestions.messageId, message), eq(agentQuestions.requestedBy, person))).for('update')
  if (!q || q.status !== 'open' || q.expiresAt <= now) return closed()
  if (!change) {
    await db.update(agentQuestions).set({ status: 'cancelled', answers: null, closedAt: now }).where(eq(agentQuestions.id, q.id))
    return
  }
  const { index, answer } = change
  if (!q.decisions || !Number.isInteger(index) || !q.decisions[index]) return invalid()
  const answers = q.answers ?? q.decisions.map(() => null)
  answers[index] = answer === null ? null : checkedAnswer(q.decisions[index]!, answer)
  await db.update(agentQuestions).set({ answers }).where(eq(agentQuestions.id, q.id))
}

// Derive the receipt before checking open/expired: a retry of an accepted answer
// must still find the message. questionFor checks the open card on the first send.
export async function cardSend(c: PoolClient, person: string, conversation: string, message: string, submitted?: string | (Answer | null)[]) {
  const [q] = await drizzleOn(c).select().from(agentQuestions)
    .where(and(eq(agentQuestions.messageId, message), eq(agentQuestions.requestedBy, person), eq(agentQuestions.conversationId, conversation)))
  if (!q) return closed()
  const clientId = questionClientId(q.id, 'answer')
  if (typeof submitted === 'string') return submitted.trim() ? { text: submitted, clientId } : invalid()
  if (!q.decisions) return invalid()
  // Older pages submit only the id. After the draft was cleared a retry can
  // reconstruct that send only from this caller's receipt and its own message.
  if (!submitted && q.status === 'answered' && q.answerId) {
    const receipt = await messageReceipt(c, { personId: person, conversationId: conversation, clientId })
    const answer = receipt?.messageId === q.answerId && await messageById(c, q.answerId)
    if (!answer || answer.conversationId !== conversation || answer.author.kind !== 'person' || answer.author.id !== person) return closed()
    return { text: answer.text, clientId }
  }
  const draft = submitted ?? q.answers
  if (!draft || draft.length !== q.decisions.length) return invalid()
  const answers = q.decisions.map((decision, i) => draft[i] ? checkedAnswer(decision, draft[i]!) : null)
  if (firstUnanswered(q.decisions, answers) !== -1) return invalid()
  return { text: formatAnswers(q.decisions, answers), clientId }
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
  // No agent would go on from an answer while they are paused: the card's is refused, and a message is only a message.
  // The question keeps waiting, within its time.
  if (named) {
    await refuseWhilePaused(c)
  } else if (await agentsPaused(c)) {
    return undefined
  }
  return { id: open.id, status: named?.intent === 'decline' ? 'declined' : 'answered', ...(open.thread_id ? { threadId: open.thread_id } : {}) }
}

export async function settleQuestion(c: PoolClient, answer: QuestionAnswer, messageId: string, now: number): Promise<void> {
  await c.query('UPDATE agent_questions SET status = $2, answer_id = $3, answers = NULL, closed_at = $4 WHERE id = $1',
    [answer.id, answer.status, answer.status === 'expired' ? null : messageId, now])
}

// How a message answered a question of this reply's agent, if it did: what the next reply reads with it.
export async function answeredBy(c: PoolClient, messageId: string, agentId: string): Promise<'answered' | 'declined' | undefined> {
  const row = (await c.query<{ status: QuestionStatus }>(`SELECT status FROM agent_questions WHERE answer_id = $1 AND agent_id = $2 AND status IN ('answered', 'declined')`, [messageId, agentId])).rows[0]
  return row?.status === 'answered' || row?.status === 'declined' ? row.status : undefined
}

// The questions on this person's replies in a conversation, by reply, as they read them. One whose request was deleted
// has no words left (message-edits.ts), and is not there.
export async function questionsOn(c: PoolClient, personId: string, conversationId: string, now: number): Promise<Map<string, AgentQuestionView>> {
  const { rows } = await c.query<QuestionRow>(
    `SELECT id, reply_id, question, choices, decisions, answers, status, message_id, answer_id, created_at, expires_at, closed_at FROM agent_questions WHERE requested_by = $1 AND conversation_id = $2 AND question <> ''`,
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
          decisions: r.decisions,
          answers: r.answers,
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
