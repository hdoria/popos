import { beforeEach, describe, expect, test } from 'vitest'
import { ComputerBook, ComputersView, mayBeGiven } from '../Computers'
import { Agent, type JSON } from '../Models'

/** A no in the server's own words, and an answer that never came: what the Store throws. */
const no = Object.assign(new Error('no'), { offline: false })
const silence = Object.assign(new Error('silence'), { offline: true })

const runner = (p: Record<string, JSON> = {}): Record<string, JSON> => ({
  connected: true, id: 'r', name: 'Main', ready: 2, refused: 0, silent: 0, ...p,
})
const view = (agents: string[], ...runners: Record<string, JSON>[]): JSON => ({ agents, reaches: true, runners, server: 'https://example.test' })
const vera = new Agent({ id: 'vera', name: 'Vera' })

interface Asked { method: string; params: Record<string, JSON>; answer: (json: JSON) => void; fail: (e: Error) => void }
let asked: Asked[]
let line: { isAdmin: boolean; methods: string[]; serves: (...need: string[]) => boolean; request: (method: string, params: Record<string, JSON>) => Promise<JSON | null> }
let drawn: number
let book: ComputerBook

const settled = (): Promise<void> => new Promise((done) => setTimeout(done))
const said = async (n: number, json: JSON): Promise<void> => {
  asked[n - 1]!.answer(json)
  await settled()
}
const failed = async (n: number, e: Error): Promise<void> => {
  asked[n - 1]!.fail(e)
  await settled()
}
const methods = (): string[] => asked.map((a) => a.method)

beforeEach(() => {
  asked = []
  drawn = 0
  line = {
    isAdmin: true,
    methods: ['agentComputers', 'agentsWithComputer', 'setComputerAccess'],
    serves: (...need) => need.every((name) => line.methods.includes(name)),
    request: (method, params) => new Promise((answer, fail) => { asked.push({ method, params, answer, fail }) }),
  }
  book = new ComputerBook(line, () => { drawn++ })
})

describe('a computer, as the page says it', () => {
  test.each([
    ['connected, with a place ready', {}, 'on', true],
    ['connected, one ready and one refused', { ready: 1, refused: 1 }, 'on', true],
    ['connected, and none answered', { ready: 0, silent: 2 }, 'on', false],
    ['connected, and none is isolated', { ready: 0, refused: 2 }, 'refused', false],
    ['away, whatever it was before', { connected: false, ready: 0 }, 'off', false],
  ] as const)('%s', (_name, p, standing, well) => {
    const [found] = ComputersView.decode(view([], runner(p))).runners
    expect([found?.standing, found?.well]).toEqual([standing, well])
  })

  test('an answer without its lists is not one that says there is nothing', () => {
    for (const json of [null, {}, { runners: [] }, { agents: [] }, { agents: [], runners: [{ id: 'r' }] }] as JSON[]) {
      expect(() => ComputersView.decode(json)).toThrow()
    }
  })
})

describe('what an administrator sees', () => {
  test('nothing is asked until a screen needs it', async () => {
    book.news()
    book.doubt()
    expect(asked).toEqual([])
  })

  test('the computers and who may use them; the news brings them again', async () => {
    void book.read()
    expect(book.view).toBeNull()
    await said(1, view(['vera'], runner()))
    expect(book.view?.runners.map((r) => r.name)).toEqual(['Main'])
    expect([book.allows('vera'), book.allows('nico')]).toEqual([true, false])
    book.news()
    await said(2, view([]))
    expect(book.allows('vera')).toBe(false)
    expect(methods()).toEqual(['agentComputers', 'agentComputers'])
  })

  test('a reading that failed keeps the last one and says so; the next one clears it', async () => {
    void book.read()
    await failed(1, silence)
    expect([book.view, book.lost]).toEqual([null, true])
    void book.read()
    await said(2, view(['vera']))
    expect([book.allows('vera'), book.lost]).toEqual([true, false])
    book.news()
    await failed(3, silence)
    expect([book.allows('vera'), book.lost]).toEqual([true, true])
  })

  test('an answer that cannot be read is a failure, not an empty list', async () => {
    void book.read()
    await said(1, view(['vera'], runner()))
    book.news()
    await said(2, null)
    expect([book.allows('vera'), book.lost]).toEqual([true, true])
  })

  test('refused, nothing stays', async () => {
    void book.read()
    await said(1, view(['vera'], runner()))
    book.news()
    await failed(2, no)
    expect([book.view, book.lost]).toEqual([null, true])
  })

  test('no longer an administrator, it goes at once, and so does the answer on its way', async () => {
    void book.read()
    await said(1, view(['vera'], runner()))
    book.news()
    line.isAdmin = false
    book.doubt()
    expect(book.view).toBeNull()
    await said(2, view(['vera'], runner()))
    expect(book.view).toBeNull()
    expect(book.standing(vera)).toBeNull()
    expect(methods()).toEqual(['agentComputers', 'agentComputers', 'agentsWithComputer'])
  })

  test('news during a reading brings one more, and the last answer stands', async () => {
    void book.read()
    book.news()
    book.news()
    await said(1, view(['old']))
    await said(2, view(['new']))
    expect([book.allows('old'), book.allows('new'), asked.length]).toEqual([false, true, 2])
  })

  test('after another snapshot, a reading from before it does not count', async () => {
    void book.read()
    book.doubt()
    await said(1, view(['old']))
    expect(book.view).toBeNull()
    await said(2, view(['new']))
    expect(book.allows('new')).toBe(true)
  })

  test('a server without them is not asked', async () => {
    line.methods = []
    await book.read()
    expect([asked, book.view, book.lost]).toEqual([[], null, false])
  })
})

describe('how it stands for one agent', () => {
  test.each([
    ['not given one', [], [runner()], null],
    ['given, with a place ready somewhere', ['vera'], [runner({ connected: false, ready: 0 }), runner({ id: 'q' })], 'ready'],
    ['given, and no computer here', ['vera'], [], 'off'],
    ['given, and none connected', ['vera'], [runner({ connected: false, ready: 0 })], 'off'],
    ['given, and none isolated', ['vera'], [runner({ ready: 0, refused: 1 })], 'refused'],
    ['given, and none answered', ['vera'], [runner({ ready: 0, silent: 1 })], 'empty'],
  ] as const)('%s', async (_name, agents, runners, standing) => {
    void book.read()
    await said(1, view([...agents], ...runners))
    expect(book.standing(vera)).toBe(standing)
    expect(book.standing(new Agent({ id: 'vera', name: 'Vera', archived: true }))).toBeNull()
  })

  test('for anyone else, only the ones they may have use it', async () => {
    line.isAdmin = false
    void book.read()
    await said(1, ['vera'])
    expect([book.view, book.standing(vera), book.standing(new Agent({ id: 'nico', name: 'Nico' }))]).toEqual([null, 'ready', null])
    // Their permission may have gone: nothing stays while the server is asked.
    book.doubt()
    expect(book.standing(vera)).toBeNull()
    await failed(2, silence)
    expect(book.standing(vera)).toBeNull()
  })

  test('made an administrator, what was here does not pass for the whole', async () => {
    line.isAdmin = false
    void book.read()
    await said(1, ['vera'])
    line.isAdmin = true
    expect([book.view, book.standing(vera)]).toEqual([null, null])
  })
})

test('any agent at work may be given one, the one that builds the others too, as on the page', () => {
  const all = [vera, new Agent({ id: 'tuca', name: 'Tuca', kind: 'tuca' }), new Agent({ id: 'old', name: 'Old', archived: true })]
  expect(mayBeGiven(all).map((a) => a.id)).toEqual(['vera', 'tuca'])
})

describe('changing who may use it', () => {
  beforeEach(async () => {
    void book.read()
    await said(1, view(['vera'], runner()))
    asked = []
  })

  test('says which agent and what, shows it at once and keeps it', async () => {
    const change = book.allow('nico', true)
    expect(asked[0]).toMatchObject({ method: 'setComputerAccess', params: { agentId: 'nico', allowed: true } })
    expect([book.allows('nico'), book.holds('nico'), book.holds('vera')]).toEqual([true, true, false])
    await said(1, null)
    expect((await change).kind).toBe('done')
    expect([book.allows('nico'), book.holds('nico'), asked.length]).toEqual([true, false, 1])
    const off = book.allow('vera', false)
    expect(asked[1]?.params).toEqual({ agentId: 'vera', allowed: false })
    await said(2, null)
    await off
    expect(book.allows('vera')).toBe(false)
  })

  test('two quick taps send one, and each agent waits for its own', async () => {
    const first = book.allow('nico', true)
    const other = book.allow('vera', false)
    expect((await book.allow('nico', false)).kind).toBe('busy')
    expect(asked).toHaveLength(2)
    await failed(2, no)
    expect((await other).kind).toBe('failed')
    // The failure of one lets go of that one alone.
    expect([book.holds('vera'), book.holds('nico')]).toEqual([false, true])
    expect((await book.allow('nico', false)).kind).toBe('busy')
    await said(1, null)
    await first
    expect(book.holds('nico')).toBe(false)
  })

  test('refused, it goes back to what it was, and the list is read again', async () => {
    const change = book.allow('nico', true)
    await failed(1, no)
    expect(await change).toEqual({ kind: 'failed', error: no })
    expect(book.allows('nico')).toBe(false)
    expect(methods()).toEqual(['setComputerAccess', 'agentComputers'])
  })

  test('a reading from before the change does not undo it', async () => {
    book.news()
    const change = book.allow('nico', true)
    await said(2, null)
    await change
    await said(1, view(['vera'], runner()))
    expect(book.allows('nico')).toBe(true)
    await said(3, view(['vera', 'nico'], runner()))
    expect(book.allows('nico')).toBe(true)
  })

  test('nothing is sent by who may not, nor before the list is here', async () => {
    line.isAdmin = false
    expect((await book.allow('nico', true)).kind).toBe('busy')
    line.isAdmin = true
    book.left()
    expect((await book.allow('nico', true)).kind).toBe('busy')
    expect(asked).toEqual([])
  })
})

describe('signing out', () => {
  test('nothing stays, and what is on its way comes to nothing', async () => {
    void book.read()
    await said(1, view(['vera'], runner()))
    const change = book.allow('nico', true)
    book.news()
    book.left()
    expect([book.view, book.standing(vera), book.holds('nico')]).toEqual([null, null, false])
    await said(3, view(['vera'], runner()))
    await failed(2, no)
    // It was of the session before: there is no one to tell.
    expect((await change).kind).toBe('stale')
    expect([book.view, book.lost, asked.length]).toEqual([null, false, 3])
  })

  test('a reading that never ends does not hold the next session', async () => {
    void book.read()
    book.left()
    void book.read()
    await said(2, view(['new']))
    expect(book.allows('new')).toBe(true)
    await said(1, view(['old']))
    expect([book.allows('new'), book.allows('old')]).toEqual([true, false])
  })

  test('nor does a change that never ends, and its end lets go of nothing of the next', async () => {
    void book.read()
    await said(1, view([], runner()))
    const old = book.allow('vera', true)
    book.left()
    void book.read()
    await said(3, view([], runner()))
    const now = book.allow('vera', true)
    expect(asked).toHaveLength(4)
    await said(2, null)
    expect((await old).kind).toBe('stale')
    expect(book.holds('vera')).toBe(true)
    await said(4, null)
    expect((await now).kind).toBe('done')
    expect(drawn).toBeGreaterThan(0)
  })
})
