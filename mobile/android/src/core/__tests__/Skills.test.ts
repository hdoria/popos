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

  it('saves over the revision the form opened, and ends once the list has the new one', async () => {
    let closed = false
    const done = store.saveSkill(SkillForm.of(skill({ agents: ['vera', 'unknown'] })).with({ name: 'renamed' }))
    void done.then(() => { closed = true })
    const sent = await next(1)
    // An agent this phone doesn't know goes back as it came.
    expect([sent.method, sent.params]).toEqual([
      'saveSkill',
      { skill: { id: 's', name: 'renamed', description: 'When running the tests', body: '# Steps', agents: ['vera', 'unknown'] }, expectedAt: 10 },
    ])
    const saved = raw(skill({ name: 'renamed', updatedAt: 12 }))
    sent.bring(saved)
    const read = await next(2)
    expect(read.method).toBe('listSkills')
    await settled()
    expect(closed).toBe(false)
    read.bring([saved])
    await done
    expect(store.library.active.map((s) => s.updatedAt)).toEqual([12])
  })

  it('gives a refused save to the form at once, in the server’s words, and reads the list', async () => {
    const done = store.saveSkill(SkillForm.of(skill()))
    ;(await next(1)).fail(new Refused('It changed since it was opened.'))
    await expect(done).rejects.toMatchObject({ why: 'It changed since it was opened.' })
    ;(await next(2)).bring([raw(skill({ updatedAt: 11 }))])
    await vi.waitFor(() => expect(store.library.active.map((s) => s.updatedAt)).toEqual([11]))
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
