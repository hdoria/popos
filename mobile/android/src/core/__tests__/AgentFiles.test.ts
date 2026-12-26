import { readFileSync } from 'node:fs'
import { describe, expect, test } from 'vitest'
import { type FileLeave, type FilesChoice, calledBy, fileOffer, follow, leaveParams, mentionedHandles, sameAgents, takesTurns } from '../AgentFiles'
import { Agent, Conversation, type JSON } from '../Models'

const agent = (id: string, more: Record<string, JSON> = {}): Agent => Agent.decode({ id, name: id.toUpperCase(), handle: id, ...more })
const lia = agent('lia')
const bob = agent('bob')
const agents = [lia, bob, agent('old', { archived: true }), agent('trial', { testing: true }), agent('tuca', { kind: 'tuca' })]
const channel = (more: Record<string, JSON> = {}): Conversation => Conversation.decode({ id: 'c', kind: 'channel', name: 'team', members: ['lia'], ...more })
const dm = (name: string): Conversation => Conversation.decode({ id: 'd', kind: 'dm', name })
const ids = (list: readonly Agent[]): string[] => list.map((a) => a.id)

const file = (bytes: string | number[], size = 10) => ({ data: Buffer.from(bytes as string).toString('base64'), size })
const PDF = file('%PDF-1.4 made up')
const PNG = file([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4])
const JPEG = file([0xff, 0xd8, 0xff, 0xe0, 1])
const GIF = file('GIF89a')
const WEBP = file('RIFF1234WEBPVP8 ')
const NOTES = file('plain notes, and no more')
const MB = 1024 * 1024
const none = (_: Agent): boolean => false
const every = (_: Agent): boolean => true

describe('the agents a message calls', () => {
  const says = (text: string, c: Conversation | null = channel(), shared = false) => ids(calledBy(text, c, agents, shared))

  test('are the one of the direct conversation, whatever is written', () => {
    expect(says('hi @bob', dm('lia'))).toEqual(['lia'])
    expect(says('hi', dm('old'))).toEqual([])
    // One in test answers whoever talks to it there.
    expect(says('hi', dm('trial'))).toEqual(['trial'])
    expect(says('hi', dm('tuca'))).toEqual(['tuca'])
    expect(says('hi', dm('unknown'))).toEqual([])
  })

  test('are the ones named in a channel, once each and in order, with or without other people', () => {
    expect(says('@Bob and @lia, and @bob again', channel(), true)).toEqual(['bob', 'lia'])
    expect(says('@bob', channel({ members: [] }))).toEqual(['bob'])
    // Whoever the server calls is named, of the team or not.
    expect(says('@tuca and @lia')).toEqual(['tuca', 'lia'])
    expect(says('hi', channel({ members: ['tuca'] }))).toEqual(['tuca'])
    // One archived, one in test, one that isn't here: nobody else answers in their place.
    for (const name of ['old', 'trial', 'unknown']) expect(says(`@${name} hi`)).toEqual([])
  })

  test('are the only one of a channel where the person is alone, unless someone chose who answers', () => {
    expect(says('hi')).toEqual(['lia'])
    expect(says('hi', channel({ members: ['lia', 'old'] }))).toEqual(['lia'])
    expect(says('  ')).toEqual([])
    expect(says('hi', channel(), true)).toEqual([])
    expect(says('hi', channel({ answers: 'lead' }))).toEqual([])
    expect(says('hi', channel({ members: ['lia', 'bob'] }))).toEqual([])
    // One this person can't see may be there too: the server counts it.
    expect(says('hi', channel({ members: ['lia', 'hidden'] }))).toEqual([])
    expect(says('hi', channel({ members: [] }))).toEqual([])
  })

  test('are none between two people, in a conversation set aside or in one that isn’t here', () => {
    expect(says('@lia hi', channel({ pair: true }))).toEqual([])
    expect(says('@lia hi', channel({ archived: true }))).toEqual([])
    expect(says('@lia hi', null)).toEqual([])
  })

  test('are read as the server reads them', () => {
    expect(mentionedHandles('@lia, (@bob) é@ana x@no @@no a_@no @x `@code` @a-b- @LIA')).toEqual(['lia', 'bob', 'ana', 'a-b'])
    expect(mentionedHandles('```\n@lia\n``` @bob\n~~~ @open')).toEqual(['bob'])
  })
})

describe('the option to send the files', () => {
  const offers = (files: { data: string; size: number }[], computes = none, text = 'read', called = [lia]) => fileOffer(text, files, called, computes)

  test('is there for a picture or a PDF, by what is in the file', () => {
    for (const f of [PDF, PNG, JPEG, GIF, WEBP]) expect(offers([f])?.leave).toEqual({ any: false, to: ['lia'] })
    expect(offers([NOTES, PDF], none, 'read', [bob, lia])).toMatchObject({ over: null, leave: { any: false, to: ['bob', 'lia'] } })
    expect(offers([NOTES])).toBeNull()
    expect(offers([file('RIFF1234WAVEfmt ')])).toBeNull()
  })

  test('is for any file when every agent has a computer to open it on', () => {
    expect(offers([NOTES], every)?.leave).toEqual({ any: true, to: ['lia'] })
    expect(offers([NOTES, PDF], (a) => a.id === 'lia', 'read', [lia, bob])?.leave).toEqual({ any: false, to: ['lia', 'bob'] })
    expect(offers([NOTES], (a) => a.id === 'lia', 'read', [lia, bob])).toBeNull()
  })

  test('says that only one of several runs code when it goes to their computer', () => {
    expect([offers([NOTES], every, 'read', [lia, bob]), offers([NOTES], every), offers([PDF], none, 'read', [lia, bob])].map((o) => takesTurns(o!))).toEqual([true, false, false])
  })

  test('is not there without an agent, a file or words', () => {
    expect(offers([PDF], every, 'read', [])).toBeNull()
    expect(offers([], every)).toBeNull()
    expect(offers([PDF], every, ' \n')).toBeNull()
  })

  test('says what is over the limits, and gives no leave, unless it goes to a computer', () => {
    const over = (sizes: number[]) => offers(sizes.map((size) => ({ ...PDF, size })))
    expect(over([MB, MB, MB])).toMatchObject({ over: null })
    expect(over([1, 1, 1, 1])).toMatchObject({ over: 'count', leave: null })
    expect(over([5 * MB])).toMatchObject({ over: null })
    expect(over([5 * MB + 1])).toMatchObject({ over: 'size', leave: null })
    expect(over([4 * MB, 4 * MB])).toMatchObject({ over: null })
    expect(over([4 * MB, 4 * MB, 1])).toMatchObject({ over: 'total', leave: null })
    // What stays in the chat doesn't count.
    expect(offers([PDF, NOTES, NOTES, NOTES])).toMatchObject({ over: null })
    expect(offers([PDF, PDF, PDF, PDF], every)).toMatchObject({ over: null, leave: { any: true } })
  })
})

describe('the leave the person gave', () => {
  const leave: FileLeave = { any: false, to: ['lia', 'bob'] }
  const files = [[1], [2]]
  const given: FilesChoice = { on: true, now: leave, text: 'read', files }

  test('stands only for the same files, the same agents and the same reach, whatever else is written', () => {
    expect(follow(given, 'read', { any: false, to: ['lia', 'bob'] }, [...files])).toBe(given)
    expect(follow(given, 'read it', leave, files)).toEqual({ ...given, text: 'read it' })
    for (const now of [{ any: true, to: ['lia', 'bob'] }, { any: false, to: ['lia'] }, { any: false, to: ['lia', 'eva'] }, null]) {
      const went = follow(given, 'read', now, files)
      expect(went).toEqual({ on: false, now, text: 'read', files })
      // It doesn't return with what it was given for, and goes on being said.
      expect(follow(went, 'read', leave, files)).toMatchObject({ on: false })
      expect(follow(went, 'read it', now, files)).toMatchObject({ on: false })
    }
  })

  test('goes without a word when the person picked other files or wrote for other agents', () => {
    for (const last of [given, { ...given, on: false }]) {
      expect(follow(last, 'read', leave, [[1], files[1]])).toBeNull()
      expect(follow(last, 'read', { any: true, to: ['lia', 'bob'] }, [files[0], [2]])).toBeNull()
      expect(follow(last, '@lia read', { any: false, to: ['lia'] }, files)).toBeNull()
      expect(follow(last, '', null, files)).toBeNull()
    }
    expect(follow(null, 'read', leave, files)).toBeNull()
  })

  test('is said to have gone when what they reach changed as the person wrote to the same agents', () => {
    expect(follow(given, 'read it', { any: true, to: ['lia', 'bob'] }, files)).toMatchObject({ on: false })
  })

  test('goes to the agents it was given for, in any order, and to no one else', () => {
    expect(sameAgents(leave, [bob, lia])).toBe(true)
    expect(sameAgents(leave, [lia])).toBe(false)
    expect(sameAgents({ any: false, to: ['lia'] }, [lia, bob])).toBe(false)
    expect(sameAgents({ any: false, to: ['lia'] }, [bob])).toBe(false)
  })

  test('is said to the server only when there is one', () => {
    expect(leaveParams(null)).toEqual({})
    expect(leaveParams(leave)).toEqual({ shareFiles: true })
    expect(leaveParams({ any: true, to: ['lia'] })).toEqual({ shareFiles: true, shareAnyFile: true })
  })
})

/** The iPhone's screens have no tests of their own: what they must not lose, read in their code. */
test.each([
  ['Chat.swift', 'other agents, or another computer, take the leave back', /let offer = store\.fileOffer\(draft, in: conversationId\)[\s\S]*\.onChange\(of: offer\?\.leave\) \{ draft\.offered\(offer\?\.leave\) \}/],
  ['Chat.swift', 'whose words changed them is told from what is written', /\.onChange\(of: draft\.text\) \{ draft\.offered\(offer\?\.leave\) \}/],
  ['Chat.swift', 'a screen reader hears that it went', /\.onChange\(of: draft\.leaveCleared\) \{ if draft\.leaveCleared \{ UIAccessibility\.post\(notification: \.announcement, argument: Self\.leaveCleared\)/],
  ['Chat.swift', 'leaving the conversation takes it back', /\.onDisappear \{ dictation\.stop\(\); draft\.leave = nil \}/],
  ['Chat.swift', 'it is checked again as the message goes', /guard draft\.beginSend\(\)[^}]*\}[^}]*draft\.offered\(store\.fileOffer\(draft, in: conversationId\)\?\.leave\)[^}]*store\.queue\(draft/],
  ['Offline.swift', 'it is kept with the message', /offline\.put\(PendingSend\(draft, to: conversation, thread: thread\)\)/],
  ['Offline.swift', 'a message brought back to the field asks again', /Button\("Editar"\) \{[^}]*\}\s+item\.edit\(draft\)\s+remove\(item\)/],
  ['Offline.swift', 'a message that waited goes to no one else', /guard item\.reaches\(called\(by: item\.text, in: item\.conversation\)\) else \{\s+item\.state = \.failed[\s\S]*?continue\s+\}\s+item\.state = \.sending/],
  ['Offline.swift', 'and are checked again when that line went', /let ok = await send\(item\)[\s\S]*switch PendingSend\.after\(ok, lost: lost\(item\.conversation\), checked: checked == item\.id\) \{\s+case \.over: try offline\.discard\(item\)\s+case \.again:\s+checked = item\.id\s+item\.state = \.queued\s+try offline\.put\(item\)\s+await reload\(\)\s+case \.failed:/],
  ['Store.swift', 'it goes up as the core writes it', /func send\(_ item: PendingSend\) async -> Bool\? \{\s+await send\(\.sendMessage\(item\), /],
  ['Store.swift', 'a line that went isn’t a message that may have arrived', /catch Link\.Failure\.gone \{\s+return nil/],
  ['Store.swift', 'back in the app, a new line waits for its state', /func resume\(\) \{(?:(?!link\.reconnect)[\s\S])*private func startOver\(\) \{\s+if phase == \.live \{ phase = \.connecting \}\s+Task \{ await link\.reconnect\(\) \}/],
  ['Store.swift', 'the option goes by what the server said', /return FileOffer\(draft, in: conversation\(conversationId\), agents: agents, people: people,\s+replies: loaded \? replyBook\.access : nil, computers: computers\)/],
  ['Chat.swift', 'a screen reader hears whether it is on', /accessibilityRepresentation \{\s+Toggle\(isOn: Binding\(get: \{ on \}/],
])('on the iPhone (%s), %s', (file, _what, code) => {
  expect(readFileSync(new URL(`../../../../ios/Tucano/${file}`, import.meta.url), 'utf8')).toMatch(code)
})
