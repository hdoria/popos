import { beforeEach, describe, expect, it, vi } from 'vitest'
import { Store } from '../../app/Store'
import type { Server } from '../../app/Servers'
import { Agent, type JSON, Skill, SkillVersion, Snapshot } from '../Models'
import { SkillForm, SkillLibrary, skillText } from '../Skills'
import { Event } from '../Wire'

const { call, Refused } = vi.hoisted(() => ({
  call: vi.fn(),
  Refused: class extends Error {
    constructor(readonly why: string) {
      super(why)
    }
  },
}))
vi.mock('@react-native-async-storage/async-storage', () => ({ default: { getItem: async () => null, setItem: async () => {} } }))
vi.mock('../../ui/L10n', () => ({ t: (x: string) => x }))
vi.mock('../../app/Notifications', () => ({ Notifications: { token: async () => null, leave() {} } }))
vi.mock('../../app/Offline', () => ({
  eraseOffline() {},
  Offline: class {
    pending = []
    chatPins() {
      return new Set<string>()
    }
    favorites() {
      return []
    }
    muted() {
      return []
    }
    recent() {
      return null
    }
    cache() {}
    conversations = () => new Set<string>()
    reset() {}
  },
}))
vi.mock('../Link', () => ({
  Link: class {
    call = call
    static Failure = { Refused, SignedOut: class {} }
  },
}))

const skill = (p: Partial<Skill> = {}): Skill =>
  new Skill({ id: 's', name: 'core-tests', description: 'When running the tests', body: '# Steps', agents: ['vera'], updatedAt: 10, ...p })
const agents = [
  new Agent({ id: 'vera', name: 'Vera' }),
  new Agent({ id: 'nico', name: 'Nico' }),
  new Agent({ id: 'away', name: 'Bia', archived: true }),
  new Agent({ id: 'new', name: 'Teo', raw: { testing: true } }),
]

describe('SkillForm', () => {
  it('writes a new skill, with no revision to check', () => {
    const form = SkillForm.of(null).with({ name: ' core-tests ', description: 'When running the tests', body: '# Steps' })
    expect(form.params).toEqual({ skill: { name: 'core-tests', description: 'When running the tests', body: '# Steps', agents: [] } })
  })

  it('edits only what the server keeps, over the revision it opened', () => {
    const form = SkillForm.of(skill()).with({ body: '# Other steps' })
    expect(form.params).toEqual({
      skill: { id: 's', name: 'core-tests', description: 'When running the tests', body: '# Other steps', agents: ['vera'] },
      expectedAt: 10,
    })
  })

  it('needs a name, when to use it and the recipe', () => {
    expect(SkillForm.of(skill()).ready).toBe(true)
    for (const empty of [{ name: ' ' }, { description: '\n' }, { body: '' }]) expect(SkillForm.of(skill()).with(empty).ready).toBe(false)
  })

  it('knows when something changed', () => {
    const form = SkillForm.of(skill({ agents: ['vera', 'nico'] }))
    expect(form.dirty).toBe(false)
    expect(form.with({ agents: ['nico', 'vera'] }).dirty).toBe(false)
    expect(form.with({ agents: ['vera'] }).dirty).toBe(true)
    expect(form.with({ name: 'other' }).dirty).toBe(true)
    expect(SkillForm.of(null).dirty).toBe(false)
  })
})

describe('a long recipe', () => {
  it('is noted past what the page recommends, as the page counts it', () => {
    expect(SkillForm.of(skill({ body: 'a'.repeat(10_000) })).excess).toBe(0)
    expect(SkillForm.of(skill({ body: `${'a'.repeat(9999)}🪶` })).excess).toBe(1)
  })
})

describe('who follows a skill', () => {
  const ids = (list: Agent[]) => list.map((a) => a.id)

  it('is picked among the team, and an archived agent that already follows it', () => {
    expect(ids(SkillForm.of(skill()).pickable(agents))).toEqual(['vera', 'nico', 'new'])
    expect(ids(SkillForm.of(skill({ agents: ['away'] })).pickable(agents))).toEqual(['vera', 'nico', 'away', 'new'])
  })

  it('starts from who used it when it was for everyone: not an agent still in test', () => {
    const everyone = SkillForm.of(skill({ agents: [] }))
    expect(everyone.everyone).toBe(true)
    expect(everyone.forEveryone(false, agents).agents).toEqual(['vera', 'nico'])
    expect(everyone.forEveryone(false, [agents[3]!]).agents).toEqual(['new'])
    expect(everyone.forEveryone(false, []).everyone).toBe(true)
    expect(SkillForm.of(skill()).forEveryone(true, agents).agents).toEqual([])
  })

  it('never empties the list by hand, which would mean everyone', () => {
    const one = SkillForm.of(skill())
    expect(one.isLast('vera', agents)).toBe(true)
    expect(one.flip('vera', agents).agents).toEqual(['vera'])
    const two = one.flip('nico', agents)
    expect(two.agents).toEqual(['vera', 'nico'])
    expect(two.isLast('vera', agents)).toBe(false)
    expect(two.flip('vera', agents).agents).toEqual(['nico'])
  })

  it('keeps an agent this phone does not know, and does not count it as the last', () => {
    const form = SkillForm.of(skill({ agents: ['unknown', 'vera'] }))
    expect(form.flip('nico', agents).agents).toEqual(['unknown', 'vera', 'nico'])
    expect(form.isLast('vera', agents)).toBe(true)
    expect(form.flip('vera', agents).agents).toEqual(['unknown', 'vera'])
  })
})

it('a version is told apart by its name and its description too', () => {
  const v = new SkillVersion({ id: 1, name: 'old-name', description: 'When running the tests', body: '# Steps' })
  expect(skillText(v)).not.toBe(skillText(skill()))
  expect(skillText(v)).toBe('old-name\nWhen running the tests\n\n# Steps')
})

describe('what a person may see and do', () => {
  const all = [skill(), skill({ id: 'z', name: 'a-first' }), skill({ id: 'old', state: 'archived' })]
  const ids = (list: readonly Skill[]) => list.map((s) => s.id)

  it('everyone reads the ones in use, and only that', () => {
    const member = new SkillLibrary(all, false)
    expect(ids(member.active)).toEqual(['z', 's'])
    expect(member.archived).toEqual([])
    expect(member.find('s')?.id).toBe('s')
    expect(member.find('old')).toBeNull()
    expect(member.actions(all[0]!)).toEqual([])
    expect(member.actions(all[2]!)).toEqual([])
  })

  it('an admin has the archived ones too, and edits one only while it is in use', () => {
    const admin = new SkillLibrary(all, true)
    expect(ids(admin.archived)).toEqual(['old'])
    expect(admin.find('old')?.id).toBe('old')
    expect(admin.actions(all[0]!)).toEqual(['edit', 'archive', 'remove'])
    expect(admin.actions(all[2]!)).toEqual(['unarchive', 'remove'])
  })
})

describe('the store', () => {
  type Asked = { method: string; params: Record<string, JSON>; bring(v: unknown): void; fail(e: Error): void }
  let asked: Asked[]
  let store: Store
  const raw = (s: Skill): JSON => ({ id: s.id, name: s.name, description: s.description, body: s.body, agents: s.agents, state: s.state, updatedAt: s.updatedAt })
  const two = [skill(), skill({ id: 'z', name: 'other', updatedAt: 20 })]
  const names = () => [...store.library.active, ...store.library.archived].map((s) => s.name)
  const person = (role: string): JSON => ({ id: 'me', name: 'Ana', role })
  const apply = (json: JSON) => (store as unknown as { apply(e: Event): void }).apply(Event.decode(json)!)
  const next = async (n: number) => {
    await vi.waitFor(() => expect(asked).toHaveLength(n))
    return asked[n - 1]!
  }
  const settled = () => new Promise((r) => setTimeout(r))

  /** A line with these skills, seen by someone with this role. What it asks from here on is in `asked`. */
  async function open(role = 'owner', skills = two) {
    if (store.phase === 'signedOut') store.phase = 'connecting' // signed in again
    const opening = store.reload()
    ;(await next(asked.length + 1)).bring(
      Snapshot.decode({ you: 'me', people: [person(role)], agents: [{ id: 'vera', name: 'Vera' }], skills: skills.map(raw) }),
    )
    await opening
    expect(store.phase).toBe('live')
    asked = asked.filter((a) => a.method !== 'snapshot')
  }

  beforeEach(async () => {
    asked = []
    call.mockReset()
    call.mockImplementation((method: string, a?: unknown) => {
      if (method !== 'snapshot' && !/skill/i.test(method)) return Promise.resolve(null)
      return new Promise((resolve, reject) =>
        asked.push({ method, params: typeof a === 'object' ? (a as Record<string, JSON>) : {}, bring: resolve, fail: reject }),
      )
    })
    store = new Store({ id: 's', origin: 'http://localhost', pin: null } as Server, 'test')
    await open()
  })

  it('reads the list again when the server only says that it changed', async () => {
    apply({ type: 'skills_changed' })
    const read = await next(1)
    expect([read.method, read.params]).toEqual(['listSkills', {}])
    expect(names()).toEqual(['core-tests', 'other']) // no body is not an empty list
    read.bring([raw(skill({ name: 'renamed', updatedAt: 11 }))])
    await vi.waitFor(() => expect(names()).toEqual(['renamed']))
  })

  it('takes the skills away at once when the people change, and keeps none if the read fails', async () => {
    apply({ type: 'people', people: [person('member')] })
    expect(names()).toEqual([])
    const read = await next(1)
    expect(read.method).toBe('listSkills')
    read.fail(new Error('timeout'))
    await settled()
    expect(names()).toEqual([])
    expect(store.problem).toBeNull()
  })

  it('refuses the answer of a read asked for before the people changed', async () => {
    apply({ type: 'skills_changed' })
    const before = await next(1)
    apply({ type: 'people', people: [person('member')] })
    before.bring(two.map(raw))
    const after = await next(2)
    expect(names()).toEqual([])
    after.bring([raw(two[1]!)])
    await vi.waitFor(() => expect(names()).toEqual(['other']))
  })

  it.each([
    ['archived', {}, { archived: true }],
    ['brought back', { archived: true }, {}],
    ['deleted once archived', { archived: true }, { archived: true, deleted: true }],
  ])('reads again when an agent is %s: nothing else says which skills went with it', async (_, was, now) => {
    store.agents = [new Agent({ id: 'vera', name: 'Vera', ...was })]
    apply({ type: 'agent', agent: { id: 'vera', name: 'Vera', ...now } })
    expect(names()).toEqual([])
    const read = await next(1)
    expect(read.method).toBe('listSkills')
    read.bring([raw(two[1]!)])
    await vi.waitFor(() => expect(names()).toEqual(['other']))
  })

  it('reads again for an agent this person did not have, and not for one that only changed its name', async () => {
    apply({ type: 'agent', agent: { id: 'vera', name: 'Vera Lúcia' } })
    await settled()
    expect(asked).toEqual([])
    apply({ type: 'agent', agent: { id: 'nico', name: 'Nico' } })
    expect((await next(1)).method).toBe('listSkills')
    expect(names()).toEqual(['core-tests', 'other'])
  })

  it('reads once more for news that came during a read, however much', async () => {
    apply({ type: 'skills_changed' })
    const first = await next(1)
    apply({ type: 'skills_changed' })
    apply({ type: 'skills_changed' })
    expect(asked).toHaveLength(1)
    first.bring([raw(skill({ name: 'older' }))])
    ;(await next(2)).bring([raw(skill({ name: 'newer' }))])
    await vi.waitFor(() => expect(names()).toEqual(['newer']))
    await settled()
    expect(asked).toHaveLength(2)
  })

  it('a read from before a snapshot does not replace what the snapshot brought', async () => {
    apply({ type: 'skills_changed' })
    const older = await next(1)
    const opening = store.reload()
    ;(await next(2)).bring(Snapshot.decode({ you: 'me', people: [person('owner')], skills: [raw(skill({ name: 'opening' }))] }))
    await opening
    older.bring([raw(skill({ name: 'older' }))])
    await vi.waitFor(() => expect(asked.filter((a) => a.method === 'listSkills')).toHaveLength(2))
    expect(names()).toEqual(['opening'])
  })

  it('keeps what it has when a read that takes nothing away fails', async () => {
    apply({ type: 'skills_changed' })
    ;(await next(1)).fail(new Error('timeout'))
    await settled()
    expect(names()).toEqual(['core-tests', 'other'])
    expect(store.problem).toBeNull()
  })

  it('takes no answer after signing out, and asks nothing', async () => {
    apply({ type: 'skills_changed' })
    const read = await next(1)
    store.phase = 'signedOut'
    read.bring(two.map(raw))
    await settled()
    await store.readSkills()
    expect(names()).toEqual([])
    expect(asked).toHaveLength(1)
  })

  it('shows a member neither the archived ones nor the history, and offers no change', async () => {
    const archived = [skill(), skill({ id: 'z', name: 'other', state: 'archived' })]
    await open('member', archived)
    expect(names()).toEqual(['core-tests'])
    expect(store.library.admin).toBe(false)
    expect(await store.skillVersions('s')).toEqual([])
    expect(asked).toEqual([])
    await open('admin', archived)
    expect(names()).toEqual(['core-tests', 'other'])
    expect(store.library.admin).toBe(true)
  })

  it.each([
    ['archiveSkill', (s: Store) => s.archiveSkill(skill(), true), { id: 's', archived: true, expectedAt: 10 }],
    ['removeSkill', (s: Store) => s.removeSkill(skill()), { id: 's', expectedAt: 10 }],
    ['restoreSkill', (s: Store) => s.restoreSkill(skill(), new SkillVersion({ id: 7 })), { skillId: 's', versionId: 7, expectedAt: 10 }],
  ])('sends %s over the revision on screen, then reads the list', async (method, change, params) => {
    const done = change(store)
    const sent = await next(1)
    expect([sent.method, sent.params]).toEqual([method, params])
    sent.bring(null)
    const read = await next(2)
    expect(read.method).toBe('listSkills')
    read.bring([])
    expect(await done).toBe(true)
    expect(names()).toEqual([])
  })

  describe('the form', () => {
    const LOST = new Error('the line fell')
    const REFUSED = 'It changed since it was opened.'
    const other = skill({ body: '# Theirs', updatedAt: 11 })
    const news = { name: ' Tésts  do Core ', description: 'When testing ', body: '\n# New' }
    const made = skill({ id: 'n', name: 'tests-do-core', description: 'When testing', body: '# New', agents: [], updatedAt: 30 })
    const typed = (body: string) => (f: SkillForm) => f.with({ body })
    const creating = () => {
      const desk = store.skillDesk(null)
      desk.edit((f) => f.with(news))
      return desk
    }
    const sent = () => asked.filter((a) => a.method === 'saveSkill').map((a) => a.params)

    it('saves over the revision it opened, and closes with what the server kept, without waiting for the list', async () => {
      const desk = store.skillDesk(skill({ agents: ['vera', 'unknown'] }))
      desk.edit((f) => f.with({ name: 'renamed' }))
      const done = desk.save()
      const save = await next(1)
      // An agent this phone doesn't know goes back as it came.
      expect([save.method, save.params]).toEqual([
        'saveSkill',
        { skill: { id: 's', name: 'renamed', description: 'When running the tests', body: '# Steps', agents: ['vera', 'unknown'] }, expectedAt: 10 },
      ])
      expect(desk.busy).toBe(true)
      save.bring(raw(skill({ name: 'renamed', updatedAt: 12 })))
      expect(await done).toBe(true)
      expect([desk.busy, desk.notice]).toEqual([false, null])
      // The list is still on its way, and the next change already goes over the new revision.
      expect((await next(2)).method).toBe('listSkills')
      expect(store.library.find('s')?.updatedAt).toBe(12)
      expect(names()).toEqual(['other', 'renamed'])
    })

    it('a list asked for before the save does not bring the old revision back', async () => {
      apply({ type: 'skills_changed' })
      const early = await next(1)
      const done = store.skillDesk(skill()).save()
      ;(await next(2)).bring(raw(skill({ updatedAt: 12 })))
      expect(await done).toBe(true)
      early.bring(two.map(raw))
      const late = await next(3)
      expect(store.library.find('s')?.updatedAt).toBe(12)
      late.bring([raw(skill({ updatedAt: 12 }))])
      await vi.waitFor(() => expect(names()).toEqual(['core-tests']))
    })

    it('does not put a saved skill back in what this person lost meanwhile, nor in the next session', async () => {
      const done = store.skillDesk(skill()).save()
      const save = await next(1)
      apply({ type: 'people', people: [person('member')] })
      save.bring(raw(skill({ updatedAt: 12 })))
      expect(await done).toBe(true)
      expect(names()).toEqual([])

      store.phase = 'signedOut'
      asked = []
      await open()
      const again = store.skillDesk(skill()).save()
      const old = await next(1)
      store.phase = 'signedOut'
      const opening = open('owner', [two[1]!])
      old.bring(raw(skill({ updatedAt: 12 })))
      await again
      await opening
      expect(names()).toEqual(['other'])
    })

    it('closes only with what was written while it was saving: it goes over the version just kept', async () => {
      const desk = store.skillDesk(skill())
      desk.edit(typed('# Mine'))
      const done = desk.save()
      const first = await next(1)
      desk.edit((f) => f.with({ body: '# Mine, and more', agents: ['noor'] }))
      first.bring(raw(skill({ body: '# Mine', updatedAt: 12 })))
      await vi.waitFor(() => expect(sent()).toHaveLength(2))
      expect(desk.busy).toBe(true)
      expect(sent()[1]).toMatchObject({ skill: { id: 's', body: '# Mine, and more', agents: ['noor'] }, expectedAt: 12 })
      asked.findLast((a) => a.method === 'saveSkill')!.bring(raw(skill({ body: '# Mine, and more', agents: ['noor'], updatedAt: 13 })))
      expect(await done).toBe(true)
      expect(sent()).toHaveLength(2)
    })

    it('a new skill written on while it was saving is one skill, and stays open when the rest is refused', async () => {
      const desk = creating()
      const done = desk.save()
      const first = await next(1)
      desk.edit(typed('# New, and more'))
      first.bring(raw(made))
      await vi.waitFor(() => expect(sent()).toHaveLength(2))
      expect(sent()[1]).toMatchObject({ skill: { id: 'n', body: '# New, and more' }, expectedAt: 30 })
      asked.findLast((a) => a.method === 'saveSkill')!.fail(new Refused(REFUSED))
      asked.findLast((a) => a.method === 'listSkills')!.bring([...two, made].map(raw))
      await vi.waitFor(() => expect(asked.filter((a) => a.method === 'listSkills')).toHaveLength(2))
      asked.at(-1)!.bring([...two, made].map(raw))
      expect(await done).toBe(false)
      expect([desk.notice?.kind, desk.form.body]).toEqual(['refused', '# New, and more'])
    })

    it('what is written while a lost answer is looked for goes too', async () => {
      const desk = creating()
      const done = desk.save()
      ;(await next(1)).fail(LOST)
      const look = await next(2)
      desk.edit(typed('# New, and more'))
      look.bring([...two, made].map(raw))
      const rest = await next(3)
      expect(rest.params).toMatchObject({ skill: { id: 'n', body: '# New, and more' }, expectedAt: 30 })
      rest.bring(raw({ ...made, body: '# New, and more', updatedAt: 31 } as Skill))
      expect(await done).toBe(true)
    })

    it('written on, and the answer can’t be read: it says so, and the next save looks at the server first', async () => {
      const desk = creating()
      const done = desk.save()
      const first = await next(1)
      desk.edit(typed('# New, and more'))
      first.bring(null)
      expect(await done).toBe(false)
      expect([desk.notice, desk.form.body]).toEqual([{ kind: 'unsure' }, '# New, and more'])
      const again = desk.save()
      ;(await next(2)).bring([...two, made].map(raw))
      await vi.waitFor(() => expect(asked.length).toBeGreaterThan(2))
      if (sent().length < 2) asked.at(-1)!.bring([...two, made].map(raw))
      await vi.waitFor(() => expect(sent()).toHaveLength(2))
      expect(sent()[1]).toMatchObject({ skill: { id: 'n' }, expectedAt: 30 })
      asked.findLast((a) => a.method === 'saveSkill')!.bring(raw({ ...made, body: '# New, and more', updatedAt: 31 } as Skill))
      expect(await again).toBe(true)
    })

    it('two taps send one', async () => {
      const desk = store.skillDesk(skill())
      const first = desk.save()
      expect(await desk.save()).toBe(false)
      expect(sent()).toHaveLength(1)
      asked[0]!.bring(raw(skill({ updatedAt: 12 })))
      expect(await first).toBe(true)
    })

    it('tells of the version someone else saved, keeps the text, and only goes over it when asked', async () => {
      const desk = store.skillDesk(skill())
      desk.edit(typed('# Mine'))
      const done = desk.save()
      ;(await next(1)).fail(new Refused(REFUSED))
      ;(await next(2)).bring([raw(other)])
      expect(await done).toBe(false)
      expect(desk.notice).toMatchObject({ kind: 'changed', now: { body: '# Theirs', updatedAt: 11 } })
      expect([desk.form.body, desk.busy]).toEqual(['# Mine', false])

      // Saving again without choosing is refused again: it still goes over the one it opened.
      const again = desk.save()
      const second = await next(3)
      expect(second.params.expectedAt).toBe(10)
      second.fail(new Refused(REFUSED))
      ;(await next(4)).bring([raw(other)])
      expect(await again).toBe(false)

      const over = desk.saveOver()
      expect(await desk.saveOver()).toBe(false)
      const third = await next(5)
      expect(third.params).toEqual({ skill: { id: 's', name: 'core-tests', description: 'When running the tests', body: '# Mine', agents: ['vera'] }, expectedAt: 11 })
      third.bring(raw(skill({ body: '# Mine', updatedAt: 12 })))
      expect(await over).toBe(true)
      expect(sent()).toHaveLength(3)
    })

    it('asks again when yet another version came between the choice and the save', async () => {
      const desk = store.skillDesk(skill())
      desk.edit(typed('# Mine'))
      const done = desk.save()
      ;(await next(1)).fail(new Refused(REFUSED))
      ;(await next(2)).bring([raw(other)])
      await done
      const over = desk.saveOver()
      ;(await next(3)).fail(new Refused(REFUSED))
      ;(await next(4)).bring([raw(skill({ body: '# Third', updatedAt: 15 }))])
      expect(await over).toBe(false)
      expect(desk.notice).toMatchObject({ kind: 'changed', now: { updatedAt: 15 } })
    })

    it('goes over nothing without a version to go over', async () => {
      expect(await store.skillDesk(skill()).saveOver()).toBe(false)
      expect(asked).toEqual([])
    })

    it('says that the skill was deleted meanwhile, and keeps the text', async () => {
      const desk = store.skillDesk(skill())
      desk.edit(typed('# Mine'))
      const done = desk.save()
      ;(await next(1)).fail(new Refused(REFUSED))
      ;(await next(2)).bring([])
      expect(await done).toBe(false)
      expect([desk.notice, desk.form.body]).toEqual([{ kind: 'gone' }, '# Mine'])
    })

    it('gives any other refusal in the server’s words', async () => {
      const desk = store.skillDesk(skill())
      const done = desk.save()
      ;(await next(1)).fail(new Refused('Too long.'))
      ;(await next(2)).bring(two.map(raw))
      expect(await done).toBe(false)
      expect(desk.notice).toMatchObject({ kind: 'refused', error: { why: 'Too long.' } })
    })

    it('a refusal is said even when the list does not come', async () => {
      const desk = store.skillDesk(skill())
      const done = desk.save()
      ;(await next(1)).fail(new Refused(REFUSED))
      ;(await next(2)).fail(LOST)
      expect(await done).toBe(false)
      expect(desk.notice).toMatchObject({ kind: 'refused', error: { why: REFUSED } })
    })

    it('an edit whose answer was lost, and is there, was saved: no one else changed it', async () => {
      const desk = store.skillDesk(skill({ agents: ['vera', 'nico'] }))
      desk.edit(typed('# Mine\n'))
      const done = desk.save()
      ;(await next(1)).fail(LOST)
      ;(await next(2)).bring([raw(skill({ body: '# Mine', agents: ['nico', 'vera'], updatedAt: 12 }))])
      expect(await done).toBe(true)
      expect(sent()).toHaveLength(1)
    })

    it.each([
      ['name', { name: 'core' }],
      ['description', { description: 'Always' }],
      ['recipe', { body: '# Theirs' }],
      ['agents', { agents: ['vera'] }],
      ['agent', { agents: ['vera', 'teo'] }],
      ['agents, for everyone', { agents: [] }],
      ['state', { state: 'archived' }],
    ])('an edit whose answer was lost, where the %s is another, was someone else’s change', async (_, p) => {
      const desk = store.skillDesk(skill({ agents: ['vera', 'nico'] }))
      desk.edit(typed('# Mine'))
      const done = desk.save()
      ;(await next(1)).fail(LOST)
      ;(await next(2)).bring([raw(skill({ body: '# Mine', agents: ['vera', 'nico'], updatedAt: 12, ...p }))])
      expect(await done).toBe(false)
      expect(desk.notice).toMatchObject({ kind: 'changed', now: p })
    })

    it('a new skill whose answer was lost, and is there, was made: the name isn’t someone else’s', async () => {
      const done = creating().save()
      ;(await next(1)).fail(LOST)
      ;(await next(2)).bring([...two, made].map(raw))
      expect(await done).toBe(true)
      expect(sent()).toHaveLength(1)
    })

    it('an equal skill that was here before is not the new one', async () => {
      await open('owner', [...two, made])
      const desk = creating()
      const done = desk.save()
      ;(await next(1)).fail(LOST)
      ;(await next(2)).bring([...two, made].map(raw))
      expect(await done).toBe(false)
      expect(desk.notice).toEqual({ kind: 'lost' })
    })

    it.each(['that failed', 'on its way again'])('puts the saved skill in a list from before a read %s', async (reading) => {
      const read = store.readSkills()
      ;(await next(1)).fail(LOST)
      await read
      if (reading === 'on its way again') void store.readSkills()
      const sentAt = asked.length + 1
      const done = store.skillDesk(skill()).save()
      ;(await next(sentAt)).bring(raw(skill({ updatedAt: 12 })))
      expect(await done).toBe(true)
      expect(store.library.find('s')?.updatedAt).toBe(12)
      expect(names()).toEqual(['core-tests', 'other'])
    })

    it('a saved skill alone does not pass for the list that did not come', async () => {
      apply({ type: 'people', people: [person('owner')] })
      ;(await next(1)).fail(LOST)
      await vi.waitFor(() => expect(store.library.standing).toBe('failed'))
      const done = store.skillDesk(skill()).save()
      ;(await next(2)).bring(raw(skill({ updatedAt: 12 })))
      expect(await done).toBe(true)
      expect(names()).toEqual([])
    })

    it('knows which skills were there before it makes one: an equal one is never gone over', async () => {
      apply({ type: 'people', people: [person('owner')] })
      ;(await next(1)).fail(LOST)
      await vi.waitFor(() => expect(store.library.standing).toBe('failed'))
      const desk = creating()
      const blind = desk.save()
      ;(await next(2)).fail(LOST)
      expect(await blind).toBe(false)
      expect([desk.notice, sent()]).toEqual([{ kind: 'lost' }, []])

      const done = desk.save()
      ;(await next(3)).bring([...two, made].map(raw)) // someone else's, just as this one is written
      ;(await next(4)).fail(LOST)
      ;(await next(5)).bring([...two, made].map(raw))
      expect(await done).toBe(false)
      desk.edit((f) => f.with({ name: 'another-name' }))
      const again = desk.save()
      ;(await next(6)).bring([...two, made].map(raw))
      const create = await next(7)
      expect(create.params).toEqual({ skill: { name: 'another-name', description: 'When testing ', body: '\n# New', agents: [] } })
      create.bring(raw(skill({ id: 'm', name: 'another-name', updatedAt: 40 })))
      expect(await again).toBe(true)
    })

    it('says it wasn’t saved when the answer was lost and it isn’t there', async () => {
      const desk = store.skillDesk(skill())
      desk.edit(typed('# Mine'))
      const done = desk.save()
      ;(await next(1)).fail(LOST)
      ;(await next(2)).bring(two.map(raw))
      expect(await done).toBe(false)
      expect([desk.notice, desk.form.body]).toEqual([{ kind: 'lost' }, '# Mine'])
    })

    it('not knowing, it says so, and looks at the server before sending again', async () => {
      const desk = creating()
      const done = desk.save()
      ;(await next(1)).fail(LOST)
      ;(await next(2)).fail(LOST)
      expect(await done).toBe(false)
      expect(desk.notice).toEqual({ kind: 'unsure' })

      const blind = desk.save()
      ;(await next(3)).fail(LOST)
      expect(await blind).toBe(false)
      expect([desk.notice, sent().length]).toEqual([{ kind: 'unsure' }, 1])

      const again = desk.save()
      ;(await next(4)).bring([...two, made].map(raw))
      expect(await again).toBe(true)
      expect(sent()).toHaveLength(1)
    })

    it('a new skill that was made and then written further is changed, not made twice', async () => {
      const desk = creating()
      const done = desk.save()
      ;(await next(1)).fail(LOST)
      ;(await next(2)).fail(LOST)
      await done
      desk.edit((f) => f.with({ name: 'another-name', body: '# Newer' }))
      const again = desk.save()
      ;(await next(3)).bring([...two, made].map(raw))
      const change = await next(4)
      expect(change.params).toEqual({ skill: { id: 'n', name: 'another-name', description: 'When testing ', body: '# Newer', agents: [] }, expectedAt: 30 })
      change.bring(raw(skill({ id: 'n', name: 'another-name', updatedAt: 31 })))
      expect(await again).toBe(true)
    })

    it('an answer lost that lands late is told apart when the next one is refused', async () => {
      const desk = store.skillDesk(skill())
      desk.edit(typed('# Mine'))
      const done = desk.save()
      ;(await next(1)).fail(LOST)
      ;(await next(2)).bring(two.map(raw))
      await done
      const again = desk.save()
      ;(await next(3)).bring(two.map(raw))
      ;(await next(4)).fail(new Refused(REFUSED)) // the first one landed meanwhile
      ;(await next(5)).bring([raw(skill({ body: '# Mine', updatedAt: 12 }))])
      expect(await again).toBe(true)
    })

    it('waits a few seconds for the list, not for as long as it takes', async () => {
      const desk = store.skillDesk(skill())
      const done = desk.save()
      const save = await next(1)
      vi.useFakeTimers()
      try {
        save.fail(LOST)
        await vi.advanceTimersByTimeAsync(5000)
        expect(asked).toHaveLength(2)
        expect(await done).toBe(false)
        expect([desk.notice, desk.busy]).toEqual([{ kind: 'unsure' }, false])
      } finally {
        vi.useRealTimers()
      }
    })

    it('draws again at each change of its own', async () => {
      const drawn = vi.fn()
      const desk = store.skillDesk(skill(), drawn)
      desk.edit(typed('# Mine'))
      expect(drawn).toHaveBeenCalledTimes(1)
      const done = desk.save()
      expect(drawn).toHaveBeenCalledTimes(2)
      ;(await next(1)).bring(raw(skill({ updatedAt: 12 })))
      await done
      expect(drawn).toHaveBeenCalledTimes(3)
    })
  })

  it.each([
    ['archive', (s: Store) => s.archiveSkill(skill(), true), skill({ state: 'archived', updatedAt: 11 })],
    ['delete', (s: Store) => s.removeSkill(skill()), null],
    ['restore', (s: Store) => s.restoreSkill(skill(), new SkillVersion({ id: 7, name: 'taken', description: 'Old', body: '# Old' })), skill({ description: 'Old', body: '# Old', updatedAt: 11 })],
  ])('looks at the server before saying it couldn’t %s, when the answer was lost', async (_, change, now) => {
    const there = change(store)
    ;(await next(1)).fail(new Error('the line fell'))
    ;(await next(2)).bring(now === null ? [] : [raw(now)])
    expect(await there).toBe(true)
    expect(store.problem).toBeNull()

    await open()
    asked = []
    const not = change(store)
    ;(await next(1)).fail(new Error('the line fell'))
    ;(await next(2)).bring(two.map(raw))
    expect(await not).toBe(false)
    expect(store.problem).toMatch(/^Não consegui/)
  })

  it('a list that did not come is not an empty one, until it comes', async () => {
    expect(store.library.standing).toBe('here')
    apply({ type: 'people', people: [person('owner')] })
    expect([names(), store.library.standing]).toEqual([[], 'reading'])
    ;(await next(1)).fail(new Error('timeout'))
    await vi.waitFor(() => expect(store.library.standing).toBe('failed'))

    const again = store.readSkills()
    expect(store.library.standing).toBe('reading')
    ;(await next(2)).bring([])
    await again
    expect([names(), store.library.standing]).toEqual([[], 'here'])
  })

  it('a list that did not come in one session says nothing of the next', async () => {
    const read = store.readSkills()
    ;(await next(1)).fail(new Error('timeout'))
    await read
    expect(store.library.standing).toBe('failed')
    store.phase = 'signedOut'
    asked = []
    await open('owner', [])
    expect(store.library.standing).toBe('here')
  })

  it('takes one change at a time to each skill, until the list says how it ended', async () => {
    const first = store.archiveSkill(skill(), true)
    expect(await store.archiveSkill(skill(), true)).toBe(false)
    expect(await store.removeSkill(skill())).toBe(false)
    expect(asked).toHaveLength(1)
    expect(store.problem).toBeNull()

    // Another skill goes its own way, and its failure doesn't let this one go.
    const other = store.removeSkill(two[1]!)
    const second = await next(2)
    expect(second.params).toEqual({ id: 'z', expectedAt: 20 })
    second.fail(new Refused('No.'))
    ;(await next(3)).bring(two.map(raw))
    expect(await other).toBe(false)
    expect(store.problem).toBe('Não consegui apagar. No.')
    expect(await store.archiveSkill(skill(), true)).toBe(false)

    // Changed, and the list is still to come: the one on screen is from before.
    asked[0]!.bring(null)
    const read = await next(4)
    expect(await store.archiveSkill(skill(), false)).toBe(false)
    read.bring([raw(skill({ state: 'archived', updatedAt: 11 }))])
    expect(await first).toBe(true)
    void store.archiveSkill(store.library.archived[0]!, false)
    expect((await next(5)).params).toEqual({ id: 's', archived: false, expectedAt: 11 })
  })

  it('ends a change with a list asked for after it, not with one already on its way', async () => {
    apply({ type: 'skills_changed' })
    const early = await next(1)
    const done = store.archiveSkill(skill(), true)
    ;(await next(2)).bring(null)
    await settled()
    early.bring(two.map(raw))
    ;(await next(3)).bring([raw(skill({ state: 'archived', updatedAt: 11 }))])
    expect(await done).toBe(true)
    expect(store.library.archived.map((s) => s.updatedAt)).toEqual([11])
  })

  it('reads the versions of a skill, the latest first', async () => {
    const reading = store.skillVersions('s')
    const sent = await next(1)
    expect([sent.method, sent.params]).toEqual(['skillVersions', { skillId: 's' }])
    sent.bring([{ id: 1, at: 5 }, { id: 2, at: 9 }])
    expect((await reading).map((v) => v.id)).toEqual([2, 1])
  })
})
