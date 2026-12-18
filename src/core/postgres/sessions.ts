// The pages connected to the chat on PostgreSQL (docs/postgres-channel-revocation.md): each signed-in person
// may have several open at once, as the web server's event streams and their open conversations
// (src/server/people.ts, Streams and Viewers) keep them, and as the SQLite core's Hub hands each port what its
// person may see.
//
// The chat addresses each event to one person once its change committed (src/core/postgres/chat.ts). Here a
// batch reaches every page of that person that was connected before the batch was queued, in the order the
// chat hands them over, and no one else's. A page connected later opens with what was committed by then, so
// one that signs in again after someone was taken out of a channel never gets what was queued for them there
// before, however slow the listener. A page whose person was taken out of the conversation it had open has
// none open from that change's commit on (the chat tells, PostgresChat.onLeave), not from when the news reaches
// it; one the chat refused a conversation has none open either, and one that failed to open one keeps what it
// had. So if the person is let back in, closing another page doesn't bring the conversation back as the one
// they look at, and what they open after coming back stays open. A page is known by the handle `connect` gave,
// never by an id another server could give as well.
import type { CoreEvent } from '../../shared/rpc'
import type { Person } from '../../shared/types'
import type { ChatDelivery, PostgresChat } from './chat'

// A page's handle: whose it is. Only the ChatSessions that made it knows it.
export interface ChatSession {
  readonly person: string
}

interface Page {
  person: string
  send: (event: CoreEvent) => void
  // The batches queued before it connected (it hears only later ones).
  from: number
  // The conversation open there, as the chat last took it, and the number of that word; the number of the
  // latest word said there (0: none), for which page its person looked at last.
  open: string | null
  applied: number
  said: number
}

export class ChatSessions {
  private readonly pages = new Map<ChatSession, Page>()
  private tick = 0

  constructor(private readonly chat: Pick<PostgresChat, 'view' | 'posted' | 'onLeave'>) {
    chat.onLeave((person, conversationId) => {
      for (const page of this.pages.values()) if (page.person === person && page.open === conversationId) page.open = null
    })
  }

  // A page of this person (whom the server's sign-in found): from now on it gets the events for them.
  connect(person: Pick<Person, 'id'>, send: (event: CoreEvent) => void): ChatSession {
    const session: ChatSession = Object.freeze({ person: person.id })
    this.pages.set(session, { person: person.id, send, from: this.chat.posted, open: null, applied: 0, said: 0 })
    return session
  }

  // The chat's events (PostgresChat's `deliver`): each to every page of its person connected before the batch.
  deliver(out: ChatDelivery[], batch: number): void {
    for (const d of out) {
      for (const page of this.pages.values()) {
        if (page.person !== d.to || page.from >= batch) continue
        try {
          page.send(d.event)
        } catch {
          // One page's line failing doesn't keep the event from the others.
        }
      }
    }
  }

  // The conversation a page has open now, or null for none: its person looks at it, if they read it. As in the
  // chat, the latest word that took effect wins, and one that fails changes nothing.
  async viewing(session: ChatSession, conversationId: string | null): Promise<void> {
    const page = this.pages.get(session)
    if (!page) throw new Error('That page is no longer connected')
    const mine = ++this.tick
    page.said = mine
    const reads = await this.chat.view({ id: page.person }, conversationId)
    if (mine < page.applied) return
    page.applied = mine
    page.open = reads ? conversationId : null
  }

  // A page closed: its person looks at what the page they said something on last still has open, or at nothing.
  async close(session: ChatSession): Promise<void> {
    const page = this.pages.get(session)
    if (!page) return
    this.pages.delete(session)
    if (!page.said) return
    const latest = [...this.pages.values()].filter((p) => p.person === page.person && p.said).sort((a, b) => b.said - a.said)[0]
    await this.chat.view({ id: page.person }, latest?.open ?? null)
  }
}
