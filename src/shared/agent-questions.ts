// An agent asking the person in its DM a question on PostgreSQL, with no database (src/core/postgres/agent-questions.ts
// keeps them, migration 0017): the tool offered to the AI service, how its call is read, how a question reads to whoever
// asked, and the stable send id that answers or declines one.
//
// A question is read from the service's structured function call, never from text. It is offered only in the DM of
// whoever asked, one per answer, and only they answer it. Answering is a message of theirs in that DM, sent the normal
// way (sendMessage): a choice is sent as its own words, a decline as a short line. The card's send carries the id
// questionClientId gives, so sending it again writes it once, and a second, different answer to the same question is
// refused. Any other message of theirs in that DM while the question waits answers it too, since the agent reads it
// next. Each answer starts the agent's next reply, which reads the question and the answer from the conversation.
import { MAX_OPTIONS, MAX_QUESTIONS, MAX_QUESTION_LENGTH, parseQuestions, questionsAsText, type Answer, type Decision } from './questions'
import type { FunctionTool, ToolCall } from './tool-approvals'

export const QUESTION_TOOL = 'ask_question'

export const QUESTION_LIMITS = {
  ttlMs: 24 * 60 * 60 * 1000, // how long a question waits for its answer
  question: 300, // characters of the question
  choices: 4, // choices offered, at most; none means a free answer
  choice: 80 // characters of one choice
} as const

export type QuestionLimits = { [K in keyof typeof QUESTION_LIMITS]: number }

// As the Responses API takes it: strict, every property required, nothing else allowed. The limits are said in the
// description and checked on what comes back (questionOf).
export const QUESTION_SPEC: FunctionTool = {
  type: 'function',
  name: QUESTION_TOOL,
  description: `Ask the caller for up to ${MAX_QUESTIONS} decisions in their language. Each question has at most ${MAX_QUESTION_LENGTH} characters. Use an empty options list for free text or up to ${MAX_OPTIONS} short options for a choice. Wait for their reply.`,
  parameters: {
    type: 'object',
    properties: {
      questions: {
        type: 'array', items: {
          type: 'object',
          properties: {
            question: { type: 'string' },
            kind: { type: 'string', enum: ['text', 'single', 'multiple'] },
            options: {
              type: 'array', items: {
                type: 'object',
                properties: { label: { type: 'string' }, description: { type: 'string' }, recommended: { type: 'boolean' } },
                required: ['label', 'description', 'recommended'],
                additionalProperties: false
              }
            }
          },
          required: ['question', 'kind', 'options'],
          additionalProperties: false
        }
      }
    },
    required: ['questions'],
    additionalProperties: false
  },
  strict: true
}

// A question the server accepts, checked.
export interface Question {
  question: string
  choices: string[]
  decisions?: Decision[]
}

const oneLine = (s: string): string => s.replace(/\s+/g, ' ').trim()

// The strict provider schema is also enforced on the response. parseQuestions is
// shared with the original card, which otherwise trims excess options.
function validDecision(item: unknown): boolean {
  if (!item || typeof item !== 'object' || Object.keys(item).length !== 3) return false
  const { kind, options } = item as Record<string, unknown>
  if (!Array.isArray(options) || options.length > MAX_OPTIONS || (kind === 'text' && options.length)) return false
  const labels = new Set<string>()
  for (const option of options) {
    if (!option || typeof option !== 'object' || Object.keys(option).length !== 3 ||
      typeof option.label !== 'string' || typeof option.description !== 'string' || typeof option.recommended !== 'boolean') return false
    const label = oneLine(option.label).toLowerCase()
    if (labels.has(label)) return false
    labels.add(label)
  }
  return true
}

export function questionOf(calls: readonly ToolCall[], limits: QuestionLimits = QUESTION_LIMITS): Question | undefined {
  if (calls.length !== 1 || calls[0]!.name !== QUESTION_TOOL) return undefined
  let args: unknown
  try {
    args = JSON.parse(calls[0]!.arguments)
  } catch {
    return undefined
  }
  if (!args || typeof args !== 'object' || Array.isArray(args)) return undefined
  if ('questions' in args) {
    if (Object.keys(args).length !== 1 || !Array.isArray(args.questions) || args.questions.length > MAX_QUESTIONS || !args.questions.every(validDecision)) return undefined
    const parsed = parseQuestions(args)
    return 'error' in parsed ? undefined : { question: parsed.questions[0]!.question, choices: [], decisions: parsed.questions }
  }
  // Accept responses already in flight at the upgrade.
  const { question, choices } = args as { question?: unknown; choices?: unknown }
  if (Object.keys(args).length !== 2 || typeof question !== 'string' || !Array.isArray(choices)) return undefined
  const asked = oneLine(question)
  if (!asked || asked.length > limits.question || choices.length > limits.choices) return undefined
  const picked: string[] = []
  for (const c of choices) {
    if (typeof c !== 'string') return undefined
    const choice = oneLine(c)
    if (!choice || choice.length > limits.choice || picked.some((p) => p.toLowerCase() === choice.toLowerCase())) return undefined
    picked.push(choice)
  }
  return { question: asked, choices: picked }
}

// The agent's message that asks: what it wrote with the call, if anything, then the question and its choices. The
// conversation keeps it, so the question reads the same after the card is gone, and the agent reads it next time.
export function questionMessage(q: Question, said: string, max: number): string {
  const asked = q.decisions ? questionsAsText(q.decisions) : [q.question, ...q.choices.map((c) => `- ${c}`)].join('\n')
  const before = q.decisions ? said.trim().slice(0, Math.max(0, max - asked.length - 2)) : said.trim()
  const text = before && !before.includes(q.question) ? `${before}\n\n${asked}` : asked
  return text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text
}

// open: waiting. answered: a message of whoever asked came after it. declined: they declined it from the card.
// expired: past its time. replaced: the agent asked another before this one was answered.
export type QuestionStatus = 'open' | 'answered' | 'declined' | 'expired' | 'replaced' | 'cancelled'

// A question as whoever asked follows it, on the reply that asked it (AgentReplyView.question).
export interface AgentQuestionView {
  id: string
  question: string
  choices: string[]
  decisions?: Decision[]
  answers?: (Answer | null)[]
  status: QuestionStatus
  messageId: string // the agent's message that asks it
  answerId?: string // their message that answered or declined it
  createdAt: number
  expiresAt: number
  closedAt?: number
}

// A question still open past its time reads as expired, whatever the row says.
export function questionView(
  r: { id: string; question: string; choices: string[]; decisions?: Decision[] | null; answers?: (Answer | null)[] | null; status: QuestionStatus; messageId: string; answerId: string | null; createdAt: number; expiresAt: number; closedAt: number | null },
  now: number
): AgentQuestionView {
  return {
    id: r.id,
    question: r.question,
    choices: r.choices,
    ...(r.decisions && r.status === 'open' && now < r.expiresAt ? { decisions: r.decisions, answers: r.answers ?? [] } : {}),
    status: r.status === 'open' && now >= r.expiresAt ? 'expired' : r.status,
    messageId: r.messageId,
    ...(r.answerId ? { answerId: r.answerId } : {}),
    createdAt: r.createdAt,
    expiresAt: r.expiresAt,
    ...(r.closedAt != null ? { closedAt: r.closedAt } : {})
  }
}

// What a card's send says it does with a question.
export type QuestionIntent = 'answer' | 'decline'

const PREFIX = 'agent-question:'

// The send id of the card's answer or decline: the same every time for the same question and intent, so sending
// again after a lost answer writes once, and a second answer with other words is refused as a conflict.
export const questionClientId = (questionId: string, intent: QuestionIntent): string => `${PREFIX}${questionId}:${intent}`

// The question and intent a send id names, if it is a card's.
export function questionIntent(clientId: string | null | undefined): { questionId: string; intent: QuestionIntent } | undefined {
  if (!clientId?.startsWith(PREFIX)) return undefined
  const rest = clientId.slice(PREFIX.length)
  const at = rest.lastIndexOf(':')
  const questionId = rest.slice(0, at)
  const intent = rest.slice(at + 1)
  if (at <= 0 || (intent !== 'answer' && intent !== 'decline')) return undefined
  return { questionId, intent }
}
