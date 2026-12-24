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
//
// The person looks at what their latest page has open: the one whose latest word took effect (an opening or a
// refusal) or is still waiting for its answer. A word that failed doesn't count. When a page closes, what it had
// open stops counting as read at once. If the latest page left still waits for answers, the person looks at
// what that page ends with once they come, and not at what it had before: the conversation it leaves is never
// marked read on the way, and a word said meanwhile, on any page, keeps its place. A word of the closed page
// still waiting for its answer no longer takes effect in the chat. A page out of sight (another tab, a locked phone)
// counts as closed until it says again what it has open.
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
  // The conversation open there, as the chat last took it, and the number of that word (0: none yet); the
  // words still waiting for their answer, by number, each settling once its answer is applied.
  open: string | null
  applied: number
  waiting: Map<number, Promise<void>>
  // When it went out of sight (0: never): the words it said until then count no more.
  hidden: number
}

// How recent a page's word is: its latest that took effect or still waits (0: none).
const latestWord = (page: Page): number => Math.max(page.applied, ...[...page.waiting.keys()].filter((word) => word > page.hidden))

export class ChatSessions {
  private readonly pages = new Map<ChatSession, Page>()
  private tick = 0

  constructor(private readonly chat: Pick<PostgresChat, 'view' | 'unview' | 'posted' | 'onLeave'>) {
    chat.onLeave((person, conversationId) => {
      for (const page of this.pages.values()) if (page.person === person && page.open === conversationId) page.open = null
    })
  }

  // A page of this person (whom the server's sign-in found): from now on it gets the events for them.
  connect(person: Pick<Person, 'id'>, send: (event: CoreEvent) => void): ChatSession {
    const session: ChatSession = Object.freeze({ person: person.id })
    this.pages.set(session, { person: person.id, send, from: this.chat.posted, open: null, applied: 0, waiting: new Map(), hidden: 0 })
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
  viewing(session: ChatSession, conversationId: string | null): Promise<void> {
    const page = this.pages.get(session)
    if (!page) return Promise.reject(new Error('That page is no longer connected'))
    const mine = ++this.tick
    // A later selection on this page supersedes the request. Another page keeps its own selection.
    const live = () => this.pages.has(session) && mine > page.applied && mine > page.hidden
    const done = this.chat.view({ id: page.person }, conversationId, undefined, { kind: 'open', live }).then((reads) => {
      if (mine < page.applied || mine < page.hidden) return
      page.applied = mine
      page.open = reads ? conversationId : null
    })
    page.waiting.set(
      mine,
      done.then(
        () => void page.waiting.delete(mine),
        () => void page.waiting.delete(mine)
      )
    )
    return done
  }

  private latestPage(person: string, rank: (page: Page) => number): Page | undefined {
    let latest: Page | undefined
    let newest = 0
    for (const page of this.pages.values()) {
      if (page.person !== person) continue
      const at = rank(page)
      if (at > newest) {
        latest = page
        newest = at
      }
    }
    return latest
  }

  // A page closed: its person looks at what their latest page left has open, or at nothing.
  async close(session: ChatSession): Promise<void> {
    const page = this.pages.get(session)
    if (!page) return
    const said = latestWord(page) > 0
    this.pages.delete(session)
    if (said) await this.leave(page.person, page.open)
  }

  // A page went out of sight: as if it closed, and it still hears everything.
  async hide(session: ChatSession): Promise<void> {
    const page = this.pages.get(session)
    if (!page) {
      return
    }
    const said = latestWord(page) > 0
    const { open } = page
    this.tick += 1
    page.hidden = this.tick
    page.applied = 0
    page.open = null
    if (said) {
      await this.leave(page.person, open)
    }
  }

  // What the person looks at once a page no longer counts, which had `left` open.
  private async leave(person: string, left: string | null): Promise<void> {
    if (left !== null) this.chat.unview({ id: person }, left)
    for (;;) {
      const latest = this.latestPage(person, latestWord)
      if (latest?.waiting.size) {
        await Promise.all(latest.waiting.values())
        continue
      }
      // The restore can wait behind a send or a row lock. Only restore the selection still in effect
      // when it can mark messages read. A later request that fails does not replace that selection.
      const open = latest?.open ?? null
      const live = () => latest?.open === open && this.latestPage(person, (p) => p.applied) === latest
      await this.chat.view({ id: person }, open, undefined, { kind: 'restore', live })
      return
    }
  }
}
