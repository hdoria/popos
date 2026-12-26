import { beforeEach, expect, test, vi } from 'vitest'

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

/** The server said how that one ended. */
async function ended(state: string): Promise<void> {
  const { Links } = await import('../Links')
  Links.signInEnded(state)
}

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
  kept.clear()
})

test('one that came while the app was being brought back is not lost', async () => {
  expect(await opened(back('s1'))).toBe(back('s1'))
})

test("a service's way back that the server answered isn't taken again, however often the system gives it", async () => {
  await opened(back('s1'))
  await ended('s1')
  system.hear!({ url: back('s2') })
  await ended('s2')
  expect(await opened(back('s1'))).toBeNull()
  expect(await opened(back('s2'))).toBeNull()
  expect(await opened(back('s3'))).toBe(back('s3'))
  // The code goes nowhere: what is kept says only which one it was.
  expect(JSON.stringify([...kept])).not.toContain('the-code')
})

test('one the app was closed in the middle of is taken again when it opens', async () => {
  await opened(back('s1'))
  // Closed before the server answered: the code may never have reached it.
  expect(await opened(back('s1'))).toBe(back('s1'))
  await ended('s1')
  expect(await opened(back('s1'))).toBeNull()
})

test('one on its way is not taken a second time by a screen that starts over', async () => {
  await opened(back('s1'))
  const { Links } = await import('../Links')
  Links.arrived = null
  system.last = back('s1')
  await Links.start()
  expect(Links.arrived).toBeNull()
})

test('one tapped while the app is open is always heard: it may be another try', async () => {
  await opened(back('s1'))
  const { Links } = await import('../Links')
  Links.arrived = null
  system.hear!({ url: back('s1') })
  expect(Links.arrived).toBe(back('s1'))
})

test('a link to connect this phone is asked about each time, as before', async () => {
  const link = 'tucano://connect?url=https%3A%2F%2Fana.example.com&code=c'
  expect(await opened(link)).toBe(link)
  expect(await opened(link)).toBe(link)
})

test('what was kept and reads as something else counts for nothing', async () => {
  for (const bad of ['{', 'null', '{"a":1}', '[1,null]']) {
    kept.set('signIns:ended', bad)
    expect(await opened(back('s1'))).toBe(back('s1'))
  }
})
