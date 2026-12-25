// A person's pictures and PDFs sent to an agent on PostgreSQL (docs/postgres-agents.md), with no database: what a
// message may send, and why one that asks to is refused. Nothing goes unless the person asks for it on that message
// (sendMessage's `shareFiles`), off by default. Only to the agents that message calls, in a DM or a channel, only the
// files of that message, only pictures and PDFs, within AGENT_FILES. Its other files stay in the chat.
// The person may agree to more, `shareAnyFile`: an agent with a computer (docs/agent-computers.md) then gets all of them
// there, of any kind and size a message takes.
// The store (src/core/postgres/agent-replies.ts) checks this when the message is written and again before anything
// leaves; a page may use it to hide the choice, never to decide.

export const AGENT_FILES = {
  count: 3, // pictures and PDFs one message sends
  bytes: 5 * 1024 * 1024, // each
  total: 8 * 1024 * 1024 // all of them
} as const

// What may go: the kinds attachments.ts reads from a file's bytes.
export type AgentFileKind = 'image' | 'pdf'
export const isAgentFileKind = (kind: string): kind is AgentFileKind => kind === 'image' || kind === 'pdf'

export type AgentFilesRefusal =
  | 'not-called' // the message calls no agent
  | 'needs-text' // nothing written to ask the agent
  | 'nothing' // no picture or PDF among the attachments
  | 'too-many' // more than AGENT_FILES.count
  | 'too-big' // one over AGENT_FILES.bytes
  | 'too-much' // all over AGENT_FILES.total

// Of a message's attachments, the ones that go, in order, or why none may.
export function agentFiles<T extends { kind: string; size: number }>(list: readonly T[]): { ok: true; files: T[] } | { ok: false; reason: AgentFilesRefusal } {
  const files = list.filter((a) => isAgentFileKind(a.kind))
  if (!files.length) return { ok: false, reason: 'nothing' }
  if (files.length > AGENT_FILES.count) return { ok: false, reason: 'too-many' }
  if (files.some((a) => a.size > AGENT_FILES.bytes)) return { ok: false, reason: 'too-big' }
  if (files.reduce((n, a) => n + a.size, 0) > AGENT_FILES.total) return { ok: false, reason: 'too-much' }
  return { ok: true, files }
}
