import { refused } from './InviteDesk'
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

/** A name as the server keeps it (skillName in src/core/postgres/skills.ts). */
const keptName = (name: string): string =>
  name.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40)

interface Written {
  readonly name: string
  readonly description: string
  readonly body: string
  /** The agents that follow it; none: every agent. */
  readonly agents: readonly string[]
}

/** A skill being written. It holds the skill as it was opened: what arrives meanwhile doesn't move its revision. */
export class SkillForm implements Written {
  /** Past this many characters the page notes that a recipe is long (RECOMMENDED_SKILL_BODY_LENGTH in src/shared/skills.ts). */
  static readonly RECOMMENDED = 10_000

  readonly name: string
  readonly description: string
  readonly body: string
  readonly agents: readonly string[]

  private constructor(
    readonly opened: Skill | null,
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

  /** The same text, over this version of the skill. */
  over(skill: Skill): SkillForm {
    return new SkillForm(skill, this)
  }

  /** What is written is the same in both. */
  same(as: SkillForm): boolean {
    return this.name === as.name && this.description === as.description && this.body === as.body
      && this.agents.length === as.agents.length && this.agents.every((id, i) => id === as.agents[i])
  }

  /** This skill, as the server has it, says what is written here. */
  isIn(s: Skill): boolean {
    const followers = new Set(this.agents)
    return s.state === 'active' && s.name === keptName(this.name)
      && s.description.trim() === this.description.trim() && s.body.trim() === this.body.trim()
      && new Set(s.agents).size === followers.size && s.agents.every((id) => followers.has(id))
  }

  /** How many characters the recipe has past what is recommended. */
  get excess(): number {
    return Math.max(0, this.body.length - SkillForm.RECOMMENDED)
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

/** Whether the list here is the server's: it is on its way, or it didn't come. Only one that is here may be called empty. */
export type SkillsStanding = 'here' | 'reading' | 'failed'

export type SkillAction = 'edit' | 'archive' | 'unarchive' | 'remove'

/** What a person sees of the skills and may do with them: everyone reads the ones in use; the rest is an admin's. */
export class SkillLibrary {
  readonly active: readonly Skill[]
  readonly archived: readonly Skill[]

  constructor(
    skills: readonly Skill[],
    /** Writes new ones, and reads the history. */
    readonly admin: boolean,
    readonly standing: SkillsStanding = 'here'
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
  /** Whether `skills` is the server's list. */
  standing: SkillsStanding = 'reading'
  private list: readonly Skill[] = []
  /** `skills` came from the server, though maybe before a read that failed: one saved has its place in it. */
  private known = false
  private open = true
  /** Goes up when what this person may see is another: what was asked before has no place here. */
  private view = 0
  private readonly reads = new Reread()
  private reading: Promise<boolean> = Promise.resolve(false)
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
    this.anew(skills, 'here')
  }

  /** Signed out: nothing stays, nor what is still on its way. */
  left(): void {
    this.open = false
    this.anew([], 'reading')
  }

  private anew(skills: readonly Skill[], standing: SkillsStanding): void {
    this.view++
    this.reads.told()
    this.list = skills
    this.known = standing === 'here'
    this.standing = standing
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
    this.anew([], 'reading')
    this.changed()
    void this.read()
  }

  /**
   * The list again. It ends when what is here is from after it was asked for: true. A read that fails leaves
   * what is here, and says so in `standing`: false.
   */
  read(): Promise<boolean> {
    if (!this.open) return Promise.resolve(false)
    if (this.reads.ask()) {
      if (this.standing === 'failed') {
        this.standing = 'reading'
        this.changed()
      }
      this.reading = this.take()
    }
    return this.reading
  }

  private async take(): Promise<boolean> {
    for (;;) {
      let list: Skill[] | null = null
      try {
        list = Skill.list((await this.request('listSkills', {})) ?? null)
      } catch {
        /* The next change, or the next opening, reads it again. */
      }
      const { keep, again } = this.reads.ended()
      if (!this.open) return false
      const came = keep && list !== null
      if (came && list !== null) this.list = list
      const more = again && this.reads.ask()
      if (came) {
        this.known = true
        this.standing = 'here'
      } else if (!more) this.standing = 'failed'
      if (came || !more) this.changed()
      if (!more) return came
    }
  }

  /**
   * Throws what the server refused, for the form. The skill comes back as it was kept, and is here at once:
   * the next change goes over its revision, and no one waits for the list. Null: the answer can't be read.
   */
  async save(form: SkillForm): Promise<Skill | null> {
    const { view } = this
    const answer = await this.request('saveSkill', form.params)
    let saved: Skill | null = null
    try {
      saved = Skill.decode(answer)
    } catch {
      /* The list that follows has it. */
    }
    if (saved !== null && this.view === view && this.known) this.keep(saved)
    void this.read()
    return saved
  }

  private keep(saved: Skill): void {
    if (this.list.some((s) => s.id === saved.id && s.updatedAt >= saved.updatedAt)) return
    this.reads.told()
    this.list = [...this.list.filter((s) => s.id !== saved.id), saved]
    this.changed()
  }

  /** The latest first. The history is the admins': for anyone else nothing is asked. */
  async versions(id: string, admin: boolean): Promise<SkillVersion[]> {
    if (!admin) return []
    return SkillVersion.list((await this.request('skillVersions', { skillId: id })) ?? null).sort((a, b) => b.at - a.at)
  }

  archive(s: Skill, archived: boolean): Promise<SkillChange> {
    return this.change(s, () => this.request('archiveSkill', skillParams.archive(s, archived)),
      (now) => now !== undefined && (now.state === 'archived') === archived)
  }
  remove(s: Skill): Promise<SkillChange> {
    return this.change(s, () => this.request('removeSkill', skillParams.remove(s)), (now) => now === undefined)
  }
  restore(s: Skill, v: SkillVersion): Promise<SkillChange> {
    // Not its name, which stays when another skill took the old one.
    return this.change(s, () => this.request('restoreSkill', skillParams.restore(s, v)),
      (now) => now !== undefined && now.description === v.description && now.body === v.body)
  }

  /**
   * One at a time to each skill. It stays taken until the list is here again: until then the revision
   * on screen is the one from before, and the server would refuse a second change over it.
   * `made`: the skill in that list is as this change leaves it, for when the answer itself was lost.
   */
  private async change(s: Skill, go: () => Promise<unknown>, made: (now: Skill | undefined) => boolean): Promise<SkillChange> {
    if (this.changing.has(s.id)) return { kind: 'busy' }
    this.changing.add(s.id)
    try {
      const end = await go().then(
        (): SkillChange => ({ kind: 'done' }),
        (error: unknown): SkillChange => ({ kind: 'failed', error })
      )
      const read = await this.read()
      if (end.kind !== 'failed' || refused(end.error) || !read) return end
      const now = this.list.find((x) => x.id === s.id)
      return now?.updatedAt !== s.updatedAt && made(now) ? { kind: 'done' } : end
    } finally {
      this.changing.delete(s.id)
    }
  }
}

/** Why a form is still open after a save, for the person who wrote it. What is written stays in every case. */
export type SkillNotice =
  /** The skill has another version, `now`: they may see it, and save over it. */
  | { readonly kind: 'changed'; readonly now: Skill }
  /** The skill was deleted. */
  | { readonly kind: 'gone' }
  /** The server's no. */
  | { readonly kind: 'refused'; readonly error: unknown }
  /** It isn't on the server: the answer was lost, or a new one wasn't sent because the list didn't come. */
  | { readonly kind: 'lost' }
  /** The answer was lost, and so was the look at the server: it may be there. */
  | { readonly kind: 'unsure' }

/** What came of a read, or false when it takes longer than this. */
const within = (ms: number, read: Promise<boolean>): Promise<boolean> =>
  new Promise((done) => {
    const late = setTimeout(() => done(false), ms)
    void read.then((came) => {
      clearTimeout(late)
      done(came)
    })
  })

/** A skill being written, and its way to the server. The screens draw what it says; `changed` tells them to. (Skills.swift) */
export class SkillDesk {
  /** How long a form waits to know what the server has, in milliseconds. */
  static readonly LOOK = 5000

  form: SkillForm
  notice: SkillNotice | null = null
  busy = false
  /** What was sent and never answered: it may be there, or still land. */
  private unanswered: SkillForm[] = []
  /** The skills from before a new one was first sent: none of them is it. */
  private before: ReadonlySet<string> | null = null

  constructor(
    private readonly book: SkillBook,
    existing: Skill | null,
    private readonly changed: () => void = () => {}
  ) {
    this.form = SkillForm.of(existing)
  }

  edit(write: (form: SkillForm) => SkillForm): void {
    this.form = write(this.form)
    this.changed()
  }

  /**
   * True: all that is written is on the server, and the form may close. Otherwise `notice` says why not. The screen
   * takes nothing meanwhile, but what was typed just before still comes (a word the keyboard was completing): it goes too.
   */
  async save(): Promise<boolean> {
    if (this.busy) return false
    this.busy = true
    this.notice = null
    this.changed()
    this.notice = await this.send()
    this.busy = false
    this.changed()
    return this.notice === null
  }

  /** Over the version the notice tells of. Only the person asks for it, and only over that one: a newer one is told of again. */
  async saveOver(): Promise<boolean> {
    if (this.notice?.kind !== 'changed') return false
    this.form = this.form.over(this.notice.now)
    return this.save()
  }

  private async send(): Promise<SkillNotice | null> {
    if (this.form.opened === null && this.before === null) {
      // From an older list, or none, someone else's equal one would pass for this one: nothing is sent before it is known.
      if (this.book.standing !== 'here' && !(await this.look())) return { kind: 'lost' }
      this.before = new Set(this.book.skills.map((s) => s.id))
    }
    if (this.unanswered.length > 0) {
      // Sending first would make a new skill twice, or read this person's own change as someone else's.
      if (!(await this.look())) return { kind: 'unsure' }
      if (this.landed() === 'this') return null
    }
    let again = false
    for (;;) {
      const { form } = this
      try {
        const saved = await this.book.save(form)
        if (this.form.same(form)) return null
        if (saved === null) {
          this.unanswered.push(form)
          return { kind: 'unsure' }
        }
        this.unanswered = []
        this.form = this.form.over(saved)
      } catch (error) {
        const no = refused(error)
        if (!no) this.unanswered.push(form)
        if (!(await this.look())) return no ? { kind: 'refused', error } : { kind: 'unsure' }
        const landed = this.landed()
        if (landed === 'this') return null
        if (landed === null || again) return this.why(error)
        again = true
      }
    }
  }

  private look(): Promise<boolean> {
    return within(SkillDesk.LOOK, this.book.read())
  }

  /**
   * Whether something sent without an answer is the skill the server has now: `this` text, or an `earlier` one of
   * the same person, over which what is written since goes.
   */
  private landed(): 'this' | 'earlier' | null {
    const there = this.book.skills.find((s) => this.unanswered.some((sent) =>
      (sent.opened === null ? !this.before?.has(s.id) : s.id === sent.opened.id) && sent.isIn(s)))
    if (there === undefined) return null
    this.unanswered = []
    this.form = this.form.over(there)
    return this.form.isIn(there) ? 'this' : 'earlier'
  }

  private why(error: unknown): SkillNotice {
    const { opened } = this.form
    const now = opened && this.book.skills.find((s) => s.id === opened.id)
    if (now === undefined) return { kind: 'gone' }
    if (now !== null && now.updatedAt !== opened?.updatedAt) return { kind: 'changed', now }
    return refused(error) ? { kind: 'refused', error } : { kind: 'lost' }
  }
}
