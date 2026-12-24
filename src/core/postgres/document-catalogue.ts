// A suggestion only. The caller supplies the current excerpt and editable team folders under
// the document locks, and checks access again before showing or applying any suggestion.
import { AGENT_LIMITS } from '../../shared/agents'
import { oneCall } from '../ai/call-time'
import { L } from '../../shared/lang'
import { isoDay, validDate } from '../../shared/types'
import { cleanFileName, invalid, refuse } from './documents-rules'
import type { AgentService, ReplyOutcome, ReplyRequest } from './openai-responses'

export interface CatalogueInput {
  consent?: boolean
  name: string
  text: string
  folders: readonly { id: string; path: string }[]
  now: number
  still?: ReplyRequest['still']
}

export interface CatalogueProposal {
  folderId?: string
  name?: string
  summary: string
  dates: { date: string; what: string }[]
}

const failed = (): never => refuse(L('core.documentCatalogue.failed'))

function line(value: unknown, max: number): string {
  if (typeof value !== 'string') return ''
  const text = value.normalize('NFC').replace(/\s+/g, ' ').trim()
  return /[\p{Cc}\p{Cs}\p{Bidi_Control}]/u.test(text) || [...text].length > max ? '' : text
}

function datesFrom(items: unknown[], today: string): CatalogueProposal['dates'] {
  const dates: CatalogueProposal['dates'] = []
  const seen = new Set<string>()
  for (const item of items) {
    if (!item || typeof item !== 'object' || !('data' in item) || !('o_que' in item)) continue
    const date = item.data
    const what = line(item.o_que, 120)
    if (!what || typeof date !== 'string' || !validDate(date) || date <= today) continue
    const key = date + '\n' + what.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    dates.push({ date, what })
  }
  return dates.sort((a, b) => a.date.localeCompare(b.date)).slice(0, 6)
}

function proposal(reply: ReplyOutcome, ids: string[], original: string, today: string): CatalogueProposal {
  if (!reply.ok || reply.cut || reply.calls?.length || reply.continuation) return failed()
  if (typeof reply.text !== 'string' || reply.text.length > AGENT_LIMITS.answer) return failed()
  let raw: unknown
  try {
    raw = JSON.parse(reply.text)
  } catch {
    return failed()
  }
  if (!raw || typeof raw !== 'object' || !('resumo' in raw) || !('datas' in raw) || !Array.isArray(raw.datas)) return failed()
  const summary = line(raw.resumo, 160)
  if (!summary) return failed()
  const result: CatalogueProposal = { summary, dates: datesFrom(raw.datas, today) }
  if ('pasta' in raw && typeof raw.pasta === 'number' && Number.isInteger(raw.pasta)) {
    const folderId = ids[raw.pasta - 1]
    if (folderId) result.folderId = folderId
  }
  // The service can propose a base name only. A bad suggestion never changes the extension.
  const base = 'nome' in raw && line(raw.nome, 100)
  const dot = original.lastIndexOf('.')
  if (base && !base.includes('.') && dot > 0) {
    const name = base + original.slice(dot)
    if (name !== original && cleanFileName(name) === name) result.name = name
  }
  return result
}

export async function catalogueDocument(service: AgentService | undefined, p: CatalogueInput, signal: AbortSignal): Promise<CatalogueProposal> {
  if (p.consent !== true) return invalid()
  if (!service) return refuse(L('core.postgresTasks.offline'))
  if (signal.aborted) return failed()
  const { name } = p
  const text = [...p.text].slice(0, AGENT_LIMITS.context).join('').trim()
  if (!text) return refuse(L('core.docsBrain.unfiled.iCouldntReadThisFileToPick'))
  const today = isoDay(p.now)
  const candidates = p.folders.slice(0, 40)
  const ids = candidates.map(f => f.id)
  const folders = candidates.map(({ path }, i) => ({ n: i + 1, path }))
  const time = oneCall()
  const call = AbortSignal.any([signal, time.signal])
  const stopped = new Promise<undefined>(resolve => call.addEventListener('abort', () => resolve(undefined), { once: true }))
  let reply: ReplyOutcome | undefined
  try {
    reply = await Promise.race([stopped, service.reply({
      instructions: L('core.documentCatalogue.instructions'),
      input: [{ role: 'user', text: JSON.stringify({ today, name, text, folders }) }],
      maxOutputTokens: AGENT_LIMITS.outputTokens,
      ...(p.still ? { still: p.still } : {}),
      waits: time.waits
    }, call)])
  } catch {
    return failed()
  }
  return call.aborted || !reply ? failed() : proposal(reply, ids, name, today)
}
