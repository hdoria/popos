import { type AiChoice, decodeChoice, sameChoice } from './AiOptions'
import { type Agent, type Conversation, type JSON, type Person, arr, at, bool, deepEqual, obj, str } from './Models'

// Making an agent and changing one, as the server takes it (`createAgent`, `updateAgent`,
// `setChannelMembers`, `draftAgent`): what each call carries, and nothing the server has no field for.

/** The server's limits (src/shared/agents.ts, src/shared/agent-draft.ts). */
export const AgentLimits = { name: 40, role: 80, handle: 32, instructions: 50_000, jobMin: 10, jobMax: 2000 } as const

/** How an agent looks: sent whole, as the server takes it. A finish only goes with a drawn character. */
export type AgentLook = { readonly color: string; readonly customColor?: string; readonly avatar?: JSON; readonly avatarFinish?: string }

export type AgentFields = {
  readonly name: string
  readonly handle: string
  readonly role: string
  readonly instructions: string
  readonly look: AgentLook
  /** low | medium | high */
  readonly effort: string
  readonly web: boolean
  /** Null: the installation's default. */
  readonly ai: AiChoice | null
  readonly channels: ReadonlySet<string>
}

/** A new agent, before anything is typed: what the server gives one that says nothing. */
export const newAgent: AgentFields = {
  name: '', handle: '', role: '', instructions: '', look: { color: 'teal' }, effort: 'low', web: false, ai: null, channels: new Set(),
}

const channelsOf = (agentId: string, conversations: readonly Conversation[]): string[] =>
  conversations.filter((c) => c.isChannel && c.members.includes(agentId)).map((c) => c.id)

export function agentFields(a: Agent, conversations: readonly Conversation[]): AgentFields {
  const finish = str(at(a.raw, 'avatarFinish'))
  return {
    name: a.name,
    handle: a.handle,
    role: a.role,
    instructions: str(at(a.raw, 'instructions')) ?? '',
    look: {
      color: a.color,
      ...(a.customColor !== null && { customColor: a.customColor }),
      ...(a.avatar !== null && { avatar: a.avatar }),
      ...(a.avatar !== null && finish !== undefined && { avatarFinish: finish }),
    },
    effort: str(at(a.raw, 'effort')) ?? 'low',
    web: bool(at(a.raw, 'web')) === true,
    ai: decodeChoice(at(a.raw, 'ai')),
    channels: new Set(channelsOf(a.id, conversations)),
  }
}

/** The look in another of the team's colors, or in the agent's own (`#rrggbb`), kept over the one of the team's it had. */
export function withColor(look: AgentLook, color: string): AgentLook {
  const { customColor: _, ...rest } = look
  return color.startsWith('#') ? { ...rest, customColor: color } : { ...rest, color }
}

/** The look with another drawn character, or with the plain face. */
export function withAvatar(look: AgentLook, avatar: JSON | null): AgentLook {
  const { avatar: _, avatarFinish, ...rest } = look
  if (avatar === null) return rest
  return avatarFinish === undefined ? { ...rest, avatar } : { ...rest, avatar, avatarFinish }
}

type Params = Record<string, JSON>

const aiParam = (ai: AiChoice): JSON => ({ ...ai })
const lookParam = (look: AgentLook): JSON => ({ ...look })

/** What `createAgent` carries. The handle only when the person typed one: the server makes it from the name. */
export function creation(f: AgentFields, handleTyped: boolean): Params {
  return {
    name: f.name.trim(),
    look: lookParam(f.look),
    instructions: f.instructions,
    ...(handleTyped && f.handle.length > 0 && { handle: f.handle }),
    ...(f.role.trim().length > 0 && { role: f.role }),
    ...(f.ai !== null && { ai: aiParam(f.ai) }),
    ...(f.effort !== newAgent.effort && { effort: f.effort }),
  }
}

/** What `updateAgent` carries: only what changed since the form opened. Null when nothing did. */
export function changes(id: string, was: AgentFields, now: AgentFields): Params | null {
  const p: Params = {
    ...(now.name.trim() !== was.name && { name: now.name.trim() }),
    ...(now.handle !== was.handle && now.handle.length > 0 && { handle: now.handle }),
    ...(now.role !== was.role && { role: now.role }),
    ...(now.instructions !== was.instructions && { instructions: now.instructions }),
    ...(!deepEqual(now.look, was.look) && { look: lookParam(now.look) }),
    ...(now.effort !== was.effort && { effort: now.effort }),
    ...(now.web !== was.web && { web: now.web }),
    ...(!sameChoice(now.ai, was.ai) && { ai: now.ai === null ? null : aiParam(now.ai) }),
  }
  return Object.keys(p).length === 0 ? null : { id, ...p }
}

/**
 * The channels the person turned on or off for this agent, each with its whole list of agents:
 * `setChannelMembers` replaces it. The others come from the channel as it is now, not as it was when
 * the form opened, so saving takes no one else out; and a channel that already is as asked is left out.
 */
export function channelChanges(agentId: string, was: AgentFields, now: AgentFields, conversations: readonly Conversation[]): { id: string; agentIds: string[] }[] {
  return conversations.flatMap((c) => {
    const on = now.channels.has(c.id)
    if (!c.isChannel || on === was.channels.has(c.id) || on === c.members.includes(agentId)) return []
    return [{ id: c.id, agentIds: on ? [...c.members, agentId] : c.members.filter((id) => id !== agentId) }]
  })
}

/** Whether this person may change who is in a channel: its maker, and an administrator when it is open to everyone. */
export function editsChannel(c: Conversation, you: string | null, people: readonly Person[]): boolean {
  if (!c.isChannel || c.pair) return false
  const owner = people.find((p) => p.role === 'owner')?.id ?? null
  if ((c.createdBy ?? owner) === (you ?? owner)) return true
  return !c.closed && (you === null || people.find((p) => p.id === you)?.isAdmin === true)
}

/** What @ calls an agent by, from its name ("Ana Lúcia (Vendas)" → "ana-lucia-vendas"), as the server makes it. */
export function handleFrom(name: string): string {
  return name
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^[-_]+|[-_]+$/g, '')
    .replace(/-{2,}/g, '-')
    .slice(0, AgentLimits.handle)
    .replace(/[-_]+$/, '')
}

/** A handle from the name that no agent has yet: "lia", "lia-2"… Empty when the name gives none. */
export function freeHandle(name: string, agents: readonly Agent[]): string {
  const base = handleFrom(name)
  const used = new Set(agents.map((a) => a.handle))
  if (base.length < 2 || !used.has(base)) return base
  for (let n = 2; ; n++) {
    const next = `${base.slice(0, AgentLimits.handle - 4)}-${n}`
    if (!used.has(next)) return next
  }
}

export type HandleProblem = 'invalid' | 'taken'

export function handleProblem(handle: string, id: string | null, agents: readonly Agent[]): HandleProblem | null {
  if (!/^[a-z0-9][a-z0-9_-]{1,31}$/.test(handle)) return 'invalid'
  return agents.some((a) => a.id !== id && a.handle.toLowerCase() === handle) ? 'taken' : null
}

/** What an AI service made of a job described in the person's words (`draftAgent`). It saves nothing. */
export class JobDraft {
  constructor(
    readonly role: string,
    readonly instructions: string,
    /** What the job seems to need. Naming it grants nothing. */
    readonly access: readonly { readonly kind: string; readonly what: string }[],
  ) {}

  static decode(json: JSON): JobDraft {
    const o = obj(json)
    const access = (arr(o?.access) ?? []).flatMap((a) => {
      const [kind, what] = [str(at(obj(a), 'kind')), str(at(obj(a), 'what'))]
      return kind !== undefined && what !== undefined ? [{ kind, what }] : []
    })
    return new JobDraft(str(o?.role) ?? '', str(o?.instructions) ?? '', access)
  }

  /** Enough was said to make a draft of, and no more than the server reads. */
  static takes(job: string): boolean {
    const { length } = job.trim()
    return length >= AgentLimits.jobMin && length <= AgentLimits.jobMax
  }
}
