import { type AiChoice, decodeChoice, sameChoice } from './AiOptions'
import { type Agent, type Conversation, type JSON, type Person, arr, at, bool, deepEqual, obj, str } from './Models'
import { asServerKeeps } from './Names'

// Making an agent and changing one, as the server takes it (`createAgent`, `updateAgent`,
// `setChannelMembers`, `draftAgent`): what each call carries, and nothing the server has no field for.

/** The server's limits (src/shared/agents.ts, src/shared/agent-draft.ts). */
export const AgentLimits = { name: 40, role: 80, handle: 32, instructions: 50_000, jobMin: 10, jobMax: 2000 } as const

/** The text up to `most`, counted as the server counts it (UTF-16), with no character cut in half. */
export function clip(text: string, most: number): string {
  const cut = text.slice(0, most)
  return cut.length < text.length && /[\uD800-\uDBFF]$/.test(cut) ? cut.slice(0, -1) : cut
}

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
  /** none | read: what it reads of the team's wiki. Another, from a newer server, stays until the person chooses. */
  readonly wiki: string
  /** Seen only by who manages agents. Said when it is made; from then on only `releaseAgent` changes it. */
  readonly testing: boolean
  /** Null: the installation's default. */
  readonly ai: AiChoice | null
  readonly channels: ReadonlySet<string>
}

/** A new agent, before anything is typed: what the server gives one that says nothing. */
export const newAgent: AgentFields = {
  name: '', handle: '', role: '', instructions: '', look: { color: 'teal' }, effort: 'low', web: false, wiki: 'none', testing: false, ai: null, channels: new Set(),
}

/** What the form of a new agent opens with: in test first, as on the page. */
export const firstAsked: AgentFields = { ...newAgent, testing: true }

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
    wiki: str(at(a.raw, 'wiki')) ?? newAgent.wiki,
    testing: inTest(a),
    ai: decodeChoice(at(a.raw, 'ai')),
    channels: new Set(channelsOf(a.id, conversations)),
  }
}

/** In test, until it is released to the team: the server leaves it out of any channel, and says nothing. */
export const inTest = (a: Agent): boolean => at(a.raw, 'testing') === true
/** Said to be in test: one in the archive is only archived. */
export const shownInTest = (a: Agent): boolean => inTest(a) && !a.archived
/** On the team, for everyone: who a channel takes. */
export const isReleased = (a: Agent): boolean => a.isTeam && !inTest(a)

export const readsWiki = (f: AgentFields): boolean => f.wiki === 'read'
/** This app can say what the agent reads of the wiki. */
export const wikiKnown = (f: AgentFields): boolean => readsWiki(f) || f.wiki === newAgent.wiki
export const withWiki = (f: AgentFields, on: boolean): AgentFields => ({ ...f, wiki: on ? 'read' : newAgent.wiki })
/** What to choose from when the agent opened with a wiki choice this app doesn't know: that one, not reading, reading. None when it is on or off. */
export const wikiChoices = (was: AgentFields): string[] => (wikiKnown(was) ? [] : [was.wiki, newAgent.wiki, 'read'])
/** What its page tells of the wiki. Null: it reads none of it. */
export function wikiReading(a: Agent): 'read' | 'unknown' | null {
  const wiki = str(at(a.raw, 'wiki')) ?? newAgent.wiki
  return wiki === newAgent.wiki ? null : wiki === 'read' ? wiki : 'unknown'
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
    ...(f.wiki !== newAgent.wiki && { wiki: f.wiki }),
    ...(f.testing && { testing: true }),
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
    ...(now.wiki !== was.wiki && { wiki: now.wiki }),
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

const spaced = (text: string): string => text.replace(/\s+/g, ' ').trim()
/** Every field `changes` sends, in the order the form shows them, and when two of them are the same to the server: it keeps a role as a name, once made one line. */
const sameField = {
  name: (a: AgentFields, b: AgentFields) => asServerKeeps(a.name) === asServerKeeps(b.name),
  handle: (a: AgentFields, b: AgentFields) => a.handle === b.handle,
  role: (a: AgentFields, b: AgentFields) => asServerKeeps(spaced(a.role)) === asServerKeeps(spaced(b.role)),
  instructions: (a: AgentFields, b: AgentFields) => a.instructions.trim() === b.instructions.trim(),
  look: (a: AgentFields, b: AgentFields) => deepEqual(a.look, b.look),
  effort: (a: AgentFields, b: AgentFields) => a.effort === b.effort,
  web: (a: AgentFields, b: AgentFields) => a.web === b.web,
  wiki: (a: AgentFields, b: AgentFields) => a.wiki === b.wiki,
  ai: (a: AgentFields, b: AgentFields) => sameChoice(a.ai, b.ai),
} as const
export type SentField = keyof typeof sameField

/** What the person chose to replace: of the other person's agent, only the fields the question named. */
export const agreed = (theirs: AgentFields, named: readonly SentField[]): Partial<AgentFields> => Object.fromEntries(named.map((field) => [field, theirs[field]]))

/**
 * What saving would replace that someone else changed since the form opened. `known`: what the person already chose to
 * replace, and what this form saved itself. The server keeps the last it gets.
 */
export function overwritten(was: AgentFields, now: AgentFields, current: Agent, ...known: readonly Partial<AgentFields>[]): SentField[] {
  const sent = changes(current.id, was, now) ?? {}
  const theirs = agentFields(current, [])
  return (Object.keys(sameField) as SentField[]).filter((field) => field in sent && ![was, now, ...known].some((mine) => sameField[field]({ ...was, ...mine }, theirs)))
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

/** A name without what the server doesn't tell apart: capitals, accents, spaces, what can't be seen. */
const nameKey = (name: string): string => spaced(asServerKeeps(name).normalize('NFD').replace(/\p{M}/gu, '').toLowerCase())

export type FormProblem = 'name-taken' | 'handle-invalid' | 'handle-taken'

/** What the server would refuse of the name and the handle, told in the form. `id`: the agent they are for, once it exists. */
export function formProblem(f: AgentFields, was: AgentFields, id: string | null, agents: readonly Agent[]): FormProblem | null {
  const key = nameKey(f.name)
  if (key.length === 0) return null
  if (key !== nameKey(was.name) && agents.some((a) => a.id !== id && !a.deleted && nameKey(a.name) === key)) return 'name-taken'
  const wrong = handleProblem(f.handle, id, agents)
  return wrong === null ? null : `handle-${wrong}`
}

/** A creation whose answer never came: what it asked for, and who was here before it. */
export type LostCreation = { readonly asked: AgentFields; readonly before: ReadonlySet<string> }

/** The agent that creation made after all: new here, with the name and the instructions it asked for. */
export function madeAfterAll(lost: LostCreation | null, name: string, agents: readonly Agent[]): Agent | null {
  if (lost === null || nameKey(name) !== nameKey(lost.asked.name)) return null
  return agents.find((a) => !lost.before.has(a.id) && nameKey(a.name) === nameKey(name) && str(at(a.raw, 'instructions')) === lost.asked.instructions.trim()) ?? null
}

/**
 * A name in use may be of the agent that creation made: this person sees only some of the agents, or they couldn't be
 * read again (`read`). Whoever sees them all, and just read them, would see it.
 */
export const mayBeMade = (lost: LostCreation | null, name: string, me: Person | null, read: boolean): boolean =>
  lost !== null && nameKey(name) === nameKey(lost.asked.name) && (!read || me === null || me.limited)

/** How the server refuses a name or a handle in use, in each of its languages: its answer brings no code to this app. */
const NAME_IN_USE: readonly string[] = ['That name or handle is already in use.', 'Esse nome ou identificador já está em uso.']
export const nameInUse = (why: string): boolean => NAME_IN_USE.includes(why)

/** Why an agent just made isn't shown: this person has no access to it, or the agents couldn't be read after it (`read`). */
export const unseen = (f: AgentFields, read: boolean): 'no-access' | 'not-read' | 'not-read-nor-placed' =>
  read ? 'no-access' : f.testing || f.channels.size === 0 ? 'not-read' : 'not-read-nor-placed'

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

/** The form while it is open: what is typed, and the draft asked for from it. */
export type FormState = {
  readonly fields: AgentFields
  /** The draft now being written: which one, and the fields as they were when it was asked for. Null when none is. */
  readonly asked: { readonly turn: number; readonly fields: AgentFields } | null
  readonly draft: JobDraft | null
  /** The last draft left alone something typed while it was being written. */
  readonly kept: boolean
}

export const openForm = (fields: AgentFields): FormState => ({ fields, asked: null, draft: null, kept: false })
export const askDraft = (s: FormState, turn: number): FormState => ({ ...s, asked: { turn, fields: s.fields } })
/** It isn't waited for any more: that one failed, or the person gave up on whichever was being written. */
export const dropDraft = (s: FormState, turn?: number): FormState => (turn === undefined || s.asked?.turn === turn ? { ...s, asked: null } : s)

/** The draft arrived: it fills what is as it was when asked for. What was typed since stays, and one no longer waited for changes nothing. */
export function takeDraft(s: FormState, turn: number, draft: JobDraft): FormState {
  if (s.asked?.turn !== turn) return s
  const [role, instructions] = [s.fields.role === s.asked.fields.role, s.fields.instructions === s.asked.fields.instructions]
  return {
    fields: { ...s.fields, ...(role && { role: draft.role }), ...(instructions && { instructions: draft.instructions }) },
    asked: null,
    draft,
    kept: !role || !instructions,
  }
}

/** There is enough to save, nothing the server would refuse, and no draft on its way to change it. */
export const savesForm = (s: FormState, was: AgentFields, id: string | null, agents: readonly Agent[]): boolean =>
  s.asked === null && s.fields.name.trim().length > 0 && formProblem(s.fields, was, id, agents) === null
