import type { Agent, Conversation, JSON } from './Models'

// A message's files sent to the agents it calls, only when the person says so on that message, as on the web page
// (Conversation.tsx, src/shared/agent-files.ts, docs/postgres-agents.md). The server decides again. In doubt, nothing
// is offered and nothing goes. (AgentFiles.swift)

/** A file attached: its bytes in base64, and how many they are. */
export interface AttachedFile {
  readonly data: string
  readonly size: number
}

/** What the person allowed: which agents get the files, and whether any file goes or only pictures and PDFs. */
export interface FileLeave {
  readonly any: boolean
  readonly to: readonly string[]
}

/** The pictures and PDFs of one message that may go outside a computer. */
export const FILE_LIMITS = { count: 3, sizeMB: 5, totalMB: 8 } as const
export type FileLimit = 'count' | 'size' | 'total'

/** The option above the field. Over a limit there is no leave to give: the server would refuse the message. */
export interface FileOffer {
  readonly agents: readonly Agent[]
  readonly any: boolean
  readonly over: FileLimit | null
  readonly leave: FileLeave | null
}

const MB = 1024 * 1024
const CODE = /(`{3,}|~{3,})[\s\S]*?(?:\1|$)|`[^`\n]*`/g
const MENTION = /(^|[^\w@])@([a-z0-9][a-z0-9_-]{1,31})\b/gi

/** The @handles of a message, once each, outside code (src/shared/agents.ts mentionedHandles). */
export const mentionedHandles = (text: string): string[] =>
  [...new Set([...text.replace(CODE, ' ').matchAll(MENTION)].map((m) => m[2].toLowerCase()))]

/**
 * The agents a message calls, as the server finds them (agent-replies.ts `called`): whoever isn't set aside and, in a
 * channel, isn't in test. No other is left out here, or its files would go to one nobody named. `shared`: other people
 * are here.
 */
export function calledBy(text: string, c: Conversation | null, agents: readonly Agent[], shared: boolean): Agent[] {
  if (c === null || c.archived || c.pair) return []
  if (!c.isChannel) return agents.filter((a) => a.id === c.name && !a.archived)
  const callable = agents.filter((a) => !a.archived && a.raw.testing !== true)
  const handles = mentionedHandles(text)
  if (handles.length > 0) return handles.flatMap((h) => callable.find((a) => a.handle.toLowerCase() === h) ?? [])
  if (shared || c.answers !== null || text.trim() === '') return []
  // One that isn't among the agents here counts: this person may not see it, and the server does.
  const pinned = c.members.filter((id) => agents.find((a) => a.id === id)?.archived !== true)
  return pinned.length === 1 ? callable.filter((a) => a.id === pinned[0]) : []
}

/** By its first bytes, as the server tells (attachments.ts `kept`). */
function pictureOrPdf(file: AttachedFile): boolean {
  const head = atob(file.data.slice(0, 16))
  return ['\x89PNG\r\n\x1a\n', '\xff\xd8\xff', 'GIF8', '%PDF-'].some((start) => head.startsWith(start)) || (head.startsWith('RIFF') && head.slice(8) === 'WEBP')
}

/** `computes`: this agent has a computer that opens any file. */
export function fileOffer(text: string, files: readonly AttachedFile[], called: readonly Agent[], computes: (a: Agent) => boolean): FileOffer | null {
  if (called.length === 0 || files.length === 0 || text.trim() === '') return null
  const any = called.every(computes)
  const going = files.filter(pictureOrPdf)
  if (!any && going.length === 0) return null
  const over = any ? null : overLimit(going.map((f) => f.size))
  return { agents: called, any, over, leave: over === null ? { any, to: called.map((a) => a.id) } : null }
}

function overLimit(sizes: readonly number[]): FileLimit | null {
  if (sizes.length > FILE_LIMITS.count) return 'count'
  if (sizes.some((size) => size > FILE_LIMITS.sizeMB * MB)) return 'size'
  return sizes.reduce((sum, size) => sum + size, 0) > FILE_LIMITS.totalMB * MB ? 'total' : null
}

/** A computer takes one agent at a time (src/core/postgres/computers.ts): of several, one runs code. */
export const takesTurns = (offer: FileOffer): boolean => offer.any && offer.agents.length > 1

/** The person's choice about these files, for what the option said then. `on` false: it went by itself, and that is said. */
export interface FilesChoice {
  readonly on: boolean
  readonly now: FileLeave | null
  readonly text: string
  readonly files: readonly unknown[]
}

/**
 * The choice, by what would go now (src/renderer/src/files-choice.ts): other files, agents or reach take it back for
 * good. The person who picked other files or wrote for other agents knows why. With the same words someone else made
 * the change, and they are told. The same one when nothing changed. null: nothing chosen, nothing to say.
 */
export function follow(last: FilesChoice | null, text: string, now: FileLeave | null, files: readonly unknown[]): FilesChoice | null {
  if (last === null || !same(last.files, files)) return null
  if (sameLeave(last.now, now)) return last.text === text ? last : { ...last, text }
  const called = last.now !== null && now !== null && same(last.now.to, now.to)
  return !called && last.text !== text ? null : { on: false, now, text, files }
}

const sameLeave = (a: FileLeave | null, b: FileLeave | null): boolean =>
  a === null || b === null ? a === b : a.any === b.any && same(a.to, b.to)

const same = (a: readonly unknown[], b: readonly unknown[]): boolean => a.length === b.length && a.every((x, i) => x === b[i])

/** A message that waited calls the agents the person allowed, and no other. */
export const sameAgents = (leave: FileLeave, called: readonly Agent[]): boolean =>
  same([...leave.to].sort(), called.map((a) => a.id).sort())

/** What sendMessage takes: nothing at all without a leave. */
export const leaveParams = (leave: FileLeave | null): Record<string, JSON> =>
  leave === null ? {} : { shareFiles: true, ...(leave.any && { shareAnyFile: true }) }
