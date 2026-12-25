import { type Agent, type JSON, Skill, SkillVersion } from './Models'
import { Reread } from './Reread'
import type { Event } from './Wire'

// The same rules as the web page's (src/renderer/src/components/skills): what a change to a skill
// sends, and who may follow one.

/** A skill's name, when to use it and recipe in one text: what a version keeps, to compare. */
export const skillText = (s: Pick<Skill, 'name' | 'description' | 'body'>): string => `${s.name}\n${s.description}\n\n${s.body}`

/** The server takes a change only over the revision it was made from (`expectedAt`), and refuses it over a newer one. */
export const skillParams = {
  archive: (s: Skill, archived: boolean): Record<string, JSON> => ({
    archived,
    expectedAt: s.updatedAt,
    id: s.id,
  }),
  remove: (s: Skill): Record<string, JSON> => ({ expectedAt: s.updatedAt, id: s.id }),
  restore: (s: Skill, v: SkillVersion): Record<string, JSON> => ({
    expectedAt: s.updatedAt,
    skillId: s.id,
    versionId: v.id,
  }),
}

interface Written {
  readonly name: string
  readonly description: string
  readonly body: string
  /** The agents that follow it; none: every agent. */
  readonly agents: readonly string[]
}

/** A skill being written. It holds the skill as it was opened: what arrives meanwhile doesn't move its revision. */
export class SkillForm implements Written {
  readonly name: string
  readonly description: string
  readonly body: string
  readonly agents: readonly string[]

  private constructor(
    private readonly opened: Skill | null,
    w: Written
  ) {
    this.name = w.name
    this.description = w.description
    this.body = w.body
    this.agents = w.agents
  }

  static of(skill: Skill | null): SkillForm {
    return new SkillForm(skill, skill ?? { agents: [], body: '', description: '', name: '' })
  }

  with(p: Partial<Written>): SkillForm {
    return new SkillForm(this.opened, { ...this, ...p })
  }

  get ready(): boolean {
    return [this.name, this.description, this.body].every((text) => text.trim().length > 0)
  }

  get dirty(): boolean {
    const was = SkillForm.of(this.opened)
    const before = new Set(was.agents)
    return skillText(this) !== skillText(was) || this.agents.length !== before.size || !this.agents.every((id) => before.has(id))
  }

  /** What `saveSkill` takes: only the fields a person writes. The server keeps the others as they are. */
  get params(): Record<string, JSON> {
    const written = {
      agents: [...this.agents],
      body: this.body,
      description: this.description,
      name: this.name.trim(),
    }
    return this.opened === null
      ? { skill: written }
      : { expectedAt: this.opened.updatedAt, skill: { ...written, id: this.opened.id } }
  }

  get everyone(): boolean {
    return this.agents.length === 0
  }

  /** Who can be picked: the team, and an archived agent only while it still follows the skill. */
  pickable(all: readonly Agent[]): Agent[] {
    return all.filter((a) => a.isTeam || (a.archived && this.agents.includes(a.id)))
  }

  /** For every agent, or for some: these start from who used it for being everyone's, which leaves out one in test. */
  forEveryone(on: boolean, all: readonly Agent[]): SkillForm {
    if (on || !this.everyone) return on ? this.with({ agents: [] }) : this
    const team = this.pickable(all)
    const released = team.filter((a) => a.raw.testing !== true)
    return this.with({ agents: (released.length > 0 ? released : team).map((a) => a.id) })
  }

  /** The only one left of those that can be picked. Without it the list would be empty, which means every agent. */
  isLast(id: string, all: readonly Agent[]): boolean {
    const here = this.pickable(all).filter((a) => this.agents.includes(a.id))
    return here.length === 1 && here[0]?.id === id
  }

  flip(id: string, all: readonly Agent[]): SkillForm {
    if (!this.agents.includes(id)) return this.with({ agents: [...this.agents, id] })
    return this.isLast(id, all) ? this : this.with({ agents: this.agents.filter((x) => x !== id) })
  }
}

export type SkillAction = 'edit' | 'archive' | 'unarchive' | 'remove'

/** What a person sees of the skills and may do with them: everyone reads the ones in use; the rest is an admin's. */
export class SkillLibrary {
  readonly active: readonly Skill[]
  readonly archived: readonly Skill[]

  constructor(
    skills: readonly Skill[],
    /** Writes new ones, and reads the history. */
    readonly admin: boolean
  ) {
    const named = [...skills].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    this.active = named.filter((s) => s.state === 'active')
    this.archived = admin ? named.filter((s) => s.state === 'archived') : []
  }

  find(id: string): Skill | null {
    return [...this.active, ...this.archived].find((s) => s.id === id) ?? null
  }

  /** Saving brings an archived one back into use: that is asked for by its own name. */
  actions(s: Skill): readonly SkillAction[] {
    if (!this.admin) return []
    return s.state === 'archived' ? ['unarchive', 'remove'] : ['edit', 'archive', 'remove']
  }
}

/** What came of a change. Busy: an earlier one to the same skill is still going, and this one wasn't sent. */
export type SkillChange = { readonly kind: 'done' } | { readonly kind: 'busy' } | { readonly kind: 'failed'; readonly error: unknown }

/** The skills this person sees, kept as the server has them, and the changes to them. (Skills.swift) */
export class SkillBook {
  private list: readonly Skill[] = []
  private open = true
  private readonly reads = new Reread()
  private reading: Promise<void> = Promise.resolve()
  private readonly changing = new Set<string>()

  constructor(
    private readonly request: (method: string, params: Record<string, JSON>) => Promise<JSON | null>,
    private readonly changed: () => void
  ) {}

  get skills(): readonly Skill[] {
    return this.list
  }

  /** A snapshot came, with the skills in it. */
  opened(skills: readonly Skill[]): void {
    this.open = true
    this.reads.told()
    this.list = skills
  }

  /** Signed out: nothing stays, nor what is still on its way. */
  left(): void {
    this.open = false
    this.reads.told()
    this.list = []
  }

  /**
   * News from the server that may change what this person sees. `was`: the agent as it was here.
   * Whoever lost access may not keep a skill because the read failed: what is here goes at once.
   */
  heard(e: Event, was: Agent | null = null): void {
    if (e.kind === 'skillsChanged') void this.read()
    else if (e.kind === 'people') this.withdraw()
    else if (e.kind === 'agent') {
      // An agent archived, brought back or deleted comes with no word about the skills only it follows.
      if (was === null) void this.read()
      else if (was.archived !== e.agent.archived || was.deleted !== e.agent.deleted) this.withdraw()
    }
  }

  private withdraw(): void {
    this.reads.told()
    this.list = []
    this.changed()
    void this.read()
  }

  /** The list again. It ends when what is here is from after it was asked for. A read that fails leaves what is here. */
  read(): Promise<void> {
    if (this.open && this.reads.ask()) this.reading = this.take()
    return this.reading
  }

  private async take(): Promise<void> {
    for (;;) {
      let list: Skill[] | null = null
      try {
        list = Skill.list((await this.request('listSkills', {})) ?? null)
      } catch {
        /* The next change, or the next opening, reads it again. */
      }
      const { keep, again } = this.reads.ended()
      if (this.open && keep && list !== null) {
        this.list = list
        this.changed()
      }
      if (!again || !this.open || !this.reads.ask()) return
    }
  }

  /** Throws what the server refused, for the form. Saved, it ends once the list has the new revision, which the next change goes over. */
  async save(form: SkillForm): Promise<void> {
    try {
      await this.request('saveSkill', form.params)
    } catch (e) {
      void this.read() // the one here may be from before
      throw e
    }
    await this.read()
  }

  /** The latest first. The history is the admins': for anyone else nothing is asked. */
  async versions(id: string, admin: boolean): Promise<SkillVersion[]> {
    if (!admin) return []
    return SkillVersion.list((await this.request('skillVersions', { skillId: id })) ?? null).sort((a, b) => b.at - a.at)
  }

  archive(s: Skill, archived: boolean): Promise<SkillChange> {
    return this.change(s, () => this.request('archiveSkill', skillParams.archive(s, archived)))
  }
  remove(s: Skill): Promise<SkillChange> {
    return this.change(s, () => this.request('removeSkill', skillParams.remove(s)))
  }
  restore(s: Skill, v: SkillVersion): Promise<SkillChange> {
    return this.change(s, () => this.request('restoreSkill', skillParams.restore(s, v)))
  }

  /**
   * One at a time to each skill. It stays taken until the list is here again: until then the revision
   * on screen is the one from before, and the server would refuse a second change over it.
   */
  private async change(s: Skill, go: () => Promise<unknown>): Promise<SkillChange> {
    if (this.changing.has(s.id)) return { kind: 'busy' }
    this.changing.add(s.id)
    try {
      const end = await go().then(
        (): SkillChange => ({ kind: 'done' }),
        (error: unknown): SkillChange => ({ kind: 'failed', error })
      )
      await this.read()
      return end
    } finally {
      this.changing.delete(s.id)
    }
  }
}
