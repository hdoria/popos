import { type JSON, WikiPage, WikiVersion, decodeWith } from './Models'
import { Turns } from './Turns'

export interface WikiServer {
  request(method: string, params: Record<string, JSON>): Promise<JSON | null>
}

/** The page changed after this person saw it, and nothing was done: how it is now, or null when it is gone. */
export class PageChanged {
  constructor(readonly now: WikiPage | null) {}
}

/** A page and what happened to it, read together: null when no page has that title any more. */
export interface WikiHistory {
  readonly page: WikiPage | null
  readonly versions: readonly WikiVersion[]
}

/**
 * Deleting a page and going back to one of its versions, over the copy this person saw: the server refuses either on a
 * page that moved on since. It says so in a sentence, and an answer that was lost says nothing, so after any failure the
 * page itself tells what became of it. (WikiDesk.swift)
 */
export class WikiDesk {
  private readonly turns = new Turns()

  constructor(private readonly server: WikiServer) {}

  /** The page first: a change that lands between the two is in the history, and is asked about. */
  async history(title: string): Promise<WikiHistory> {
    const page = await this.page(title)
    const versions = await this.server.request('wikiHistory', { title })
    return { page, versions: WikiVersion.list(versions ?? []).sort((a, b) => b.at - a.at) }
  }

  /** 'done' once the page is gone, and null while a change of it is on its way already. Throws what the server refused. */
  remove(seen: WikiPage): Promise<'done' | PageChanged | null> {
    return this.change(seen.title, seen, (now) => now === null, () => this.server.request('wikiRemove', { title: seen.title, expectedHash: seen.hash }))
  }

  /** The same for putting a version's text back. `seen`: null when the page was gone, and it is made again. */
  restore(title: string, version: WikiVersion, seen: WikiPage | null): Promise<'done' | PageChanged | null> {
    return this.change(title, seen, (now) => now !== null && now.body === version.after, () => this.server.request('wikiRestore', { id: version.id, expectedHash: seen?.hash ?? '' }))
  }

  private change(title: string, seen: WikiPage | null, isDone: (now: WikiPage | null) => boolean, send: () => Promise<unknown>): Promise<'done' | PageChanged | null> {
    return this.turns.run(title, async () => {
      try {
        await send()
        return 'done'
      } catch (failed) {
        let now: WikiPage | null
        try {
          now = await this.page(title)
        } catch {
          throw failed
        }
        // It may be this very change, whose answer was lost: what was asked for is so.
        if (isDone(now)) return 'done'
        if (now?.hash === seen?.hash) throw failed
        return new PageChanged(now)
      }
    })
  }

  private async page(title: string): Promise<WikiPage | null> {
    const page = await this.server.request('wikiPage', { title })
    return page === null ? null : decodeWith(page, WikiPage)
  }
}
