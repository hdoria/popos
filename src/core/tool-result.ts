import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js'
import { L, locale } from '../shared/lang'

// Per tool result handed back to the model, in UTF-8 bytes. Under Claude Code's own cut (about 50 KB,
// or 25k tokens): past it the CLI saves the result to a file and tells the model to read it, which it
// can't here (no file tools), so it calls again and again and answers without the data.
export const MAX_RESULT_BYTES = 40_000

// The text of a tool's result: its text blocks, the text of embedded resources, and the structured content
// when that's all there is (a server may put an error's reason only there).
export function contentText(r: Pick<CallToolResult, 'content' | 'structuredContent'>): string {
  const text = (r.content ?? [])
    .map((c) => (c.type === 'text' ? c.text : c.type === 'resource' && 'text' in c.resource ? c.resource.text : `[${c.type}]`))
    .join('\n')
  if (text.trim() || !r.structuredContent) return text
  return JSON.stringify(r.structuredContent)
}

// Why a tool returned an error: what it said, or that it said nothing (an empty failure would show a bare ✗).
export function errorReason(r: Pick<CallToolResult, 'content' | 'structuredContent'>): string {
  return contentText(r).trim() || L('core.connectors.serverReturnedAnErrorWith')
}

export function resultText(r: CallToolResult): string {
  const text = r.isError ? errorReason(r) : contentText(r)
  const bytes = Buffer.from(text, 'utf8')
  if (bytes.length <= MAX_RESULT_BYTES) return text
  // Cut on a whole character: a split one decodes as U+FFFD at the end.
  const kept = bytes.subarray(0, MAX_RESULT_BYTES).toString('utf8').replace(/�+$/, '')
  // How much was left out, so the agent narrows the question instead of paging through the rest.
  const kb = (n: number): string => `${Math.round(n / 1000).toLocaleString(locale())} KB`
  const lines = (s: string): number => s.split('\n').length
  const shown = Math.max(1, Math.round((MAX_RESULT_BYTES / bytes.length) * 100))
  return `${kept}\n${L('core.runs.resultCutKbOfKb2CameThrough', { kb: kb(MAX_RESULT_BYTES), kb2: kb(bytes.length), shown, lines: lines(kept), lines2: lines(text) })}`
}
