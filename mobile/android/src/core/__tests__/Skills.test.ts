import { beforeEach, describe, expect, it, vi } from 'vitest'
import { Store } from '../../app/Store'
import type { Server } from '../../app/Servers'
import { Agent, type JSON, Skill, SkillVersion, Snapshot } from '../Models'
import { InFlight, Reads, SkillForm, skillText } from '../Skills'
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
vi.mock('../../app/Notifications', () => ({ Notifications: { token: async () => null } }))
vi.mock('../../app/Offline', () => ({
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

it('of two reads that overlap, the one asked for last stands', () => {
  const reads = new Reads()
  const first = reads.ask()
  const second = reads.ask()
  expect(reads.keeps(second)).toBe(true)
  expect(reads.keeps(first)).toBe(false)
  // A last one that failed doesn't throw away what an earlier one brought.
  const third = reads.ask()
  reads.ask()
  expect(reads.keeps(third)).toBe(true)
})

it('one change at a time to each thing, and the end of one leaves the others', () => {
  const going = new InFlight()
  expect(going.begin('a')).toBe(true)
  expect(going.begin('a')).toBe(false)
  expect(going.begin('b')).toBe(true)
  going.end('b')
  expect(going.begin('a')).toBe(false)
  going.end('a')
  expect(going.begin('a')).toBe(true)
})

describe('the store', () => {
  type Asked = { method: string; params: Record<string, JSON>; bring(v: unknown): void; fail(e: Error): void }
  let asked: Asked[]
  let store: Store
  const raw = (s: Skill): JSON => ({ id: s.id, name: s.name, description: s.description, body: s.body, agents: s.agents, state: s.state, updatedAt: s.updatedAt })
  const apply = (json: JSON) => (store as unknown as { apply(e: Event): void }).apply(Event.decode(json)!)
  const last = () => asked[asked.length - 1]!
  const next = async (n: number) => {
    await vi.waitFor(() => expect(asked).toHaveLength(n))
    return last()
  }

  beforeEach(() => {
    asked = []
    call.mockReset()
    // As the Link: with a type, the answer comes decoded.
    call.mockImplementation((method: string, a?: unknown, b?: unknown) => {
      const type = (b ?? (typeof a === 'function' ? a : undefined)) as ((json: JSON) => unknown) | undefined
      return new Promise((resolve, reject) =>
        asked.push({
          method,
          params: typeof a === 'object' ? (a as Record<string, JSON>) : {},
          bring: (v) => resolve(typeof type === 'function' && !('decode' in type) ? type(v as JSON) : v),
          fail: reject,
        }),
      )
    })
    store = new Store({ id: 's', origin: 'http://localhost', pin: null } as Server, 'test')
    store.skills = [skill(), skill({ id: 'z', name: 'other', updatedAt: 20 })]
  })

  it('reads the list again when the server only says that it changed', async () => {
    apply({ type: 'skills_changed' })
    const read = await next(1)
    expect([read.method, read.params]).toEqual(['listSkills', {}])
    expect(store.skills.map((s) => s.id)).toEqual(['s', 'z']) // no body is not an empty list
    read.bring([raw(skill({ name: 'renamed', updatedAt: 11 }))])
    await vi.waitFor(() => expect(store.skills.map((s) => s.name)).toEqual(['renamed']))
  })

  it('reads it again when the people change: which agents this person sees decides it', async () => {
    apply({ type: 'people', people: [] })
    expect((await next(1)).method).toBe('listSkills')
  })

  it('keeps the newer of two reads, also against a snapshot asked for before', async () => {
    const opening = store.reload()
    const snapshot = await next(1)
    apply({ type: 'skills_changed' })
    const older = await next(2)
    apply({ type: 'skills_changed' })
    const newer = await next(3)
    newer.bring([raw(skill({ name: 'newer' }))])
    await vi.waitFor(() => expect(store.skills.map((s) => s.name)).toEqual(['newer']))
    older.bring([raw(skill({ name: 'older' }))])
    snapshot.bring(Snapshot.decode({ skills: [raw(skill({ name: 'opening' }))] }))
    await opening
    expect(store.phase).toBe('live')
    expect(store.skills.map((s) => s.name)).toEqual(['newer'])
  })

  it('keeps what it has when the read fails', async () => {
    apply({ type: 'skills_changed' })
    ;(await next(1)).fail(new Error('timeout'))
    await new Promise((r) => setTimeout(r))
    expect(store.skills).toHaveLength(2)
    expect(store.problem).toBeNull()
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
    expect(store.skills).toEqual([])
  })

  it('saves over the revision the form opened, and reads the list', async () => {
    const done = store.saveSkill(SkillForm.of(skill()).with({ name: 'renamed' }))
    const sent = await next(1)
    expect([sent.method, sent.params]).toEqual([
      'saveSkill',
      { skill: { id: 's', name: 'renamed', description: 'When running the tests', body: '# Steps', agents: ['vera'] }, expectedAt: 10 },
    ])
    const saved = raw(skill({ name: 'renamed', updatedAt: 12 }))
    sent.bring(saved)
    // The form closes over the skill as it is now: over the one from before, the next change would be refused.
    let closed = false
    void done.then(() => { closed = true })
    const read = await next(2)
    expect(read.method).toBe('listSkills')
    await new Promise((r) => setTimeout(r))
    expect(closed).toBe(false)
    read.bring([saved])
    await done
    expect(store.skills.map((s) => s.updatedAt)).toEqual([12])
  })

  it('gives a refused save to the form, in the server’s words', async () => {
    const done = store.saveSkill(SkillForm.of(skill()))
    ;(await next(1)).fail(new Refused('It changed since it was opened.'))
    await expect(done).rejects.toMatchObject({ why: 'It changed since it was opened.' })
  })

  it('takes one tap at a time on each skill, until the list says how it ended', async () => {
    const first = store.archiveSkill(skill(), true)
    expect(await store.archiveSkill(skill(), true)).toBe(false)
    expect(await store.removeSkill(skill())).toBe(false)
    expect(asked).toHaveLength(1)

    // Another skill goes its own way, and its failure doesn't let this one go.
    const other = store.removeSkill(skill({ id: 'z', updatedAt: 20 }))
    const second = await next(2)
    expect(second.params).toEqual({ id: 'z', expectedAt: 20 })
    second.fail(new Refused('No.'))
    ;(await next(3)).bring(store.skills.map(raw))
    expect(await other).toBe(false)
    expect(store.problem).toBe('Não consegui apagar. No.')
    expect(await store.archiveSkill(skill(), true)).toBe(false)

    // Changed, and the list is still to come: the one on screen is from before.
    asked[0]!.bring(null)
    const read = await next(4)
    expect(await store.archiveSkill(skill(), false)).toBe(false)
    read.bring([raw(skill({ state: 'archived', updatedAt: 11 }))])
    expect(await first).toBe(true)
    void store.archiveSkill(store.skills[0]!, false)
    expect((await next(5)).params).toEqual({ id: 's', archived: false, expectedAt: 11 })
  })

  it('reads the versions of a skill, the latest first', async () => {
    const reading = store.skillVersions('s')
    const sent = await next(1)
    expect([sent.method, sent.params]).toEqual(['skillVersions', { skillId: 's' }])
    sent.bring([{ id: 1, at: 5 }, { id: 2, at: 9 }])
    expect((await reading).map((v) => v.id)).toEqual([2, 1])
  })
})
