import { beforeEach, describe, expect, test } from 'vitest'
import { type JSON as Json, WikiPage, WikiVersion } from '../Models'
import { PageChanged, WikiDesk } from '../WikiDesk'

/** A wiki of one page, as the server keeps it: a change on another copy than the one it has is refused. */
class Wiki {
  page: { body: string; hash: string } | null = { body: 'Open at 9', hash: 'h1' }
  readonly calls: [string, Json][] = []
  /** What happens to the next change: its answer is lost before or after it lands, or the server says no. */
  next: 'lost before' | 'lost after' | 'refused' | null = null
  down = false
  private made = 1

  write(body: string): void {
    this.page = { body, hash: `h${++this.made}` }
  }

  request = async (method: string, params: Record<string, Json>): Promise<Json | null> => {
    this.calls.push([method, params])
    if (this.down) throw new Error('offline')
    if (method === 'wikiPage') return this.page && { title: 'Hours', kind: 'fact', ...this.page }
    if (method === 'wikiHistory') return [{ id: 1, at: 1, action: 'create', after: 'Open at 8' }, { id: 2, at: 2, action: 'edit', after: 'Open at 9' }]
    const { next } = this
    this.next = null
    if (next === 'lost before') throw new Error('offline')
    if (next === 'refused') throw new Error('not yours')
    if (params.expectedHash !== (this.page?.hash ?? '') && !(method === 'wikiRemove' && this.page === null)) throw new Error('it changed')
    if (method === 'wikiRemove') this.page = null
    else this.write('Open at 8')
    if (next === 'lost after') throw new Error('offline')
    return null
  }
}

const seen = WikiPage.decode({ title: 'Hours', kind: 'fact', body: 'Open at 9', hash: 'h1' })
const version = WikiVersion.decode({ id: 1, at: 1, action: 'create', after: 'Open at 8' })

let wiki: Wiki
let desk: WikiDesk
beforeEach(() => {
  wiki = new Wiki()
  desk = new WikiDesk(wiki)
})

describe('deleting a page', () => {
  test('goes with the copy that was seen', async () => {
    expect(await desk.remove(seen)).toBe('done')
    expect(wiki.calls).toEqual([['wikiRemove', { title: 'Hours', expectedHash: 'h1' }]])
  })

  test('that someone changed meanwhile deletes nothing, and says how it is now', async () => {
    wiki.write('Open at 10')
    const end = await desk.remove(seen)
    expect(end).toBeInstanceOf(PageChanged)
    expect((end as PageChanged).now?.body).toBe('Open at 10')
    expect(wiki.page).not.toBeNull()
    // Told, the person deletes it as it is now. Changed once more, they are asked once more.
    wiki.write('Open at 11')
    const again = await desk.remove((end as PageChanged).now!)
    expect((again as PageChanged).now?.body).toBe('Open at 11')
    expect(await desk.remove((again as PageChanged).now!)).toBe('done')
    expect(wiki.page).toBeNull()
  })

  test('whose answer was lost is done when the page is gone, and says there was no answer when it is as it was', async () => {
    wiki.next = 'lost before'
    await expect(desk.remove(seen)).rejects.toThrow('offline')
    wiki.next = 'lost after'
    expect(await desk.remove(seen)).toBe('done')
  })

  test('that the server refuses for another reason says that reason', async () => {
    wiki.next = 'refused'
    await expect(desk.remove(seen)).rejects.toThrow('not yours')
  })

  test('with no line to find out, says there was no answer, and takes another try', async () => {
    wiki.down = true
    await expect(desk.remove(seen)).rejects.toThrow('offline')
    wiki.down = false
    expect(await desk.remove(seen)).toBe('done')
  })

  test('asked twice in a row goes once', async () => {
    expect(await Promise.all([desk.remove(seen), desk.remove(seen)])).toEqual(['done', null])
    expect(wiki.calls).toHaveLength(1)
  })

  test('tells another screen that asks for a change meanwhile, which goes once this one failed', async () => {
    wiki.next = 'refused'
    const [first, second] = [desk.remove(seen), desk.restore('Hours', version, seen)]
    await expect(first).rejects.toThrow('not yours')
    expect(await second).toBeNull()
    expect(await desk.restore('Hours', version, seen)).toBe('done')
  })
})

describe('going back to a version', () => {
  test('goes with the copy that was seen, and with none for a page that was gone', async () => {
    expect(await desk.restore('Hours', version, seen)).toBe('done')
    wiki.page = null
    expect(await desk.restore('Hours', version, null)).toBe('done')
    expect(wiki.calls).toEqual([
      ['wikiRestore', { id: 1, expectedHash: 'h1' }],
      ['wikiRestore', { id: 1, expectedHash: '' }],
    ])
  })

  test('of a page someone changed or deleted meanwhile changes nothing, and says how it is now', async () => {
    wiki.write('Open at 10')
    const changed = await desk.restore('Hours', version, seen)
    expect((changed as PageChanged).now?.body).toBe('Open at 10')
    expect(wiki.page?.body).toBe('Open at 10')
    wiki.page = null
    expect(await desk.restore('Hours', version, seen)).toEqual(new PageChanged(null))
    expect(wiki.page).toBeNull()
  })

  test('whose answer was lost, and is asked again, is not taken for a change of someone else', async () => {
    wiki.next = 'lost after'
    expect(await desk.restore('Hours', version, seen)).toBe('done')

    wiki = new Wiki()
    desk = new WikiDesk(wiki)
    const { request } = wiki
    // It landed, and the line went with its answer.
    wiki.request = async (method, params) => {
      if (method === 'wikiPage') throw new Error('offline')
      wiki.next = 'lost after'
      return request(method, params)
    }
    await expect(desk.restore('Hours', version, seen)).rejects.toThrow('offline')
    expect(wiki.page?.body).toBe('Open at 8')
    wiki.request = request
    expect(await desk.restore('Hours', version, seen)).toBe('done')
  })
})

describe('the history of a page', () => {
  test('comes with the page as it was before it was read, the newest version first', async () => {
    const { page, versions } = await desk.history('Hours')
    expect(page?.hash).toBe('h1')
    expect(versions.map((v) => v.id)).toEqual([2, 1])
    expect(wiki.calls.map(([method]) => method)).toEqual(['wikiPage', 'wikiHistory'])
    wiki.page = null
    expect((await desk.history('Hours')).page).toBeNull()
  })

  test('is not known when either was not read', async () => {
    wiki.down = true
    await expect(desk.history('Hours')).rejects.toThrow('offline')
  })
})
