import { type JSON, arr, at, obj, str } from './Models'

/** Which provider and model answer, through one of the team's subscriptions (`account`) or the provider's key. */
export type AiChoice = { readonly provider: string; readonly model: string; readonly account?: string }

export type AiModel = { readonly id: string; readonly name: string; readonly efforts: readonly string[] }

/** The models of each provider: with its key, and through a subscription. The server's own list (src/shared/ai-providers.ts). */
export type AiCatalog = Readonly<Record<string, { readonly name: string; readonly key: readonly AiModel[]; readonly account: readonly AiModel[] }>>

export type AiAccount = {
  readonly id: string
  readonly name: string
  readonly provider: string
  /** Whom it answers: `everyone`, or only the person it belongs to (`owner`), or `nobody`. */
  readonly answers: string
  readonly mine: boolean
  readonly signedOut: boolean
}

/** Why some or all of who talks to an agent gets no answer from what it uses. `name`: the subscription's. */
export type AiNote = { readonly kind: 'gone' | 'nobody' | 'signedOut' | 'onlyYou' | 'onlyOne' | 'unset'; readonly name: string }

/** One line of the model's picker. `value` is null for the installation's default. */
export type AiEntry = {
  readonly key: string
  readonly value: AiChoice | null
  readonly name: string
  /** Whose it is: the subscription's name, or the provider's. */
  readonly from: string
  /** What the agent uses now, and is no longer connected here. */
  readonly gone: boolean
}

const texts = (json: JSON | undefined): string[] => (arr(json) ?? []).map(str).filter((x) => x !== undefined)

export function decodeChoice(json: JSON | undefined): AiChoice | null {
  const o = obj(json)
  const [provider, model, account] = [str(o?.provider), str(o?.model), str(o?.account)]
  if (provider === undefined || model === undefined) return null
  return account === undefined ? { provider, model } : { provider, model, account }
}

export const choiceKey = (c: AiChoice | null): string => (c === null ? '' : [c.provider, c.model, c.account ?? ''].join(' '))

export const sameChoice = (a: AiChoice | null, b: AiChoice | null): boolean => choiceKey(a) === choiceKey(b)

export function modelOf(catalog: AiCatalog, c: AiChoice | null): AiModel | null {
  const provider = c === null ? undefined : catalog[c.provider]
  return provider?.[c?.account === undefined ? 'key' : 'account'].find((m) => m.id === c?.model) ?? null
}

/** A model's name from its id alone, as the use of the month says it; one this app doesn't know keeps its id. */
export function modelName(catalog: AiCatalog, id: string): string {
  for (const p of Object.values(catalog)) {
    const known = [...p.key, ...p.account].find((m) => m.id === id)
    if (known) return known.name
  }
  return id.slice(id.lastIndexOf(':') + 1)
}

/** What is connected here for an agent to answer through (`aiOptions`): nothing of the keys. */
export class AiOptions {
  constructor(
    readonly providers: readonly string[] = [],
    readonly accounts: readonly AiAccount[] = [],
    /** What an agent with no choice of its own uses; null when nothing does. */
    readonly standard: AiChoice | null = null,
  ) {}

  static decode(json: JSON): AiOptions {
    const accounts = (arr(at(obj(json), 'accounts')) ?? []).flatMap((a) => {
      const [id, name, provider] = [str(at(obj(a), 'id')), str(at(obj(a), 'name')), str(at(obj(a), 'provider'))]
      return id !== undefined && provider !== undefined ? [{ id, name: name ?? '', provider, answers: str(at(obj(a), 'answers')) ?? '', mine: at(obj(a), 'mine') === true, signedOut: at(obj(a), 'state') === 'signed-out' }] : []
    })
    return new AiOptions(texts(at(obj(json), 'providers')), accounts, decodeChoice(at(obj(json), 'default')))
  }

  private connected(c: AiChoice): boolean {
    return c.account === undefined ? this.providers.includes(c.provider) : this.accounts.some((a) => a.id === c.account)
  }

  /** What to say of the model chosen, as the page does; null when it answers whoever talks to the agent. */
  note(now: AiChoice | null): AiNote | null {
    if (now !== null && !this.connected(now)) return { kind: 'gone', name: '' }
    const used = now ?? this.standard
    if (used === null) return this.offers(null) ? { kind: 'unset', name: '' } : null
    const a = this.accounts.find((x) => x.id === used.account)
    if (a === undefined) return null
    if (a.answers === 'nobody') return { kind: 'nobody', name: a.name }
    if (a.signedOut) return { kind: 'signedOut', name: a.name }
    if (a.answers === 'everyone') return null
    return { kind: a.mine ? 'onlyYou' : 'onlyOne', name: a.name }
  }

  /** The picker's lines: the default, what the agent has now when it left, the subscriptions, then the providers. */
  entries(catalog: AiCatalog, now: AiChoice | null): AiEntry[] {
    const line = (value: AiChoice, name: string, from: string, gone = false): AiEntry => ({ key: choiceKey(value), value, name, from, gone })
    const known = [
      ...this.accounts.flatMap((a) => (catalog[a.provider]?.account ?? []).map((m) => line({ provider: a.provider, model: m.id, account: a.id }, m.name, a.name))),
      ...this.providers.flatMap((p) => (catalog[p]?.key ?? []).map((m) => line({ provider: p, model: m.id }, m.name, catalog[p].name))),
    ]
    const standard: AiEntry = { key: '', value: null, name: this.standard === null ? '' : (modelOf(catalog, this.standard)?.name ?? this.standard.model), from: '', gone: false }
    // A model newer than this app is still what the agent uses: it stays on the list.
    const kept = now === null || known.some((e) => e.key === choiceKey(now)) ? [] : [line(now, modelOf(catalog, now)?.name ?? now.model, catalog[now.provider]?.name ?? now.provider, !this.connected(now))]
    return [standard, ...kept, ...known]
  }

  /** With nothing connected and nothing chosen there is nothing to pick from. */
  offers(now: AiChoice | null): boolean {
    return this.providers.length > 0 || this.accounts.length > 0 || now !== null
  }

  /** How much of its thinking may be asked of the model in use; with fewer than two there is no choice. */
  efforts(catalog: AiCatalog, now: AiChoice | null): readonly string[] {
    return modelOf(catalog, now ?? this.standard)?.efforts ?? []
  }
}
