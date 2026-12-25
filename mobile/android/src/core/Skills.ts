import type { Agent, JSON, Skill, SkillVersion } from './Models'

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

/** Reads of one list that overlap: what was asked for last stands, in whatever order they come back. */
export class Reads {
  private asked = 0
  private kept = 0

  ask(): number {
    this.asked += 1
    return this.asked
  }

  /** Whether the answer to this read is still news. */
  keeps(read: number): boolean {
    if (read < this.kept) return false
    this.kept = read
    return true
  }
}

/** One change at a time to each thing: a second tap finds the first still going. */
export class InFlight {
  private readonly going = new Set<string>()

  begin(id: string): boolean {
    if (this.going.has(id)) return false
    this.going.add(id)
    return true
  }

  end(id: string): void {
    this.going.delete(id)
  }
}
