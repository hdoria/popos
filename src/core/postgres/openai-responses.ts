// The AI service agents answer through on a PostgreSQL installation (docs/postgres-agents.md): OpenAI's Responses API
// (POST /v1/responses), on the server only, set up by the server's own environment. Nothing a page sends picks the
// address, the model or the key, and nothing here is ever handed to a page.
//
// Each call sends the agent's instructions and a short conversation, the pictures and PDFs a person chose to send with
// the calling message among it (src/shared/agent-files.ts) as input_image and input_file parts, asks for at most `maxOutputTokens`, with
// store: false, and reads back the text. Tools go only when the caller offers them (src/shared/tool-approvals.ts):
// strict function tools, at most one call per answer (parallel_tool_calls: false), and what comes back of them is
// the structured function calls, never read from text. Nothing here runs a tool. Each call is tried once: a
// failure is never sent again, since the service may have billed it. What fails comes back as a code (ReplyFailure): never the service's words, the
// request or the key, which this module never logs or keeps. The transport is the only way out, so tests hand
// it one of their own and nothing reaches the service.
import type { AgentFileKind } from '../../shared/agent-files'
import { READ_TOOLS } from '../../shared/agent-knowledge-tools'
import type { ReplyFailure } from '../../shared/agents'
import type { FunctionTool, ToolCall } from '../../shared/tool-approvals'

export const OPENAI_RESPONSES_URL = 'https://api.openai.com/v1/responses'
export const DEFAULT_OPENAI_MODEL = 'gpt-5.4-mini'
// The only settings read, from the environment the server is given.
export const OPENAI_KEY_ENV = 'TUCANO_OPENAI_API_KEY'
export const OPENAI_MODEL_ENV = 'TUCANO_OPENAI_MODEL'

const MODEL = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/

// A picture or PDF that goes with a turn, as the store read it: what attachments.ts made of its bytes.
export interface ReplyFile {
  kind: AgentFileKind
  name: string
  mime: string
  data: Buffer
}

export interface ReplyTurn {
  role: 'user' | 'assistant'
  text: string
  // Only on the person's calling message, only when they chose to send them.
  files?: ReplyFile[]
}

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

// Stateless Responses calls replay the provider's output (including any
// opaque reasoning items) together with the result for this exact call id.
// Neither part is a message or a receipt. Both live only inside the run.
export interface ReadContinuation {
  callId: string
  items: unknown[]
}
export interface ReadExchange extends ReadContinuation {
  output: string
}

export interface ReplyRequest {
  instructions: string
  input: ReplyTurn[]
  maxOutputTokens: number
  // The tools this call may propose, if any.
  tools?: FunctionTool[]
  reads?: ReadExchange[]
}

export type ServiceFailure = Exclude<ReplyFailure, 'not-configured' | 'interrupted' | 'revoked'>

// An answer, `cut` when the service stopped it at the token limit, with the function calls it sent (only where tools
// were offered); or why there is none. A failed response can also report usage.
export type ReplyOutcome = { tokens?: number } & (
  | { ok: true; text: string; cut: boolean; calls?: ToolCall[]; continuation?: ReadContinuation }
  | { ok: false; reason: ServiceFailure }
)

export interface AgentService {
  readonly model: string
  // Settles once, whatever the service does; never rejects. `signal` ends the call: it then comes back as a timeout.
  reply(request: ReplyRequest, signal: AbortSignal): Promise<ReplyOutcome>
}

export interface HttpAnswer {
  status: number
  json(): Promise<unknown>
}

// How a request leaves the server: fetch, unless a test gives its own.
export type Transport = (url: string, init: { method: 'POST'; headers: Record<string, string>; body: string; signal: AbortSignal }) => Promise<HttpAnswer>

export const fetchTransport: Transport = async (url, init) => {
  const res = await fetch(url, { ...init, redirect: 'error' })
  return { status: res.status, json: () => res.json() as Promise<unknown> }
}

// The service this environment sets up, or undefined when it sets up none (no key, or a model name that is not one):
// agents then don't answer, and people go on talking. Reads TUCANO_OPENAI_API_KEY and TUCANO_OPENAI_MODEL and
// nothing else.
export function openAiService(env: Readonly<Record<string, string | undefined>>, transport: Transport = fetchTransport): AgentService | undefined {
  const key = env[OPENAI_KEY_ENV]?.trim()
  const model = env[OPENAI_MODEL_ENV]?.trim() || DEFAULT_OPENAI_MODEL
  if (!key || /\s/.test(key) || !MODEL.test(model)) return undefined
  return {
    model,
    async reply(request, signal) {
      const body = JSON.stringify({
        model,
        instructions: request.instructions,
        input: [
          ...request.input.map(turnInput),
          ...(request.reads ?? []).flatMap((r) => [...r.items, { type: 'function_call_output', call_id: r.callId, output: r.output }])
        ],
        max_output_tokens: request.maxOutputTokens,
        store: false,
        ...(request.tools?.length ? { tools: request.tools, tool_choice: 'auto', parallel_tool_calls: false } : {})
      })
      let answer: HttpAnswer
      try {
        answer = await transport(OPENAI_RESPONSES_URL, { method: 'POST', headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' }, body, signal })
      } catch {
        return { ok: false, reason: signal.aborted ? 'timeout' : 'network' }
      }
      if (answer.status === 429) return { ok: false, reason: 'rate-limited' }
      if (answer.status === 408 || answer.status >= 500) return { ok: false, reason: 'unavailable' }
      if (answer.status < 200 || answer.status >= 300) return { ok: false, reason: 'rejected' }
      try {
        const body = await answer.json() as ResponseBody | null
        const outcome = read(body, request.tools ?? [])
        // Missing usage stays unknown. Even when the parts are present the provider owns the total.
        const tokens = body?.usage?.total_tokens
        return typeof tokens === 'number' && Number.isInteger(tokens) && tokens >= 0 && tokens <= 2_147_483_647
          ? { ...outcome, tokens }
          : outcome
      } catch {
        return { ok: false, reason: signal.aborted ? 'timeout' : 'unavailable' }
      }
    }
  }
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
  let callId: unknown
  for (const item of Array.isArray(body.output) ? body.output : []) {
    if (!item || typeof item !== 'object') continue
    const f = item as { type?: unknown; status?: unknown; name?: unknown; arguments?: unknown }
    if (f.type === 'function_call') {
      if (!tools.length) continue
      callId = (item as { call_id?: unknown }).call_id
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
  if (refused && calls.length) return { ok: false, reason: 'refusal' }
  const called = calls.length ? { calls } : {}
  const name = calls.length === 1 && calls[0]!.name
  if (body.status === 'completed' && name && Object.hasOwn(READ_TOOLS, name) && tools.some(t => t.name === name)
    && typeof callId === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(callId)
    && Array.isArray(body.output) && body.output.every(i => i && ['message', 'reasoning', 'function_call'].includes(i.type))
    && JSON.stringify(body.output).length <= 256_000) {
    return { ok: true, text, cut: false, calls, continuation: { callId, items: body.output } }
  }
  // A call cut at the token limit has arguments that may not be whole: only a completed answer proposes.
  if (body.status === 'completed') return text || calls.length ? { ok: true, text, cut: false, ...called } : { ok: false, reason: refused ? 'refusal' : 'empty' }
  if (body.status === 'incomplete') return text ? { ok: true, text, cut: true } : { ok: false, reason: refused ? 'refusal' : 'incomplete' }
  return { ok: false, reason: 'unavailable' }
}
