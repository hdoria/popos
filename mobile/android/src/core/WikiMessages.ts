import type { Conversation, Message } from './Models'

/**
 * Whether the wiki may take a message's text, by the page's rule (Conversation.tsx keepText): what a person or an agent
 * said in an open channel. The server refuses the rest (src/core/postgres/wiki-messages.ts), and decides in the end.
 */
export function wikiTakes(m: Message, c: Conversation | null): boolean {
  if (c === null || !c.isChannel || c.closed || c.pair || c.archived || m.text.trim() === '') return false
  return m.author.kind === 'person' || (m.author.kind === 'agent' && !m.failed)
}
