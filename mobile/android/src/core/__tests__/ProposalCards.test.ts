import { describe, expect, test } from 'vitest'
import type { JSON } from '../Models'
import { cardOf, editableTexts, reworded, sightOf, ToolProposal, wrongText } from '../Proposals'
import { ReplyBook, AgentReply } from '../Replies'

type Fields = Record<string, JSON>

const TOOLS: Record<string, Fields> = {
  create_channel: { channelName: 'launch', channelTopic: 'All of the launch' },
  create_task: { title: 'Call the printer', notes: 'Ask for\ntwo proofs', due: '2026-12-31', byAgent: true },
  create_routine: { name: 'Morning news', prompt: 'Sum up the news', schedule: { days: [1, 2, 3, 4, 5], time: '09:00', times: ['09:00', '18:30'] } },
  create_wiki_page: { title: 'Holidays', body: '# Holidays\n[here](https://example.com)' },
  edit_wiki_page: { title: 'Holidays', before: 'Closed on Monday', after: 'Closed on Friday' },
  create_document: { name: 'plan.md', content: 'The plan', folder: 'Team / Plans', folderId: 'f1' },
  remember: { text: 'They prefer short answers' },
  service_propose: { service: 'Mail', call: 'send_message', arguments: '{\n  "to": "a@example.com"\n}' },
}
const proposal = (tool: string, more: Fields = {}): ToolProposal =>
  ToolProposal.decode({ id: 'p', tool, status: 'pending', state: 'pending', createdAt: 1, expiresAt: 9, ...TOOLS[tool], ...more })
const fields = (p: ToolProposal) => cardOf(p)?.fields.map((f) => [f.kind, 'text' in f ? f.text : 'day' in f ? f.day : f.times])
const without = (tool: string, key: string): ToolProposal => {
  const { [key]: _, ...rest } = TOOLS[tool]
  return ToolProposal.decode({ id: 'p', tool, status: 'pending', createdAt: 1, expiresAt: 9, ...rest })
}

describe('what a proposal shows before it is decided', () => {
  test('a channel: its name, its topic and who is in it', () => {
    expect(fields(proposal('create_channel'))).toEqual([['channel', 'launch'], ['topic', 'All of the launch']])
    expect(cardOf(proposal('create_channel'))?.notes).toEqual(['channelOnlyYou'])
  })

  test('a to-do whole, with its day and who does it', () => {
    expect(fields(proposal('create_task'))).toEqual([['task', 'Call the printer'], ['details', 'Ask for\ntwo proofs'], ['due', '2026-12-31']])
    expect(cardOf(proposal('create_task'))?.notes).toEqual(['taskByAgent', 'taskOnlyYou'])
    expect(cardOf(without('create_task', 'byAgent'))?.notes).toEqual(['taskUnassigned', 'taskOnlyYou'])
  })

  test('a routine: what it is asked and every time it runs', () => {
    expect(fields(proposal('create_routine'))).toEqual([
      ['routine', 'Morning news'],
      ['when', { on: { kind: 'weekdays' }, at: ['09:00', '18:30'] }],
      ['request', 'Sum up the news'],
    ])
    const on = (schedule: Fields) => {
      const when = cardOf(proposal('create_routine', { schedule }))?.fields[1]
      return when?.kind === 'when' ? when.times.on : undefined
    }
    expect(on({ days: [0, 1, 2, 3, 4, 5, 6], time: '09:00' })).toEqual({ kind: 'everyDay' })
    expect(on({ days: [6, 0], time: '09:00' })).toEqual({ kind: 'weekends' })
    expect(on({ days: [5, 2], time: '09:00' })).toEqual({ kind: 'days', days: [2, 5] })
    expect(on({ days: [0, 1, 2, 3, 4, 5, 6], monthDay: 31, time: '09:00' })).toEqual({ kind: 'monthDay', day: 31 })
    expect(on({ days: [4], date: '2026-12-31', once: true, time: '09:00' })).toEqual({ kind: 'date', date: '2026-12-31' })
  })

  test('a new page, in plain text as the wiki would keep it', () => {
    expect(fields(proposal('create_wiki_page'))).toEqual([['page', 'Holidays'], ['pageText', '# Holidays\n[here](https://example.com)']])
  })

  test('a change to a page: the lines that go and those that come in, also when nothing does', () => {
    expect(fields(proposal('edit_wiki_page'))).toEqual([['page', 'Holidays'], ['before', 'Closed on Monday'], ['after', 'Closed on Friday']])
    expect(fields(proposal('edit_wiki_page', { after: '' }))?.[2]).toEqual(['after', ''])
    expect(cardOf(proposal('edit_wiki_page'))?.notes).toEqual(['pageRest', 'pageEveryone'])
  })

  test('a document: its folder, or that it is out of their sight', () => {
    expect(fields(proposal('create_document'))).toEqual([['document', 'plan.md'], ['folder', 'Team / Plans'], ['documentText', 'The plan']])
    expect(cardOf(proposal('create_document', { waits: true }))?.notes).toEqual(['documentWaits', 'documentReaders'])
    expect(cardOf(without('create_document', 'folder'))?.notes).toEqual(['documentNoFolder', 'documentReaders'])
  })

  test('a memory: exactly its words', () => {
    expect(fields(proposal('remember'))).toEqual([['memory', 'They prefer short answers']])
  })

  test('a call to a service: which, what it runs and all that leaves', () => {
    expect(fields(proposal('service_propose'))).toEqual([['service', 'Mail'], ['action', 'send_message'], ['sent', '{\n  "to": "a@example.com"\n}']])
    for (const [before, note] of [
      [{ ranCode: true }, 'serviceAfterCode'],
      [{ readOutside: true }, 'serviceAfterReading'],
      [{ ranCode: true, readOutside: true }, 'serviceAfterBoth'],
    ] as const) {
      const p = proposal('service_propose', before)
      expect([p.decidable, cardOf(p)?.notes]).toEqual([true, ['serviceAccount', 'serviceExactly', note]])
    }
  })

  test('a long one asks to be read whole before it can be approved', () => {
    expect(cardOf(proposal('remember'))?.long).toBe(false)
    expect(cardOf(proposal('remember', { text: 'word '.repeat(80) }))?.long).toBe(true)
    expect(cardOf(proposal('create_wiki_page', { body: 'a\n'.repeat(12) }))?.long).toBe(true)
  })

  describe.each(Object.keys(TOOLS))('%s, on screen', (tool) => {
    const long = (more = 'word ') => {
      const key = Object.keys(TOOLS[tool]).find((k) => ['channelTopic', 'notes', 'prompt', 'body', 'after', 'content', 'text', 'arguments'].includes(k))!
      return proposal(tool, { [key]: more.repeat(80) })
    }
    const words = (p: ToolProposal) => cardOf(p)!.words

    test('short, it is all there and can be approved', () => {
      expect(sightOf(proposal(tool), null)).toEqual({ lines: undefined, approve: true })
    })

    test('cut, it cannot be approved until it is opened whole', () => {
      const cut = sightOf(long(), null)
      expect(cut.lines).toBeGreaterThan(0)
      expect(cut.approve).toBe(false)
      expect(sightOf(long(), words(long()))).toEqual({ lines: undefined, approve: true })
    })

    test('with other words than those that were opened, it is unread again', () => {
      expect(sightOf(long('other '), words(long())).approve).toBe(false)
      expect(sightOf(long('other '), words(long())).lines).toBeGreaterThan(0)
    })

    test('decided, it is shown and not approved', () => {
      expect(sightOf(proposal(tool, { status: 'done' }), null)).toEqual({ lines: undefined, approve: false })
    })
  })

  test('the same words in another field, or written with other characters, are other words', () => {
    const page = (before: string, after: string) => cardOf(proposal('edit_wiki_page', { before, after }))!.words
    expect(page('a\nb', 'c')).not.toBe(page('a', 'b\nc'))
    expect(page('a', 'é')).not.toBe(page('a', 'e\u0301'))
    const at = (time: string) => cardOf(proposal('create_routine', { schedule: { days: [1], time } }))!.words
    expect(at('09:00')).not.toBe(at('10:00'))
  })

  test('is named in short by its first field', () => {
    expect(Object.keys(TOOLS).map((tool) => cardOf(proposal(tool))!.brief)).toEqual([
      'launch', 'Call the printer', 'Morning news', 'Holidays', 'Holidays', 'plan.md', 'They prefer short answers', 'Mail',
    ])
    expect(cardOf(proposal('remember', { text: ' one\n\ttwo ' }))!.brief).toBe('one two')
    expect(cardOf(proposal('remember', { text: '\u{1F600}'.repeat(81) }))!.brief).toBe('\u{1F600}'.repeat(80) + '…')
  })

  test('one this phone cannot show whole is never approved', () => {
    expect(sightOf(proposal('remember', { alsoTells: 'everyone' }), null).approve).toBe(false)
  })
})

describe('a proposal this phone cannot show whole', () => {
  test('of a tool it does not know waits, and is not for deciding here', () => {
    const p = ToolProposal.decode({ id: 'p', tool: 'delete_everything', status: 'pending', createdAt: 1, expiresAt: 9, what: 'all' })
    expect([p.waits, p.decidable, cardOf(p)]).toEqual([true, false, null])
  })

  test.each(Object.keys(TOOLS))('%s with a field it does not know is not for deciding here', (tool) => {
    expect(proposal(tool).decidable).toBe(true)
    expect(proposal(tool, { alsoTells: 'everyone' }).decidable).toBe(false)
  })

  test.each([
    ['create_channel', 'channelName'], ['create_task', 'title'], ['create_routine', 'prompt'], ['create_routine', 'name'], ['create_routine', 'schedule'],
    ['create_wiki_page', 'body'], ['create_wiki_page', 'title'], ['edit_wiki_page', 'before'], ['edit_wiki_page', 'after'], ['create_document', 'content'],
    ['create_document', 'name'], ['remember', 'text'], ['service_propose', 'service'], ['service_propose', 'call'], ['service_propose', 'arguments'],
  ])('%s without its %s is not for deciding here', (tool, key) => {
    const p = without(tool, key)
    expect([p.waits, p.decidable]).toEqual([true, false])
  })

  test.each<[string, JSON]>([
    ['another key', { days: [1], time: '09:00', until: '2027-01-01' }],
    ['a time that is not one', { days: [1], time: '9h' }],
    ['no day', { days: [], time: '09:00' }],
    ['a day that does not exist', { days: [7], time: '09:00' }],
    ['once with no date', { days: [1], time: '09:00', once: true }],
    ['a date that repeats', { days: [4], time: '09:00', date: '2026-12-31' }],
    ['a date that does not exist', { days: [4], time: '09:00', date: '2026-02-31', once: true }],
  ])('a routine with %s in its times is not for deciding here', (_, schedule) => {
    expect(proposal('create_routine', { schedule }).decidable).toBe(false)
  })

  test('a field of another kind is not read as if it were missing', () => {
    expect(proposal('create_task', { notes: { text: 'hidden' } }).decidable).toBe(false)
    expect(proposal('create_document', { waits: 'yes' }).decidable).toBe(false)
  })

  test('one without an id still says it is there', () => {
    const r = AgentReply.decode({ id: 'r', proposal: { tool: 'remember', status: 'pending', text: 'x' } })
    expect([r.proposal?.waits, r.proposal?.decidable]).toEqual([true, false])
  })
})

describe('how a proposal ended', () => {
  const ending = (tool: string, status: string, more: Fields = {}) => proposal(tool, { status, ...more }).ending

  test('says it of each tool', () => {
    expect(Object.keys(TOOLS).map((tool) => ending(tool, 'done'))).toEqual([
      'channelDone', 'taskDone', 'routineDone', 'pageDone', 'pageDone', 'documentDone', 'memoryDone', 'serviceDone',
    ])
    expect(ending('create_document', 'done', { waits: true })).toBe('documentDoneWaits')
    expect(Object.keys(TOOLS).map((tool) => ending(tool, 'failed'))).toEqual([
      'channelFailed', 'taskFailed', 'routineFailed', 'pageFailed', 'pageEditFailed', 'documentFailed', 'memoryFailed', 'serviceFailed',
    ])
    expect(Object.keys(TOOLS).map((tool) => ending(tool, 'expired'))).toEqual([
      'expiredCreated', 'expiredCreated', 'expiredCreated', 'expiredSaved', 'expiredSaved', 'expiredSaved', 'expiredKept', 'expiredSent',
    ])
    expect(['running', 'unknown', 'reconnected', 'blocked', 'changed'].map((s) => ending('service_propose', s))).toEqual([
      'serviceRunning', 'serviceUnknown', 'serviceReconnected', 'serviceBlocked', 'serviceChanged',
    ])
    expect([ending('edit_wiki_page', 'changed'), ending('create_document', 'changed')]).toEqual(['pageChanged', 'documentChanged'])
  })

  test('one still waiting has not ended, and a way this phone does not know is said to be so', () => {
    expect(ending('remember', 'pending')).toBeNull()
    expect(ending('remember', 'postponed')).toBe('unseen')
    expect(ending('new_tool', 'done')).toBe('unseen')
    expect(proposal('remember', { status: 'postponed' }).decidable).toBe(false)
  })
})

describe('changing the words before approving', () => {
  const channel = proposal('create_channel', { editable: { tool: 'create_channel', args: { name: 'launch', topic: 'All of the launch' } } })
  const task = proposal('create_task', { editable: { tool: 'create_task', args: { title: 'Call the printer', notes: 'Ask for\ntwo proofs', due: '2026-12-31', byAgent: true } } })
  const sent = { to: 'a@example.com', tags: ['x', ''], n: 2 }
  const service = proposal('service_propose', { arguments: globalThis.JSON.stringify(sent, null, 2), editable: { tool: 'service_propose', args: { arguments: sent } } })

  test('only where the server says so, and never once decided', () => {
    expect(editableTexts(proposal('create_task'))).toEqual([])
    expect(editableTexts(proposal('remember', { editable: { tool: 'remember', args: { text: 'x' } } }))).toEqual([])
    expect(editableTexts(proposal('create_channel', { status: 'done', editable: { tool: 'create_channel', args: { name: 'launch' } } }))).toEqual([])
    expect(editableTexts(channel).map((f) => [f.at, f.text, f.optional])).toEqual([['name', 'launch', false], ['topic', 'All of the launch', true]])
    expect(editableTexts(task).map((f) => f.at)).toEqual(['title', 'notes'])
    expect(editableTexts(service).map((f) => [f.at, f.label, f.text])).toEqual([['/to', 'to', 'a@example.com'], ['/tags/0', 'tags › 0', 'x'], ['/tags/1', 'tags › 1', '']])
  })

  test('not when what may change is not what the card shows', () => {
    expect(editableTexts(proposal('create_task', { editable: { tool: 'create_task', args: { title: 'Another' } } }))).toEqual([])
    expect(editableTexts(proposal('service_propose', { editable: { tool: 'service_propose', args: { arguments: { to: 'b@example.com' } } } }))).toEqual([])
  })

  test('the card reads as it would run, and only what changed is sent', () => {
    const c = reworded(channel, { name: '#Lançamento de Verão', topic: '' })
    expect(c?.texts).toEqual({ name: 'lancamento-de-verao', topic: '' })
    expect(fields(c!.proposal)).toEqual([['channel', 'lancamento-de-verao']])
    const k = reworded(task, { title: '  Call\nher ', notes: 'Ask for\ntwo proofs' })
    expect(k?.texts).toEqual({ title: 'Call her' })
    expect(fields(k!.proposal)?.[2]).toEqual(['due', '2026-12-31'])
    const s = reworded(service, { '/to': 'c@example.com' })
    expect(s?.texts).toEqual({ '/to': 'c@example.com' })
    expect(fields(s!.proposal)?.[2]).toEqual(['sent', globalThis.JSON.stringify({ ...sent, to: 'c@example.com' }, null, 2)])
    expect(reworded(task, { title: 'Call the printer' })?.texts).toEqual({})
  })

  test('what was read before a call is still said with other words in it', () => {
    const args = { arguments: { to: 'a@example.com' } }
    const p = proposal('service_propose', { ranCode: true, readOutside: true, editable: { tool: 'service_propose', args } })
    expect(cardOf(reworded(p, { '/to': 'c@example.com' })!.proposal)?.notes).toContain('serviceAfterBoth')
  })

  test('a text that cannot be used says which one', () => {
    expect(reworded(channel, { name: '!!!' })).toBeNull()
    expect(wrongText(channel, { name: '!!!', topic: 'x' })).toBe('name')
    expect(wrongText(task, { title: 'fine', notes: 'x'.repeat(8001) })).toBe('notes')
    expect(reworded(task, { title: '  ' })).toBeNull()
    expect(reworded(service, { '/to': ' ' })).toBeNull()
    expect(reworded(service, { '/tags/1': ' ' })).not.toBeNull()
    expect(reworded(service, { '/n': '3' })).toBeNull()
  })

  test('a text the server took from the agent is not in the way of changing another', () => {
    const args = { body: 'Hi', separator: ' ', long: 'x'.repeat(8001) }
    const p = proposal('service_propose', { arguments: globalThis.JSON.stringify(args, null, 2), editable: { tool: 'service_propose', args: { arguments: args } } })
    expect(wrongText(p, { '/body': 'Hello', '/separator': ' ', '/long': args.long })).toBeNull()
    expect(reworded(p, { '/body': 'Hello', '/separator': ' ' })?.texts).toEqual({ '/body': 'Hello' })
    expect(fields(reworded(p, { '/body': 'Hello' })!.proposal)?.[2]).toEqual(['sent', globalThis.JSON.stringify({ ...args, body: 'Hello' }, null, 2)])
    expect(wrongText(p, { '/separator': '  ' })).toBe('/separator')
  })

  test('two ways of writing a letter are two texts', () => {
    const p = proposal('create_task', { title: 'caf\u00E9', notes: undefined!, editable: { tool: 'create_task', args: { title: 'caf\u00E9' } } })
    expect(reworded(p, { title: 'cafe\u0301' })?.texts).toEqual({ title: 'cafe\u0301' })
    expect(editableTexts(proposal('create_task', { title: 'caf\u00E9', notes: undefined!, editable: { tool: 'create_task', args: { title: 'cafe\u0301' } } }))).toEqual([])
  })

  test('words are tidied as the server keeps them, which refuses any other', () => {
    const title = (text: string) => reworded(task, { title: text })?.texts.title
    const notes = (text: string) => reworded(task, { notes: text })?.texts.notes
    const to = (text: string) => reworded(service, { '/to': text })?.texts['/to']
    expect(title('Pay\u202E now\u200B\u0007')).toBe('Pay now')
    expect(title('x\u200D\u200D\u200Dy \u{1F468}\u200D\u{1F469} \u2764\uFE0F')).toBe('x\u200Dy \u{1F468}\u200D\u{1F469} \u2764\uFE0F')
    expect(reworded(channel, { topic: 'All\u2060 of\u0000it\u2028now' })?.texts).toEqual({ topic: 'All of it now' })
    expect(notes('a\u00AD\u0001b\r\n\uE000\n\uFFFC\nc')).toBe('a b\n\nc')
    expect(to('a\u202Eb\u0007\tc\u2028d ')).toBe('ab\tc\nd ')
    expect(wrongText(task, { title: '\u200B' })).toBe('title')
    expect(wrongText(task, { title: 'null' })).toBe('title')
    expect(wrongText(service, { '/to': '\u202E' })).toBe('/to')
    expect(wrongText(service, { '/to': '\uFE0F' })).toBe('/to')
  })

  test('what nobody would see in a call shows as its code', () => {
    const args = { to: 'a@example.com' }
    const p = proposal('service_propose', { arguments: globalThis.JSON.stringify(args, null, 2), editable: { tool: 'service_propose', args: { arguments: args } } })
    expect(fields(reworded(p, { '/to': 'a\u200Db\u{1F600}\uFE0F' })!.proposal)?.[2]).toEqual(['sent', '{\n  "to": "a\\u{200D}b\u{1F600}\uFE0F"\n}'])
  })
})

describe('the proposals of a conversation', () => {
  const reply = (id: string, status: string, tool = 'create_task', more: Fields = {}) =>
    AgentReply.decode({ id: 'r' + id, agentId: 'a', conversationId: 'c', status: 'done', ...more, proposal: { id, tool, status, createdAt: Number(id), expiresAt: 9, ...TOOLS[tool] } })
  const book = (...list: AgentReply[]) => {
    const b = new ReplyBook()
    b.open({ available: true, paused: false })
    b.heard('c', list)
    return b
  }

  test.each([...Object.keys(TOOLS), 'new_tool'])('%s waits with the others', (tool) => {
    expect(book(reply('1', 'pending', tool)).proposed().map((r) => r.proposal?.tool)).toEqual([tool])
  })

  test('one that ends anywhere changes here by the news alone, and stays until it is closed', () => {
    const b = book(reply('2', 'pending'), reply('1', 'pending'))
    expect(b.ended('c')).toBeNull()
    b.heard('c', [reply('2', 'expired'), reply('1', 'pending')])
    expect(b.proposed('c').map((r) => r.id)).toEqual(['r1'])
    expect(b.ended('c')?.proposal?.ending).toBe('expiredCreated')
    b.close('2')
    expect(b.ended('c')).toBeNull()
  })

  test('one that had ended before this phone saw it wait says nothing over the field', () => {
    const b = book(reply('1', 'done'))
    expect(b.ended('c')).toBeNull()
    expect(b.allEnded().map((r) => r.id)).toEqual(['r1'])
  })

  test('one withdrawn with its message goes', () => {
    const b = book(reply('1', 'pending'))
    b.heard('c', [AgentReply.decode({ id: 'r1', agentId: 'a', conversationId: 'c', status: 'done' })])
    expect([b.proposed(), b.ended('c')]).toEqual([[], null])
  })

  test('of two reads on their way, the one asked for later stays', () => {
    const b = book(reply('1', 'pending'))
    const [older, newer] = [b.reading(), b.reading()]
    expect(b.read('c', newer, [reply('1', 'done')])).toBe(true)
    expect(b.read('c', older, [reply('1', 'pending')])).toBe(false)
    expect(b.proposed()).toEqual([])
  })
})
