import { describe, expect, test } from 'vitest'
import catalog from '../../generated/ai-catalog.json'
import {
  AiHere, type Subscription, audienceOf, automaticNames, defaultNote, defaultPicks, hintOf, keyBody, keysLeft, ofCompany, signsInAgain, statusOf, usageOf,
} from '../AiAccounts'
import type { JSON } from '../Models'

const claude = { id: 's1', provider: 'anthropic', name: 'Claude de Ana', state: 'ready', mine: true, owner: 'Ana', answers: 'owner', signingIn: false, signedInAt: 5, agents: 2 }
const settings = (more: Record<string, JSON> = {}): Record<string, JSON> => ({ accounts: [claude], connections: [{ provider: 'openai', source: 'settings', state: 'ready', last4: 'ab12', checkedAt: 7, agents: 1 }], default: null, ...more })
const one = (more: Record<string, JSON> = {}): Subscription => AiHere.installation({ ...settings(), accounts: [{ ...claude, ...more }] }).accounts[0]!

describe('what the server says of the AI accounts', () => {
  test('is read whole', () => {
    const here = AiHere.installation(settings({ default: { provider: 'anthropic', model: 'claude-sonnet-5-6', account: 's1' }, serverModel: 'gpt-6.2-sol' }))
    expect(here.reach).toBe('installation')
    expect(here.accounts[0]).toMatchObject({ id: 's1', provider: 'anthropic', state: 'ready', answers: 'owner', until: null, plan: null, agents: 2 })
    expect(here.keys).toEqual([{ provider: 'openai', source: 'settings', state: 'ready', last4: 'ab12', checkedAt: 7, agents: 1 }])
    expect(here.standard).toEqual({ provider: 'anthropic', model: 'claude-sonnet-5-6', account: 's1' })
    expect(here.serverModel).toBe('gpt-6.2-sol')
  })

  test('to who runs nothing is their own accounts, and no more', () => {
    const here = AiHere.own([claude])
    expect([here.reach, here.accounts.length, here.keys, here.standard, here.serverModel]).toEqual(['own', 1, [], null, null])
  })

  test('is refused without its lists: an empty one would say that nothing is connected', () => {
    for (const bad of [null, {}, { accounts: [] }, { connections: [] }, { accounts: [], connections: {} }, []] as JSON[]) expect(() => AiHere.installation(bad), JSON.stringify(bad)).toThrow()
    for (const bad of [null, {}, { accounts: [] }] as JSON[]) expect(() => AiHere.own(bad)).toThrow()
  })

  test('leaves out what a newer server has and this app cannot tell, and counts it, without losing the rest', () => {
    for (const newer of [{ state: 'novo' }, { answers: 'amigos' }, { provider: 'outro' }, { id: 3 }] as Record<string, JSON>[]) {
      const accounts: JSON[] = [{ ...claude, ...newer }, { ...claude, id: 's2' }]
      const here = AiHere.installation(settings({ accounts }))
      expect([here.accounts.map((a) => a.id), here.leftOut, here.keys.length]).toEqual([['s2'], 1, 1])
      expect([AiHere.own(accounts).accounts.length, AiHere.own(accounts).leftOut]).toEqual([1, 1])
    }
    const key = { provider: 'gemini', source: 'settings', state: 'nova', agents: 0 }
    const here = AiHere.installation(settings({ connections: [key] }))
    expect([here.keys, here.leftOut, here.accounts.length]).toEqual([[], 1, 1])
    // Connected all the same: it isn't offered as one to connect.
    expect(keysLeft(here)).not.toContain('gemini')
  })
})

describe('what is said of an account', () => {
  test('signing in comes first, then nobody, then its state', () => {
    expect(statusOf(one({ signingIn: true, state: 'signed-out' }))).toBe('signingIn')
    expect(statusOf(one({ answers: 'nobody', state: 'signed-out' }))).toBe('paused')
    expect(statusOf(one({ state: 'limited' }))).toBe('limited')
    expect(statusOf(one({ state: 'signed-out' }))).toBe('signed-out')
    expect(statusOf(one())).toBe('ready')
  })

  test('the hint says who can do something about it', () => {
    expect(hintOf(one({ answers: 'nobody' }), true)).toEqual({ kind: 'nobody' })
    expect(hintOf(one({ state: 'signed-out' }), true)).toEqual({ kind: 'signIn' })
    expect(hintOf(one({ state: 'signed-out', mine: false }), true)).toEqual({ kind: 'onlyOwner' })
    expect(hintOf(one({ state: 'signed-out' }), false)).toEqual({ kind: 'onlyAdmin' })
    expect(hintOf(one({ state: 'limited' }), true)).toEqual({ kind: 'limited', until: null })
    expect(hintOf(one({ state: 'limited', until: 9 }), true)).toEqual({ kind: 'limited', until: 9 })
    expect(hintOf(one(), true)).toBeNull()
  })

  test('only its person signs in again, and only while they run the installation', () => {
    const out = { state: 'signed-out' }
    expect(signsInAgain(one(out), true)).toBe(true)
    expect(signsInAgain(one(out), false)).toBe(false)
    expect(signsInAgain(one({ ...out, mine: false }), true)).toBe(false)
    expect(signsInAgain(one(), true)).toBe(false)
  })

  test('whom it answers is a choice only for who may make it', () => {
    expect(audienceOf(one(), true)).toBe('pick')
    expect(audienceOf(one(), false)).toBe('fixed')
    expect(audienceOf(one({ mine: false }), true)).toBe('fixed')
    // Bringing it back to its person alone is for either.
    expect(audienceOf(one({ mine: false, answers: 'everyone' }), true)).toBe('pick')
    expect(audienceOf(one({ answers: 'everyone' }), false)).toBe('pick')
    expect(audienceOf(one({ answers: 'nobody' }), true)).toBe('none')
  })

  test('the use of a window that renewed says nothing', () => {
    const usage = { fiveHour: { utilization: 0.426, resetsAt: 100 }, sevenDay: { utilization: 0.9, resetsAt: 50 } }
    expect(usageOf(one({ usage }), 60)).toEqual([{ window: 'session', percent: 43, resetsAt: 100 }])
    expect(usageOf(one({ usage }), 20).map((u) => u.window)).toEqual(['session', 'week'])
    expect(usageOf(one(), 20)).toEqual([])
  })

  test('a company account is Claude on a team or enterprise plan', () => {
    expect([ofCompany('anthropic', 'team'), ofCompany('anthropic', 'enterprise'), ofCompany('anthropic', 'max'), ofCompany('openai', 'team'), ofCompany('anthropic', null)]).toEqual([true, true, false, false, false])
  })
})

test('a new account takes the first free name, within what the server accepts', () => {
  expect(automaticNames('Claude de Ana').slice(0, 3)).toEqual(['Claude de Ana', 'Claude de Ana 2', 'Claude de Ana 3'])
  expect(automaticNames('Claude de Ana')).toHaveLength(9)
  expect(automaticNames('x'.repeat(60)).every((n) => n.length <= 40)).toBe(true)
})

describe('the keys and the default model', () => {
  const here = (more: Record<string, JSON> = {}) => AiHere.installation(settings(more))

  test('a provider already connected is not offered again, and one with no key never is', () => {
    const left = keysLeft(here())
    expect(left).toContain('gemini')
    expect(left).not.toContain('openai')
    expect(left).not.toContain('xai')
  })

  test('removing the server\'s own provider leaves the server\'s key', () => {
    expect(keyBody(here({ serverModel: 'gpt-6.2-sol' }), 'openai')).toBe('server')
    expect(keyBody(here(), 'openai')).toBe('gone')
    expect(keyBody(here({ serverModel: 'gpt-6.2-sol' }), 'anthropic')).toBe('gone')
  })

  test('the picker has what is connected, and the server\'s model only when there is one', () => {
    const picks = defaultPicks(catalog, here())
    expect(picks.every((p) => p.value !== null)).toBe(true)
    expect(picks[0]?.value?.account).toBe('s1')
    expect(picks.some((p) => p.value?.provider === 'openai' && p.value.account === undefined)).toBe(true)
    expect(defaultPicks(catalog, here({ serverModel: 'gpt-6.2-sol' }))[0]?.value).toBeNull()
    // One never signed in to answers nothing.
    expect(defaultPicks(catalog, here({ accounts: [{ ...claude, signedInAt: null }] })).some((p) => p.value?.account === 's1')).toBe(false)
  })

  test('what is wrong with the default is said', () => {
    const through = (account: Record<string, JSON>) => defaultNote(here({ accounts: [{ ...claude, ...account }], default: { provider: 'anthropic', model: 'claude-sonnet-5-6', account: 's1' } }))
    expect(defaultNote(here())).toEqual({ kind: 'missing', person: '' })
    expect(defaultNote(here({ serverModel: 'gpt-6.2-sol' }))).toBeNull()
    expect(defaultNote(here({ serverModel: 'gpt-6.2-sol', connections: [] }))).toEqual({ kind: 'keyStopped', person: '' })
    expect(defaultNote(here({ default: { provider: 'gemini', model: 'x' } }))).toEqual({ kind: 'keyStopped', person: '' })
    expect(through({ state: 'signed-out' })).toEqual({ kind: 'stopped', person: 'Ana' })
    expect(through({ state: 'signed-out', mine: false })).toEqual({ kind: 'stoppedOther', person: 'Ana' })
    expect(through({ id: 'gone' })).toEqual({ kind: 'stopped', person: '' })
    expect(through({ answers: 'nobody' })).toEqual({ kind: 'nobody', person: 'Ana' })
    expect(through({})).toEqual({ kind: 'onlyYou', person: 'Ana' })
    expect(through({ mine: false })).toEqual({ kind: 'onlyOne', person: 'Ana' })
    expect(through({ answers: 'everyone' })).toBeNull()
  })
})
