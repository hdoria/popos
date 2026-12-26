import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, test } from 'vitest'
import catalog from '../../generated/strings.json'
import { Conversation, type JSON as Json, Routine } from '../Models'
import { RoutineSources, SourcesShelf, listed, saySources } from '../RoutineSources'
import { Event } from '../Wire'

// What a routine can look up by itself, as whoever opens it reads it (RoutineSourcesTests.swift).

const fill = (text: string, args: unknown[]): string => args.reduce<string>((out, arg) => out.replace('%@', String(arg)), text)
const pt = (key: string, ...args: unknown[]): string => fill(key, args)
const english = catalog.en as Record<string, { other: string } | undefined>
const en = (key: string, ...args: unknown[]): string => fill(english[key]?.other ?? `no English: ${key}`, args)

const said = (json: Json, shared = false) => saySources(RoutineSources.decode(json), shared, pt, 'pt')
const saidInEnglish = (json: Json, shared = false) => saySources(RoutineSources.decode(json), shared, en, 'en')

/** The page's own words (locales/), so the two never say it another way. */
const page = (language: string): Record<string, string> => JSON.parse(readFileSync(join(__dirname, '../../../../../locales', `${language}.json`), 'utf8'))
const ofPage = (language: 'pt' | 'en', key: string, holes: Record<string, string> = {}): string =>
  Object.entries(holes).reduce((text, [name, value]) => text.replace(`{${name}}`, value), page(language)[`ui.routineSources.${key}`]!)

describe('what a routine can look up, in words', () => {
  test('each kind in the order the server gives, and the services apart: a run reads one or the other', () => {
    const all = { kinds: ['wiki', 'documents', 'skills', 'threads', 'services'], services: ['Agenda', 'Tracker'] }
    expect(said(all)).toEqual({
      text: 'Sozinha, ela pode consultar a wiki, documentos, skills e threads anteriores daqui ou um dos serviços Agenda e Tracker.',
      note: 'Só lê, e o acesso é conferido a cada execução.',
    })
    expect(saidInEnglish(all)).toEqual({
      text: 'By itself, it can look up the wiki, documents, skills, and earlier threads here or one of the services Agenda and Tracker.',
      note: 'It only reads, and access is checked at every run.',
    })
    expect(said({ kinds: ['services'], services: ['Agenda'] }).text).toBe('Sozinha, ela pode consultar o serviço Agenda.')
    // Whoever may not read their names still reads that there is one.
    expect(said({ kinds: ['wiki', 'services'] }).text).toBe('Sozinha, ela pode consultar a wiki ou um serviço conectado.')
    expect(said({ kinds: ['services'], services: [] }).text).toBe('Sozinha, ela pode consultar um serviço conectado.')
  })

  test('none, a review of the team\'s and a review of their own are three texts', () => {
    const three = [said({ kinds: [] }), said({ kinds: [], review: true }, true), said({ kinds: [], review: true })]
    expect(three.map((s) => s.text)).toEqual([ofPage('pt', 'nothing'), ofPage('pt', 'reviewShared'), ofPage('pt', 'reviewOwn')])
    expect(three.map((s) => s.note)).toEqual([null, null, null])
    expect(new Set(three.map((s) => s.text)).size).toBe(3)
  })

  test('a kind this app doesn\'t know is said, once, and hides none of the others', () => {
    expect(said({ kinds: ['wiki', 'calendar', 'constructor', 'services'] }).text).toBe(
      'Sozinha, ela pode consultar a wiki e outra fonte que este app ainda não conhece ou um serviço conectado.',
    )
    expect(saidInEnglish({ kinds: ['calendar'] }).text).toBe("By itself, it can look up another source this app doesn't know yet.")
  })

  test('as the page says it, in each language the apps have', () => {
    for (const [language, words] of [['pt', said], ['en', saidInEnglish]] as const) {
      const say = (kind: string, services?: string[]) => words({ kinds: [kind], ...(services && { services }) }).text
      for (const kind of ['wiki', 'documents', 'skills', 'threads', 'services']) expect(say(kind)).toBe(ofPage(language, 'reads', { list: ofPage(language, kind) }))
      expect(words({ kinds: ['wiki'] }).note).toBe(ofPage(language, 'onlyReads'))
      const named = /one \{(.*?\{names\})\} other \{(.*?\{names\})\}/.exec(ofPage(language, 'named'))!
      expect(say('services', ['A'])).toBe(ofPage(language, 'reads', { list: named[1]!.replace('{names}', 'A') }))
      expect(say('services', ['A', 'B'])).toBe(ofPage(language, 'reads', { list: named[2]!.replace('{names}', listed(['A', 'B'], 'and', language)) }))
      expect(words({ kinds: [] }).text).toBe(ofPage(language, 'nothing'))
      expect(words({ kinds: [], review: true }, true).text).toBe(ofPage(language, 'reviewShared'))
      expect(words({ kinds: [], review: true }).text).toBe(ofPage(language, 'reviewOwn'))
    }
    expect([ofPage('pt', 'title'), english['Fontes']?.other]).toEqual(['Fontes', ofPage('en', 'title')])
    expect(english['Não consegui carregar esta parte.']?.other).toBe(page('en')['ui.agentPage.couldntLoad'])
  })

  test('lists are written as Intl writes them on the page: the phone\'s engine has no ListFormat', () => {
    for (const [language, tag] of [['pt', 'pt-BR'], ['en', 'en-US']] as const) {
      for (const [type, name] of [['and', 'conjunction'], ['or', 'disjunction']] as const) {
        for (const words of [[], ['a'], ['a', 'b'], ['a', 'b', 'c'], ['a', 'b', 'c', 'd']]) {
          expect(listed(words, type, language)).toBe(new Intl.ListFormat(tag, { type: name }).format(words))
        }
      }
    }
  })
})

type Call = { method: string; params: Record<string, Json>; answer: (json?: Json) => void; lose: () => void }

/** The server, answering each call only when the test says so. */
class Server {
  routines: Routine[] = [routine]
  served = true
  readonly calls: Call[] = []
  get servesSources(): boolean { return this.served }
  request(method: string, params: Record<string, Json> = {}): Promise<Json | null> {
    return new Promise((resolve, reject) => {
      this.calls.push({ method, params, answer: (json = null) => resolve(json), lose: () => reject(new Error('lost')) })
    })
  }
}

const routine = Routine.decode({ id: 'weekly', agentId: 'cedar', conversationId: 'garden', scope: 'channel' })
const settle = async () => { for (let i = 0; i < 20; i++) await Promise.resolve() }
const wiki: Json = { kinds: ['wiki'] }
const documents: Json = { kinds: ['documents'] }
const shown = (shelf: SourcesShelf): readonly string[] | null => shelf.sources?.kinds ?? null
const garden = (more: Record<string, Json> = {}): Conversation => Conversation.decode({ id: 'garden', kind: 'channel', name: 'garden', members: ['cedar'], ...more })
const news = (json: Json): Event => Event.decode(json)!

async function shelfWith(answer: Json) {
  const server = new Server()
  const shelf = new SourcesShelf(server, routine)
  void shelf.load()
  server.calls[0]!.answer(answer)
  await settle()
  return { server, shelf }
}

describe('what a routine can look up, read from the server', () => {
  test('by the routine\'s id, and waits until it answers', async () => {
    const server = new Server()
    const shelf = new SourcesShelf(server, routine)
    void shelf.load()
    expect(server.calls.map(({ method, params }) => [method, params])).toEqual([['routineSources', { id: 'weekly' }]])
    expect([shelf.sources, shelf.failed]).toEqual([null, false])
    server.calls[0]!.answer({ kinds: ['wiki', 'services'], services: ['Agenda'] })
    await settle()
    expect(shelf.sources).toEqual(new RoutineSources(['wiki', 'services'], ['Agenda'], false))
  })

  test('nothing is asked of a server that doesn\'t answer it', async () => {
    const server = new Server()
    server.served = false
    const shelf = new SourcesShelf(server, routine)
    await shelf.load()
    shelf.heard(news({ type: 'routines_changed' }), null)
    expect([server.calls, shelf.sources, shelf.failed]).toEqual([[], null, false])
  })

  test.each<[string, Json | undefined]>([
    ['an empty one', undefined],
    ['one with no kinds', {}],
    ['one whose kinds can\'t be read', { kinds: 'wiki' }],
    ['one that is another thing', []],
  ])('an answer that says nothing isn\'t none: %s', async (_name, answer) => {
    const server = new Server()
    const shelf = new SourcesShelf(server, routine)
    void shelf.load()
    server.calls[0]!.answer(answer)
    await settle()
    expect([shelf.sources, shelf.failed]).toEqual([null, true])
  })

  test('a failure takes away what was said before, and trying again brings it', async () => {
    const { server, shelf } = await shelfWith(wiki)
    shelf.heard(news({ type: 'routines_changed' }), null)
    // The last answer stays while the next one is on its way.
    expect(shown(shelf)).toEqual(['wiki'])
    server.calls[1]!.lose()
    await settle()
    expect([shelf.sources, shelf.failed]).toEqual([null, true])
    void shelf.load()
    server.calls[2]!.answer({ kinds: [] })
    await settle()
    expect([shown(shelf), shelf.failed]).toEqual([[], false])
  })

  test('news while a read is on its way: its answer is old, and one more read brings the last', async () => {
    const server = new Server()
    const shelf = new SourcesShelf(server, routine)
    void shelf.load()
    for (let i = 0; i < 5; i++) shelf.heard(news({ type: 'routines_changed' }), null)
    expect(server.calls).toHaveLength(1)
    server.calls[0]!.answer(wiki)
    await settle()
    expect([shelf.sources, server.calls.length]).toEqual([null, 2])
    server.calls[1]!.answer(documents)
    await settle()
    expect([shown(shelf), server.calls.length]).toEqual([['documents'], 2])
  })

  test('a new line reads at once, whatever a read from before does', async () => {
    const server = new Server()
    const shelf = new SourcesShelf(server, routine)
    void shelf.load()
    void shelf.load()
    expect(server.calls).toHaveLength(2)
    server.calls[1]!.answer(documents)
    await settle()
    server.calls[0]!.answer(wiki)
    await settle()
    expect(shown(shelf)).toEqual(['documents'])
  })

  test('the line comes back without the routine: what was read goes before the server answers', async () => {
    const { server, shelf } = await shelfWith(wiki)
    void shelf.load()
    expect(shown(shelf)).toEqual(['wiki'])
    server.routines = []
    void shelf.load()
    expect([shelf.sources, shelf.failed, server.calls.length]).toEqual([null, false, 3])
  })

  test('signed out, nothing stays, nor comes with an answer still on its way', async () => {
    const { server, shelf } = await shelfWith(wiki)
    void shelf.load()
    shelf.forget()
    expect([shelf.sources, shelf.failed]).toEqual([null, false])
    server.calls[1]!.answer(documents)
    await settle()
    expect([shelf.sources, shelf.failed]).toEqual([null, false])
    // Nor does a read that never ended keep the next session from reading.
    void shelf.load()
    expect(server.calls).toHaveLength(3)
  })

  test('the review is of the team\'s or of their own, as the list has the routine now', async () => {
    const { server, shelf } = await shelfWith({ kinds: [], review: true })
    expect(shelf.shared).toBe(true)
    server.routines = [Routine.decode({ id: 'weekly', agentId: 'cedar', conversationId: 'garden', scope: 'me' })]
    expect(shelf.shared).toBe(false)
    server.routines = []
    expect(shelf.shared).toBe(false)
  })
})

describe('the news that change what a routine can look up', () => {
  const agent = (id: string, more: Record<string, Json> = {}): Json => ({ type: 'agent', agent: { id, name: id, ...more } })
  const conversation = (more: Record<string, Json> = {}): Json => ({ type: 'conversation', conversation: { id: 'garden', kind: 'channel', name: 'garden', members: ['cedar'], ...more } })

  test.each<[string, Json]>([
    ['a routine was saved', { type: 'routines_changed' }],
    ['a service changed', { type: 'connections' }],
    ['a folder changed', { type: 'docs' }],
    ['the skills changed', { type: 'skills_changed' }],
    ['its agent changed', agent('cedar')],
    ['it was changed', { type: 'routine', routine: { id: 'weekly', agentId: 'cedar', conversationId: 'garden', scope: 'channel' } }],
  ])('%s: read again, with the last answer in view', async (_name, event) => {
    const { server, shelf } = await shelfWith(wiki)
    shelf.heard(news(event), null)
    expect([shown(shelf), server.calls.length]).toEqual([['wiki'], 2])
  })

  test.each<[string, Json, Conversation | null]>([
    ['the people or their roles changed', { type: 'people', people: [] }, null],
    ['what this person may do with agents changed', { type: 'agent_access', access: {} }, null],
    ['its channel is gone', { type: 'conversation_removed', id: 'garden' }, null],
    ['its channel has other readers', conversation({ people: [{ id: 'a', since: 2 }] }), garden({ people: [{ id: 'a', since: 1 }] })],
    ['its channel is new here', conversation(), null],
    ['its agent was archived', agent('cedar', { archived: true }), null],
    ['its agent was deleted', agent('cedar', { deleted: true }), null],
    ...(Object.entries({ kind: 'dm', name: 'orchard', owner: 'ana', archived: true, pair: true, createdBy: 'ana', members: ['cedar', 'fern'], people: [{ id: 'a', since: 1 }] }) as [string, Json][])
      .map(([field, now]): [string, Json, Conversation] => [`its channel has another ${field}`, conversation({ [field]: now }), garden()]),
    ['it was removed', { type: 'routine_removed', id: 'weekly' }, null],
  ])('%s: what was read goes at once, and the server says what is left', async (_name, event, before) => {
    const { server, shelf } = await shelfWith(wiki)
    let redraws = 0
    shelf.subscribe(() => { redraws++ })
    shelf.heard(news(event), before)
    expect([shelf.sources, shelf.failed, server.calls.length]).toEqual([null, false, 2])
    expect(redraws).toBeGreaterThan(0)
    // Whoever lost it gets the refusal of the page: not "none".
    server.calls[1]!.lose()
    await settle()
    expect([shelf.sources, shelf.failed]).toEqual([null, true])
  })

  test('an answer from before the access changed doesn\'t come back', async () => {
    const { server, shelf } = await shelfWith(wiki)
    shelf.heard(news({ type: 'routines_changed' }), null)
    shelf.heard(news({ type: 'people', people: [] }), null)
    server.calls[1]!.answer(wiki)
    await settle()
    expect([shelf.sources, server.calls.length]).toEqual([null, 3])
  })

  test.each<[string, Json, Conversation | null]>([
    ['a message counted in its channel', conversation({ unread: 3 }), garden()],
    ['a message', { type: 'message', message: { id: 'm', conversationId: 'garden', author: { kind: 'me' }, text: 'x', at: 1 } }, null],
    ['another agent', agent('fern'), null],
    ['another channel gone', { type: 'conversation_removed', id: 'other' }, null],
    ['another routine removed', { type: 'routine_removed', id: 'later' }, null],
  ])('%s: nothing is asked', async (_name, event, before) => {
    const { server, shelf } = await shelfWith(wiki)
    shelf.heard(news(event), before)
    expect([shown(shelf), server.calls.length]).toEqual([['wiki'], 1])
  })

  test('go by where the routine is now, not by where it was when it opened', async () => {
    const { server, shelf } = await shelfWith(wiki)
    server.routines = [Routine.decode({ id: 'weekly', agentId: 'fern', conversationId: 'shed', scope: 'channel' })]
    shelf.heard(news({ type: 'conversation_removed', id: 'garden' }), null)
    expect(server.calls).toHaveLength(1)
    shelf.heard(news({ type: 'conversation_removed', id: 'shed' }), null)
    expect([shelf.sources, server.calls.length]).toEqual([null, 2])
  })
})
