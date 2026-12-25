// OpenAI's Responses API (POST /v1/responses) for the agents of a PostgreSQL installation (docs/postgres-agents.md), on
// the server only: with the key and model of the server's own environment, or those an administrator chose
// (src/core/ai/providers.ts). The contract every provider follows is src/core/ai/service.ts.
//
// Each call sends the agent's instructions and a short conversation, the pictures and PDFs a person chose to send with
// the calling message among it (src/shared/agent-files.ts) as input_image and input_file parts, asks for at most `maxOutputTokens`, with
// store: false, and reads back the text. Tools go only when the caller offers them (src/shared/tool-approvals.ts):
// strict function tools, more than one call per answer only where some of them just read, and what comes back of them is
// the structured function calls, never read from text. Nothing here runs a tool. Each call is tried once: a
// failure is never sent again, since the service may have billed it, but for one it turned away only for wanting the
// answer in parts (exchange, in service.ts). What fails comes back as a code (ReplyFailure): never the service's words, the
// request or the key, which this module never logs or keeps. The transport is the only way out, so tests hand
// it one of their own and nothing reaches the service.
import type { AgentEffort } from '../../shared/effort'
import type { FunctionTool, ToolCall } from '../../shared/tool-approvals'
import type { AgentService, ReplyOutcome, ReplyTurn, Transport } from '../ai/service'
import type { Parts } from '../ai/event-stream'
import { failedWith, piece } from '../ai/event-stream'
import { continuationOf, cutShort, exchange, fetchTransport, isRecord, roomyLimit, severalAtOnce } from '../ai/service'

export { type AgentService, fetchTransport, type HttpAnswer, type ReadContinuation, type ReadExchange, type ReplyFile, type ReplyOutcome, type ReplyRequest, type ReplyTurn, type ServiceFailure, type Transport } from '../ai/service'

export const OPENAI_RESPONSES_URL = 'https://api.openai.com/v1/responses'
export const DEFAULT_OPENAI_MODEL = 'gpt-5.4-mini'
// The only settings read, from the environment the server is given.
export const OPENAI_KEY_ENV = 'TUCANO_OPENAI_API_KEY'
export const OPENAI_MODEL_ENV = 'TUCANO_OPENAI_MODEL'

const MODEL = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/

// A turn as the Responses API takes it: its text alone, or with its files as content parts (inline, as data URLs:
// nothing is uploaded or kept, store: false).
function turnInput(t: ReplyTurn): { role: string; content: unknown } {
  if (t.role !== 'user' || !t.files?.length) return { role: t.role, content: t.text }
  const parts = t.files.map((f, i) =>
    f.kind === 'image'
      ? { type: 'input_image', image_url: `data:${f.mime};base64,${f.data.toString('base64')}`, detail: 'auto' }
      : { type: 'input_file', filename: `document-${i + 1}.pdf`, file_data: `data:application/pdf;base64,${f.data.toString('base64')}` }
  )
  return { role: t.role, content: [{ type: 'input_text', text: t.text }, ...parts] }
}

// The events of platform.openai.com/docs/api-reference/responses-streaming: the text comes in pieces, and the last event
// brings the whole response. BEFORE: those that come before anything the model writes.
const BEFORE = new Set<unknown>(['response.created', 'response.in_progress', 'response.queued'])
const LAST = new Set<unknown>(['response.completed', 'response.incomplete', 'response.failed'])
function partsOf(): Parts {
  let text = ''
  let begun = false
  let whole: unknown
  return {
    hear: ({ code, delta, error, response, type }) => {
      if (type === 'response.output_text.delta') {
        text += piece(delta)
      } else if (LAST.has(type)) {
        whole = response
        // One that failed with a count is read as it is.
        const failure = isRecord(response) && !isRecord(response.usage) ? response.error : undefined
        return isRecord(failure) ? failedWith(failure.code, begun) : 'last'
      } else if (type === 'error') {
        return failedWith(isRecord(error) ? error.code : code, begun)
      }
      begun ||= !BEFORE.has(type)
      return 'more'
    },
    said: () => text,
    whole: () => whole
  }
}

// `efforts`: how much a model of the list (src/shared/ai-providers.ts) that thinks before it answers may be asked to,
// with room for it. The environment's own model is asked for nothing more than before.
export function responsesService({ key, model, efforts }: { key: string; model: string; efforts?: readonly AgentEffort[] }, transport: Transport): AgentService {
  return {
    provider: 'openai',
    model,
    ...(efforts ? { efforts } : {}),
    reply: (request, signal) => exchange(
      transport,
      {
        url: OPENAI_RESPONSES_URL,
        headers: { authorization: `Bearer ${key}` },
        parts: { asks: { stream: true }, start: partsOf, wrote: request.wrote },
        body: {
          model,
          instructions: request.instructions,
          input: [
            ...request.input.map(turnInput),
            ...(request.reads ?? []).flatMap((r) => [...r.items, ...r.results.map(({ callId, output }) => ({ type: 'function_call_output', call_id: callId, output }))])
          ],
          max_output_tokens: efforts ? roomyLimit(request) : request.maxOutputTokens,
          store: false,
          ...(efforts ? { reasoning: { effort: request.effort ?? 'low' } } : {}),
          ...(request.tools !== undefined && request.tools.length > 0 ? { tools: request.tools, tool_choice: 'auto', parallel_tool_calls: severalAtOnce(request.tools) } : {})
        }
      },
      signal,
      // Even when the parts are present the provider owns the total.
      (raw) => ({ outcome: read(raw, request.tools ?? []), tokens: (raw as ResponseBody | null)?.usage?.total_tokens })
    )
  }
}

// The service this environment sets up, or undefined when it sets up none (no key, or a model name that is not one):
// agents then don't answer, and people go on talking. Reads TUCANO_OPENAI_API_KEY and TUCANO_OPENAI_MODEL and
// nothing else.
export function openAiService(env: Readonly<Record<string, string | undefined>>, transport: Transport = fetchTransport): AgentService | undefined {
  const key = env[OPENAI_KEY_ENV]?.trim()
  const model = env[OPENAI_MODEL_ENV]?.trim() || DEFAULT_OPENAI_MODEL
  if (!key || /\s/.test(key) || !MODEL.test(model)) return undefined
  return responsesService({ key, model }, transport)
}

interface ResponseBody {
  status?: unknown
  output?: unknown
  usage?: { total_tokens?: unknown }
}

// The text of a response, from its output messages (output_text is an SDK's convenience, not in the HTTP body), and
// its function calls (`function_call` items, arguments as a JSON string) when tools were offered.
function read(raw: unknown, tools: FunctionTool[]): ReplyOutcome {
  const body = (raw && typeof raw === 'object' ? raw : {}) as ResponseBody
  const texts: string[] = []
  const calls: ToolCall[] = []
  let refused = false
  const ids: unknown[] = []
  const names: unknown[] = []
  for (const item of Array.isArray(body.output) ? body.output : []) {
    if (!item || typeof item !== 'object') continue
    const f = item as { type?: unknown; status?: unknown; name?: unknown; arguments?: unknown }
    if (f.type === 'function_call') {
      if (!tools.length) continue
      names.push(f.name)
      // A call cut at the token limit has arguments that may not be whole: only its name counts.
      if (body.status === 'incomplete') {
        continue
      }
      ids.push((item as { call_id?: unknown }).call_id)
      // A malformed extra call must not turn a multi-call response into one valid proposal.
      if ((f.status !== undefined && f.status !== 'completed') || typeof f.name !== 'string' || typeof f.arguments !== 'string') return { ok: false, reason: 'incomplete' }
      calls.push({ name: f.name, arguments: f.arguments })
      continue
    }
    if (f.type !== 'message') continue
    const content = (item as { content?: unknown }).content
    for (const part of Array.isArray(content) ? content : []) {
      const p = (part ?? {}) as { type?: unknown; text?: unknown }
      if (p.type === 'output_text' && typeof p.text === 'string') texts.push(p.text)
      else if (p.type === 'refusal') refused = true
    }
  }
  const text = texts.join('').trim()
  if (refused && names.length) return { ok: false, reason: 'refusal' }
  const called = calls.length ? { calls } : {}
  const continuation = body.status === 'completed' && Array.isArray(body.output) && body.output.every(i => i && ['message', 'reasoning', 'function_call'].includes(i.type))
    ? continuationOf({ calls, ids, items: body.output }, tools, /^[a-zA-Z0-9_-]{1,128}$/u)
    : undefined
  if (continuation) {
    return { ok: true, text, cut: false, calls, continuation }
  }
  // Only a completed answer proposes.
  if (body.status === 'completed') return text || calls.length ? { ok: true, text, cut: false, ...called } : { ok: false, reason: refused ? 'refusal' : 'empty' }
  if (body.status === 'incomplete') return refused && !text ? { ok: false, reason: 'refusal' } : cutShort(text, names)
  return { ok: false, reason: 'unavailable' }
}
