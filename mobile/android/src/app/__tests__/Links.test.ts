import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { SignInReturn, type SignInEnd, whenRead } from '../../core/Connections'

/**
 * The links the system hands over. Android keeps the one that opened the app and gives it again when the app is
 * opened from the recents; and one that comes while the app is being brought back arrives before anything listens.
 */
const { kept, system } = vi.hoisted(() => ({
  kept: new Map<string, string>(),
  system: { last: null as string | null, hear: null as ((e: { url: string }) => void) | null },
}))
vi.mock('@react-native-async-storage/async-storage', () => ({
  default: { getItem: async (k: string) => kept.get(k) ?? null, setItem: async (k: string, v: string) => { kept.set(k, v) } },
}))
vi.mock('expo-linking', () => ({
  // The activity's first intent: what React Native goes by, which never has a link that came after it.
  getInitialURL: async () => null,
  getLinkingURL: () => system.last,
  clearInitialURL: () => { system.last = null },
  addEventListener: (_: string, hear: (e: { url: string }) => void) => {
    system.hear = hear
    return { remove: () => { system.hear = null } }
  },
}))

const back = (state: string): string => `popos://sign-in-return?url=https%3A%2F%2Fana.example.com&code=the-code&state=${state}`

/** The app opened from nothing, with the link the system has for it. Null: none reaches Home. */
async function opened(link: string | null): Promise<string | null> {
  vi.resetModules()
  system.last = link
  const { Links } = await import('../Links')
  await Links.start()
  return Links.arrived
}

beforeEach(() => {
  vi.stubGlobal('__DEV__', false)
  vi.useFakeTimers({ toFake: ['Date'] })
  kept.clear()
})
afterEach(() => { vi.useRealTimers() })

test('one that came while the app was being brought back is not lost', async () => {
  expect(await opened(back('s1'))).toBe(back('s1'))
})

/**
 * When a service's way back counts as used. Only the server's answer to it says so, or the 10 minutes the server keeps
 * a sign-in. Tapped with the app open, it is always tried again: the server takes a code once, and says so.
 */
describe('the same way back, tapped again', () => {
  const connected = SignInReturn.finished(200, '{"name":"Linear"}')
  const cases: { was: string; end: SignInEnd | null; minutes?: number; closed: 'tried again' | 'let go' }[] = [
    { was: 'arrived and not sent yet: the app was closed, or this phone had no such server', end: null, closed: 'tried again' },
    { was: 'sent, and the app was closed before an answer', end: null, closed: 'tried again' },
    { was: 'sent, and the network fell', end: { kind: 'inDoubt' }, closed: 'tried again' },
    { was: 'sent, and what is in front of the server answered', end: SignInReturn.finished(502, '<html>'), closed: 'tried again' },
    { was: "sent with a key that worked no more: the session ended meanwhile", end: SignInReturn.finished(401, ''), closed: 'tried again' },
    { was: 'refused by the server', end: SignInReturn.finished(400, '{"error":"Too late."}'), closed: 'let go' },
    { was: 'finished', end: connected, closed: 'let go' },
    { was: 'never answered, 9 minutes ago', end: null, minutes: 9, closed: 'tried again' },
    { was: 'never answered, 10 minutes ago', end: null, minutes: 10, closed: 'let go' },
    { was: 'in doubt, 10 minutes ago', end: { kind: 'inDoubt' }, minutes: 10, closed: 'let go' },
  ]
  test.each(cases)('$was: $closed when the app was closed, and always when it is open', async ({ end, minutes = 0, closed }) => {
    expect(await opened(back('s1'))).toBe(back('s1'))
    const { Links } = await import('../Links')
    Links.arrived = null
    if (end !== null) Links.signInAnswered('s1', end)
    vi.setSystemTime(Date.now() + minutes * 60_000)
    system.hear!({ url: back('s1') })
    expect(Links.arrived).toBe(back('s1'))
    expect(await opened(back('s1'))).toBe(closed === 'tried again' ? back('s1') : null)
    // It says nothing of another sign-in, and the code is kept nowhere.
    expect(await opened(back('s2'))).toBe(back('s2'))
    expect(JSON.stringify([...kept])).not.toContain('the-code')
  })

  test('each of the last ones that ended is let go, and not only the last', async () => {
    await opened(null)
    const { Links } = await import('../Links')
    const states = Array.from({ length: 20 }, (_, i) => `s${i}`)
    for (const s of states) {
      system.hear!({ url: back(s) })
      Links.signInAnswered(s, connected)
    }
    for (const s of states) expect(await opened(back(s))).toBeNull()
  })

  test('arrived while the app was at something else: kept until that ends, also during a pairing', () => {
    const pairing = 'tucano://connect?url=https%3A%2F%2Fana.example.com&code=c'
    for (const link of [back('s1'), pairing]) {
      expect(whenRead(link, { pairing: false, covered: false })).toBe('now')
      expect(whenRead(link, { pairing: false, covered: true })).toBe('after')
    }
    // During a pairing, one more code is let go: it would be refused as used.
    for (const covered of [false, true]) {
      expect(whenRead(back('s1'), { pairing: true, covered })).toBe('after')
      expect(whenRead(pairing, { pairing: true, covered })).toBe('never')
    }
  })

  test('twice in a row, before any answer: both go, and the first answer is the one that counts', async () => {
    await opened(null)
    const { Links } = await import('../Links')
    for (const end of [connected, SignInReturn.finished(400, '{"error":"Used."}')]) {
      system.hear!({ url: back('s1') })
      expect(Links.arrived).toBe(back('s1'))
      Links.arrived = null
      Links.signInAnswered('s1', end)
    }
    expect(await opened(back('s1'))).toBeNull()
  })
})

test('one on its way is not taken a second time by a screen that starts over', async () => {
  await opened(back('s1'))
  const { Links } = await import('../Links')
  Links.arrived = null
  system.last = back('s1')
  await Links.start()
  expect(Links.arrived).toBeNull()
})

test('a link to connect this phone is asked about each time, as before', async () => {
  const link = 'tucano://connect?url=https%3A%2F%2Fana.example.com&code=c'
  expect(await opened(link)).toBe(link)
  expect(await opened(link)).toBe(link)
})

test('what was kept and reads as something else counts for nothing', async () => {
  for (const bad of ['{', 'null', '{"a":1}', '[1,null]', '[["s1"]]', '[["s1","0"]]']) {
    kept.set('signIns:back', bad)
    expect(await opened(back('s1'))).toBe(back('s1'))
  }
})

test('a sign-in begun here is expected back on its server for 10 minutes, also after the system closed the app', async () => {
  await opened(null)
  let { Links } = await import('../Links')
  expect(Links.signInUnderWay('ana')).toBe(false)
  Links.signInBegun('ana')
  for (const minutes of [0, 9, 10]) {
    await opened(back('s1'))
    ;({ Links } = await import('../Links'))
    const begun = Date.now()
    vi.setSystemTime(begun + minutes * 60_000)
    expect([Links.signInUnderWay('ana'), Links.signInUnderWay('bia')]).toEqual([minutes < 10, false])
    vi.setSystemTime(begun)
  }
})
