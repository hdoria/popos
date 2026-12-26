import { type AiCatalog, type AiChoice, type AiEntry, AiOptions, decodeChoice } from './AiOptions'
import { type JSON, DecodingError, at, listOf, num, obj, str } from './Models'

/**
 * The accounts agents answer through, as the page shows and changes them (docs/adr/0012): the
 * subscriptions people signed in to, the providers' keys, and the model that answers by default. What
 * the server says of each, and what may be done with it. Nothing here is a credential. (AiAccounts.swift)
 */

/** The providers a subscription may be of, by the names people know: the plan's, the program's that runs on the server, the company's. */
export const PLANS = {
  anthropic: { name: 'Claude', program: 'Claude Code', company: 'Anthropic' },
  openai: { name: 'ChatGPT', program: 'Codex', company: 'OpenAI' },
  xai: { name: 'Grok', program: 'Grok Build', company: 'xAI' },
} as const
export type PlanProvider = keyof typeof PLANS
export const PLAN_PROVIDERS = ['anthropic', 'openai', 'xai'] as const satisfies readonly PlanProvider[]

/** Those that answer by a key, as the page offers them (test/mobile-ai-catalog.test.ts holds the list to the server's). xAI answers through a subscription alone. */
export const KEY_PROVIDERS = ['openai', 'anthropic', 'gemini', 'openrouter', 'deepseek', 'moonshot', 'zai', 'minimax'] as const

const STATES = ['ready', 'limited', 'signed-out'] as const
const ANSWERS = ['owner', 'everyone', 'nobody'] as const
const SOURCES = ['settings', 'server'] as const
const KEY_STATES = ['ready', 'review', 'unreadable'] as const

/** What the server takes for a name, and for the code of a sign-in page. */
export const ACCOUNT_NAME = 40
export const SIGN_IN_CODE = 2048

export type Audience = 'owner' | 'everyone'
type Window = { readonly utilization: number; readonly resetsAt: number }

export type Subscription = {
  readonly id: string
  readonly provider: PlanProvider
  readonly name: string
  readonly state: (typeof STATES)[number]
  /** Whether it is the reader's own, and whose it is. */
  readonly mine: boolean
  readonly owner: string
  /** Whom it answers now. nobody: its person's access here is suspended. */
  readonly answers: (typeof ANSWERS)[number]
  readonly signingIn: boolean
  readonly until: number | null
  readonly plan: string | null
  readonly fiveHour: Window | null
  readonly sevenDay: Window | null
  readonly signedInAt: number | null
  readonly agents: number
}

/** A provider answering by a key: the one saved here, or the server's own. */
export type ProviderKey = {
  readonly provider: string
  readonly source: (typeof SOURCES)[number]
  readonly state: (typeof KEY_STATES)[number]
  readonly last4: string | null
  readonly checkedAt: number | null
  readonly agents: number
}

const text = (json: JSON | undefined, name: string): string => {
  const v = str(at(obj(json), name))
  if (v === undefined) throw new DecodingError(`no ${name}`)
  return v
}
const oneOf = <T extends string>(all: readonly T[], v: string): T => {
  const found = all.find((x) => x === v)
  if (found === undefined) throw new DecodingError('not one of them')
  return found
}
const windowOf = (json: JSON | undefined): Window | null => {
  const [utilization, resetsAt] = [num(at(obj(json), 'utilization')), num(at(obj(json), 'resetsAt'))]
  return utilization === undefined || resetsAt === undefined ? null : { utilization, resetsAt }
}

const subscription = (json: JSON): Subscription => {
  const o = obj(json)
  const usage = obj(at(o, 'usage'))
  return {
    id: text(json, 'id'),
    provider: oneOf(PLAN_PROVIDERS, text(json, 'provider')),
    name: text(json, 'name'),
    state: oneOf(STATES, text(json, 'state')),
    mine: at(o, 'mine') === true,
    owner: str(at(o, 'owner')) ?? '',
    answers: oneOf(ANSWERS, text(json, 'answers')),
    signingIn: at(o, 'signingIn') === true,
    until: num(at(o, 'until')) ?? null,
    plan: str(at(o, 'plan')) ?? null,
    fiveHour: windowOf(at(usage, 'fiveHour')),
    sevenDay: windowOf(at(usage, 'sevenDay')),
    signedInAt: num(at(o, 'signedInAt')) ?? null,
    agents: num(at(o, 'agents')) ?? 0,
  }
}

const providerKey = (json: JSON): ProviderKey => {
  const o = obj(json)
  return {
    provider: text(json, 'provider'),
    source: oneOf(SOURCES, text(json, 'source')),
    state: oneOf(KEY_STATES, text(json, 'state')),
    last4: str(at(o, 'last4')) ?? null,
    checkedAt: num(at(o, 'checkedAt')) ?? null,
    agents: num(at(o, 'agents')) ?? 0,
  }
}

/** The ones this app can read. A newer server may have one of a kind, or in a state, that it doesn't know. */
const readable = <T>(json: JSON | undefined, read: (json: JSON) => T): T[] =>
  listOf((one: JSON) => {
    try {
      return [read(one)]
    } catch {
      return []
    }
  })(json ?? null).flat()
const lengthOf = (json: JSON | undefined): number => (Array.isArray(json) ? json.length : 0)

/** Whose accounts someone reaches: everyone's, for who runs the installation, or only those they once signed in to. */
export type AiReach = 'installation' | 'own'

/** What is connected here. An answer without its lists is refused: read as empty ones, it would say that nothing is. */
export class AiHere {
  private constructor(
    readonly reach: AiReach,
    readonly accounts: readonly Subscription[],
    readonly keys: readonly ProviderKey[] = [],
    /** What an agent with no choice of its own uses. */
    readonly standard: AiChoice | null = null,
    /** The model of the server's own settings, when it has a key there. */
    readonly serverModel: string | null = null,
    /** How many of them this app couldn't read. */
    readonly leftOut: number = 0,
    /** The providers with a key, those it couldn't read too. */
    readonly taken: readonly string[] = [],
  ) {}

  /** The answer to `aiSettings`. */
  static installation(json: JSON): AiHere {
    const o = obj(json)
    const [accounts, keys] = [readable(at(o, 'accounts'), subscription), readable(at(o, 'connections'), providerKey)]
    const leftOut = lengthOf(at(o, 'accounts')) + lengthOf(at(o, 'connections')) - accounts.length - keys.length
    const taken = readable(at(o, 'connections'), (k) => text(k, 'provider'))
    return new AiHere('installation', accounts, keys, decodeChoice(at(o, 'default')), str(at(o, 'serverModel')) ?? null, leftOut, taken)
  }

  /** The answer to `myAiAccounts`. */
  static own(json: JSON): AiHere {
    const accounts = readable(json, subscription)
    return new AiHere('own', accounts, [], null, null, lengthOf(json) - accounts.length)
  }

  find(id: string): Subscription | null {
    return this.accounts.find((a) => a.id === id) ?? null
  }

  /** Whether there is a default model to choose, or one chosen. */
  get choosesDefault(): boolean {
    return this.keys.length > 0 || this.standard !== null || this.accounts.some((a) => a.signedInAt !== null)
  }
}

// MARK: a subscription. `runs`: whoever reads runs the installation.

export type SubscriptionStatus = Subscription['state'] | 'signingIn' | 'paused'
export function statusOf(a: Subscription): SubscriptionStatus {
  if (a.signingIn) return 'signingIn'
  return a.answers === 'nobody' ? 'paused' : a.state
}

/** What to say under it. onlyOwner, onlyAdmin: who can sign in to it again, when the reader can't. */
export type SubscriptionHint = { readonly kind: 'nobody' | 'signIn' | 'onlyOwner' | 'onlyAdmin' } | { readonly kind: 'limited'; readonly until: number | null }
export function hintOf(a: Subscription, runs: boolean): SubscriptionHint | null {
  if (a.answers === 'nobody') return { kind: 'nobody' }
  if (a.state === 'ready') return null
  if (a.state === 'limited') return { kind: 'limited', until: a.until }
  if (!runs) return { kind: 'onlyAdmin' }
  return { kind: a.mine ? 'signIn' : 'onlyOwner' }
}

export const signsInAgain = (a: Subscription, runs: boolean): boolean => runs && a.mine && a.state === 'signed-out'

/** Whether whom it answers can be chosen. Anyone who reaches it can bring it back to its person; only that person opens it to everyone. */
export function audienceOf(a: Subscription, runs: boolean): 'none' | 'fixed' | 'pick' {
  if (a.answers === 'nobody') return 'none'
  return a.answers === 'owner' && !(a.mine && runs) ? 'fixed' : 'pick'
}

export type Usage = { readonly window: 'session' | 'week'; readonly percent: number; readonly resetsAt: number }
/** What was used of its limits. A window that renewed since the last answer says nothing. */
export function usageOf(a: Subscription, now: number): Usage[] {
  const line = (window: Usage['window'], w: Window | null): Usage[] => (w === null || w.resetsAt <= now ? [] : [{ window, percent: Math.round(w.utilization * 100), resetsAt: w.resetsAt }])
  return [...line('session', a.fiveHour), ...line('week', a.sevenDay)]
}

/** A company's account: whoever runs its workspace may set how Claude Code runs here too. */
export const ofCompany = (provider: PlanProvider, plan: string | null): boolean => provider === 'anthropic' && (plan === 'team' || plan === 'enterprise')

/** The names to try for a new account, in order: someone else's may hold one. */
export function automaticNames(base: string): readonly string[] {
  const name = base.slice(0, ACCOUNT_NAME - 2).trim()
  return Array.from({ length: 9 }, (_, i) => (i === 0 ? name : `${name} ${i + 1}`))
}

// MARK: the keys and the default model

/** The providers a key may be typed for, that have none yet. */
export const keysLeft = (here: Pick<AiHere, 'taken'>): string[] => KEY_PROVIDERS.filter((p) => !here.taken.includes(p))

/** What removing a provider's key leaves: nothing, or the server's own. */
export const keyBody = (here: AiHere, provider: string): 'server' | 'gone' => (provider === 'openai' && here.serverModel !== null ? 'server' : 'gone')

/** What the default may be. One subscription never signed in to answers nothing, so it isn't here. The server's own model has no value. */
export function defaultPicks(catalog: AiCatalog, here: AiHere): AiEntry[] {
  const accounts = here.accounts.filter((a) => a.signedInAt !== null).map((a) => ({ ...a, signedOut: a.state === 'signed-out' }))
  const all = new AiOptions(here.keys.map((k) => k.provider), accounts, here.standard).entries(catalog, here.standard)
  return all.filter((e) => e.value !== null || here.serverModel !== null)
}

/** What is wrong with the default. keyStopped is a provider's; the others are of a subscription, `person`'s. */
export type DefaultNote = { readonly kind: 'missing' | 'keyStopped' | 'stopped' | 'stoppedOther' | 'nobody' | 'onlyYou' | 'onlyOne'; readonly person: string }
export function defaultNote(here: AiHere): DefaultNote | null {
  const { standard } = here
  if (standard === null && here.serverModel === null) return { kind: 'missing', person: '' }
  if (standard?.account === undefined) {
    const provider = standard?.provider ?? 'openai'
    const key = here.keys.find((k) => k.provider === provider)
    // Of one this app couldn't read, there is nothing to say.
    if (key === undefined && here.taken.includes(provider)) return null
    return key?.state === 'ready' ? null : { kind: 'keyStopped', person: '' }
  }
  const a = here.find(standard.account)
  if (a === null) return here.leftOut > 0 ? null : { kind: 'stopped', person: '' }
  const say = (kind: DefaultNote['kind']): DefaultNote => ({ kind, person: a.owner })
  if (a.state === 'signed-out') return say(a.mine ? 'stopped' : 'stoppedOther')
  if (a.answers === 'nobody') return say('nobody')
  if (a.answers === 'everyone') return null
  return say(a.mine ? 'onlyYou' : 'onlyOne')
}
