// A one-off question from Documents. Nothing here starts an agent, adds to chat history or grants future access.
import type { Pool, PoolClient } from 'pg'
import { oneCall } from '../ai/call-time'
import { AGENT_LIMITS } from '../../shared/agents'
import type { DocAnswer } from '../../shared/docs'
import { L } from '../../shared/lang'
import type { Params } from '../../shared/rpc'
import { permissionsIn, shareAdministration } from './administration'
import { excerpts, stillReadable, type Excerpt } from './document-excerpts'
import { shareDocsLock } from './documents'
import type { AiServices, AiSource } from './ai-services'
import { aiServices, refuseUnanswered, serviceOrRefuse } from './ai-services'
import { drizzleOn } from './drizzle'
import type { ReplyOutcome } from './openai-responses'
import { Refusal } from './refusal'
import { still, transaction } from './transaction'

type Question = Params<'docAsk'>

const missing = (): DocAnswer => ({ found: false, answer: L('core.docsBrain.iDidntFindThatInTheFiles'), sources: [] })
const failed = (): never => { throw new Refusal(L('core.documentQuestions.failed')) }

function questionOf(p: Question): string {
  const badId = (id: unknown) => id !== undefined && (typeof id !== 'string' || !id.trim() || id.length > 128 || id.includes('\0'))
  if (p.consent !== true || typeof p.q !== 'string' || p.q.includes('\0') || badId(p.docId) || badId(p.folderId) || (p.folderId && p.docId))
    throw new Refusal(L('core.postgresTasks.invalid'))
  const question = p.q.trim()
  if (question.length < 3) throw new Refusal(L('core.docsBrain.writeASlightlyLongerQuestion'))
  if (question.length > 500) throw new Refusal(L('core.docsBrain.thatQuestionIsTooLongUse'))
  return question
}

// The provider may cite numbers. Only the server can supply a file id, name or snippet.
export function answerFrom(reply: ReplyOutcome, used: Excerpt[]): DocAnswer {
  if (!reply.ok || reply.cut || reply.calls?.length) return failed()
  let raw: unknown
  try {
    raw = JSON.parse(reply.text)
  } catch {
    return failed()
  }
  if (!raw || typeof raw !== 'object' || !('achou' in raw)) return failed()
  if (raw.achou === false) return missing()
  if (raw.achou !== true || !('resposta' in raw) || typeof raw.resposta !== 'string') return failed()
  const answer = raw.resposta.trim()
  if (!answer || answer.length > 1500 || answer.includes('\0')) return failed()
  const cited = new Set<number>()
  for (const match of answer.matchAll(/\[(\d+)\]/g)) {
    const n = Number(match[1])
    if (n < 1 || n > used.length || String(n) !== match[1]) return failed()
    cited.add(n)
  }
  if (!cited.size) return failed()
  const sources = [...cited].sort((a, b) => a - b).map(n => {
    const { doc, text, snippet } = used[n - 1]!
    return { n, doc, snippet: (snippet ?? text).replace(/\s+/g, ' ').trim().slice(0, 220) }
  })
  return { found: true, answer, sources }
}

async function authorize(c: PoolClient, person: string): Promise<void> {
  await shareAdministration(c)
  if (!(await permissionsIn(c, person)).includes('talk_to_agents')) throw new Refusal(L('core.postgresTasks.notAllowed'))
  await shareDocsLock(c)
}

export class DocumentQuestions {
  private readonly busy = new Set<string>()
  private readonly services: AiServices

  constructor(private readonly pool: Pool, service?: AiSource) {
    this.services = aiServices(service)
  }

  async ask(person: string, p: Question): Promise<DocAnswer> {
    const question = questionOf(p)
    const askedAt = Date.now()
    if (this.services.state() === 'unavailable') throw new Refusal(L('core.docsBrain.answeringQuestionsNeedsA'))
    if (this.busy.has(person)) throw new Refusal(L('core.docsBrain.imStillAnsweringThePrevious'))
    this.busy.add(person)
    const abort = new AbortController()
    try {
      // Start the request under the locks that cover the text. Release them before waiting for an answer.
      const started = await transaction(this.pool, async c => {
        await authorize(c, person)
        const used = await excerpts(c, person, p)
        if (!used.length) return
        const service = await serviceOrRefuse(this.services, drizzleOn(c), person)
        const text = JSON.stringify({ question, excerpts: used.map(({ doc, text }, i) => ({ n: i + 1, name: doc.name, text })) })
        const time = oneCall()
        const response = service.reply({
          waits: time.waits,
          instructions: L('core.docsBrain.youAnswerQuestionsAboutA'),
          input: [{ role: 'user', text }],
          maxOutputTokens: AGENT_LIMITS.outputTokens,
          still: still(this.pool, async again => {
            await authorize(again, person)
            return await stillReadable(again, person, p, used, askedAt)
          })
        }, AbortSignal.any([abort.signal, time.signal])).catch(() => undefined)
        return { used, response }
      })
      if (!started) return missing()
      const reply = await started.response
      if (!reply) return failed()
      refuseUnanswered(reply)
      const answer = answerFrom(reply, started.used)
      // Any excerpt might have influenced the result, including one the provider did not cite.
      return await transaction(this.pool, async c => {
        await authorize(c, person)
        if (!await stillReadable(c, person, p, started.used, askedAt)) throw new Refusal(L('core.documentQuestions.changed'))
        return answer
      })
    } finally {
      abort.abort()
      this.busy.delete(person)
    }
  }
}
