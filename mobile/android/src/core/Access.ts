import { inTest } from './AgentForm'
import type { Agent, Artifact, Conversation } from './Models'
import type { Event } from './Wire'

// What goes with an access this person no longer has, by the page's rules (src/renderer/src/store.ts apply). The server
// says only that the access went: what came with it leaves here.

/** Without managing agents: the ones in test go, with their direct conversations, and of the others only what everyone reads stays. */
export function withoutManaging(agents: readonly Agent[], conversations: readonly Conversation[]): { agents: Agent[]; lost: string[] } {
  const gone = new Set(agents.filter(inTest).map((a) => a.id))
  return {
    agents: agents.filter((a) => !gone.has(a.id)).map((a) => {
      const { ai: _, ...raw } = a.raw
      return a.copy({ raw: { ...raw, instructions: '' } })
    }),
    lost: conversations.filter((c) => c.kind === 'dm' && gone.has(c.name)).map((c) => c.id),
  }
}

/** Without a conversation, and the messages that went with it: the files that stay. */
export function filesWithout(files: readonly Artifact[], conversationId: string, messages: ReadonlySet<string>): Artifact[] {
  return files.filter((f) => f.conversationId !== conversationId && !(f.messageId !== null && messages.has(f.messageId)))
}

/** The conversation of a draft, by its key (Store.draft). */
export const conversationOf = (draft: string): string => draft.slice(0, draft.indexOf('|'))

/** News that comes late: an agent deleted for good doesn't come back. */
export const revives = (before: Agent | null, now: Agent): boolean => before?.deleted === true && !now.deleted

/** A channel this person has now and didn't, or that was put away: what waits on them there is news. */
export const comesBack = (before: Conversation | null, now: Conversation): boolean => now.isChannel && !now.archived && (before === null || before.archived)

/** The conversation whose content an event brings, for what comes after this person lost it. */
export function contentOf(e: Event): string | null {
  switch (e.kind) {
    case 'message':
    case 'messageChanged': return e.message.conversationId
    case 'artifact': return e.artifact.conversationId
    case 'agentReplies':
    case 'agentDraft': return e.conversationId
    default: return null
  }
}
