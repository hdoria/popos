import { readFileSync, readdirSync } from 'node:fs'
import { basename, join } from 'node:path'
import { describe, expect, it } from 'vitest'

// What the phone apps call against what the server answers. The server has one list: the root's
// test/fixtures/tucano-rpc.json, which test/postgres-web-chat.test.ts holds to the running server.
//
// It reads the source and draws no screen, so it doesn't see:
// - a `serves` that names the wrong method, or whose answer hides nothing;
// - a gate gone from a file that asks about the same method somewhere else;
// - a new name that isn't one of Tucano's and reaches one of the PASSED_ON calls in a variable.

/**
 * What the apps still call and the server doesn't answer, by the issue that will replace it. A new
 * absent method fails here, and so does one that no longer belongs: each issue takes its own out.
 */
const EXCEPTIONS: Record<string, string[]> = {
  '#488 memories': ['decideMemory'],
  '#489 skills': ['decideSkill', 'linkSkill', 'localSkills'],
  '#490 connectors': [
    'addCatalogConnector', 'addConnector', 'authorizeConnector', 'connectorCatalog', 'finishConnectorAuth', 'ownApp',
    'ownAppGuide', 'reconnectConnector', 'removeConnector', 'setConnectorToken', 'setOwnApp', 'updateTool',
  ],
  '#492 AI accounts': [
    'addAccount', 'installEngine', 'loginAccount', 'loginEngine', 'loginInput', 'loginScreen', 'refreshEngines',
    'removeAccount', 'stopLogin', 'testEngine',
  ],
  '#493 computers and browsers': ['browserAction', 'browserInput', 'computerAction', 'stopService'],
  '#494 import and export': ['exportTeam', 'harnessMcps', 'importAgents', 'importHarnessMcp', 'importTeam', 'localPath'],
  '#495 integrations': ['checkTrigger', 'setGithubToken', 'setJevKey', 'setTelegramToken', 'unpairTelegram'],
  '#150 push notifications': ['setPush'],
}

/** The exceptions that no `serves` names, by why. Any other has to be asked about in both apps. */
const UNGATED: Record<string, string[]> = {
  'in the connectors, which open with connectorCatalog, addCatalogConnector and addConnector': [
    'authorizeConnector', 'finishConnectorAuth', 'ownApp', 'ownAppGuide', 'reconnectConnector', 'removeConnector',
    'setConnectorToken', 'setOwnApp', 'updateTool',
  ],
  'in the sign-in sheet, which loginEngine and loginAccount open': ['loginInput', 'loginScreen', 'stopLogin'],
}

/** The exceptions with a way in from more than one file: each of these files has to ask. */
const WAYS_IN: Record<string, Record<string, string[]>> = {
  iPhone: {
    decideMemory: ['MemoryUsage.swift', 'Root.swift'],
    decideSkill: ['Root.swift', 'SkillScreens.swift'],
    setPush: ['Chat.swift', 'FirstSteps.swift', 'Root.swift', 'Store.swift'],
  },
  Android: {
    decideMemory: ['MemoryUsage.tsx', 'More.tsx'],
    decideSkill: ['More.tsx', 'Skills.tsx'],
    setPush: ['Chat.tsx', 'More.tsx', 'StartFirstSteps.tsx', 'Store.ts', 'Today.tsx'],
  },
}

/**
 * The calls whose method isn't written there: the wrappers of the Store and the Link, and the
 * sign-ins, which choose between two. A new one hides its names from this test: write the name in
 * the call, or add the place here once you know what goes through it.
 */
const PASSED_ON: Record<string, string[]> = {
  iPhone: [
    'Advanced.swift: request(method)', 'Link.swift: call(method)', 'LoginSheet.swift: request(method)', 'Store.swift: act(method)',
    'Store.swift: call(method)', 'Store.swift: call(method)', 'Store.swift: request(method)', 'Store.swift: request(method)',
  ],
  Android: [
    'Advanced.tsx: request(method)', 'Advanced.tsx: request(method)', 'Store.ts: act(method)', 'Store.ts: call(method)',
    'Store.ts: call(method)',
  ],
}

/** Asked about and never called: answered only while the server can do something else, by what it says. */
const SIGNS: Record<string, string> = { myEmail: 'the server sends email' }

type Inventory = { sameName: string[]; forkOnly: string[]; forkOptional: Record<string, string[]>; areas: Record<string, string[]> }

const mobile = join(__dirname, '../../../..')
const inventory: Inventory = JSON.parse(readFileSync(join(mobile, '../test/fixtures/tucano-rpc.json'), 'utf8'))
const answered = new Set([...inventory.sameName, ...inventory.forkOnly, ...Object.values(inventory.forkOptional).flat()])
const inherited = new Set(Object.values(inventory.areas).flat().filter((name) => !answered.has(name)))

function sources(folder: string, extension: RegExp): string[] {
  return readdirSync(folder, { recursive: true, encoding: 'utf8' })
    .filter((path) => extension.test(path) && !/__tests__|__preview__|generated/.test(path))
    .map((path) => join(folder, path))
}

const GATE = /\bserves\(([^()]*)\)/g
const NAME = /(["'`])([A-Za-z][A-Za-z0-9]*)\1/g
const CALL = /\b(request|call|perform|act)(?:<[^()]*?>)?\(/g
/** The first argument, when it is the whole name. */
const WRITTEN = /^\s*(["'`])([A-Za-z][A-Za-z0-9]*)\1\s*[,)]/
/** `func call(`, and in TypeScript `call(method: string` or `request(req) {`. */
const DEFINED = { before: /\bfunc $/, after: /^(?:\w+\??:|\w+\) \{)/ }
/** Same words, not the server's methods: others' functions, and calls with nothing to name one. */
const ELSEWHERE = { before: /\b(?:hasOwnProperty|http|Http\.default)\.$/, after: /^\s*\)/ }

const names = (code: string): string[] => [...code.matchAll(NAME)].map((found) => found[2])

function read(files: string[]) {
  const called = new Set<string>()
  const gates = new Map<string, Set<string>>()
  const passedOn: string[] = []
  for (const path of files) {
    const file = basename(path)
    const text = readFileSync(path, 'utf8')
    for (const gate of text.matchAll(GATE)) for (const name of names(gate[1])) gates.set(name, (gates.get(name) ?? new Set()).add(file))
    // A gate names a method without calling it.
    const code = text.replace(GATE, '')
    for (const call of code.matchAll(CALL)) {
      // `act` is the Store's own; a screen has another, for its browser.
      if (call[1] === 'act' && !/^Store\.\w+$/.test(file)) continue
      const before = code.slice(Math.max(0, call.index - 30), call.index)
      const after = code.slice(call.index + call[0].length)
      if ([ELSEWHERE, DEFINED].some((other) => other.before.test(before) || other.after.test(after))) continue
      const written = WRITTEN.exec(after)
      if (written) called.add(written[2])
      else passedOn.push(`${file}: ${call[1]}(${after.trimStart().split(/[,)\n]/, 1)[0]})`)
    }
    // The name may reach the call through a variable (`method = … ? "loginEngine" : "loginAccount"`).
    for (const name of names(code)) if (inherited.has(name)) called.add(name)
  }
  return { called, gates, passedOn: passedOn.sort() }
}

const apps = {
  iPhone: read([...sources(join(mobile, 'ios/Tucano'), /\.swift$/), ...sources(join(mobile, 'ios/Core/Sources'), /\.swift$/)]),
  Android: read(sources(join(mobile, 'android/src'), /\.tsx?$/)),
}

const exceptions = Object.values(EXCEPTIONS).flat().sort()

describe.each(Object.entries(apps))('the methods the %s app calls', (app, { called, gates, passedOn }) => {
  it('are found in its source', () => {
    expect(called.size).toBeGreaterThan(60)
    expect(called).toContain('snapshot')
  })

  it('are written in the call, but for the wrappers', () => {
    expect(passedOn).toEqual(PASSED_ON[app])
  })

  it('are answered by the server, but for the exceptions', () => {
    expect([...called].filter((name) => !answered.has(name)).sort()).toEqual(exceptions)
  })

  it('are asked about when the server lacks them', () => {
    expect(exceptions.filter((name) => !gates.has(name))).toEqual(Object.values(UNGATED).flat().sort())
  })

  it('are asked about by each way in', () => {
    const many = exceptions.filter((name) => (gates.get(name)?.size ?? 0) > 1)
    expect(Object.fromEntries(many.map((name) => [name, [...gates.get(name)!].sort()]))).toEqual(WAYS_IN[app])
  })

  it('are the ones its screens ask about', () => {
    expect([...gates.keys()].filter((name) => !called.has(name))).toEqual(Object.keys(SIGNS))
    expect(Object.keys(SIGNS).filter((name) => !answered.has(name))).toEqual([])
  })
})

const INVITING = ['invitePerson', 'myEmail', 'openInvites', 'renewInvite', 'revokeInvite', 'teams']

// The screens have no tests, and the iPhone's Store none either: what they must not lose, by their source.
describe.each([
  ['iPhone', 'ios/Tucano/Invites.swift', 'ios/Core/Sources/TucanoCore', /\b(?:print|debugPrint|dump|NSLog|os_log|Logger)\s*\(/],
  ['Android', 'android/src/screens/Invites.tsx', 'android/src/core', /\bconsole\s*\./],
] as const)('inviting, in the %s app', (app, screen, core, log) => {
  const extension = app === 'iPhone' ? 'swift' : 'ts'
  const files = [screen, `${core}/Invites.${extension}`, `${core}/InviteDesk.${extension}`].map((path) => readFileSync(join(mobile, path), 'utf8'))

  it('asks about each method it leads to', () => {
    expect(INVITING.filter((name) => !apps[app].gates.has(name))).toEqual([])
  })

  it('writes to no log', () => {
    expect(files.filter((text) => log.test(text))).toEqual([])
  })
})

it('the iPhone reads the invites and the rights again when the server says so', () => {
  const store = readFileSync(join(mobile, 'ios/Tucano/Store.swift'), 'utf8')
  expect(store).toMatch(/case \.invites: invitesRevision \+= 1/)
  expect(store).toMatch(/case \.people\(let list, let gone\):\s+people = list\s+peopleRevision \+= 1/)
  expect(readFileSync(join(mobile, 'ios/Tucano/Invites.swift'), 'utf8')).toMatch(/Moment\(people: store\.peopleRevision, invites: store\.invitesRevision/)
})

it('the iPhone drops the rights, and the open invites with them, when the person signs out', () => {
  const reader = /struct InviteAccessReader[\s\S]*?\n}\n/.exec(readFileSync(join(mobile, 'ios/Tucano/Invites.swift'), 'utf8'))?.[0]
  expect(reader).toMatch(/\.onChange\(of: store\.me\) \{ show\(\) \}/)
})

// The Android Store is run against a server that keeps what it is sent (Store.test.ts, and the root's
// test/postgres-mobile-preferences.test.ts). The iPhone's isn't, so what it writes in the call is read here.
const PREFERENCES = {
  setMyTheme: 'theme', setMyLanguage: 'language', pauseAgents: 'paused', setMyPicture: 'picture', putOffFirstSetup: 'later', endArrival: undefined,
}

describe.each([['iPhone', 'ios/Tucano/Store.swift'], ['Android', 'android/src/app/Store.ts']])('the preferences in the %s Store', (_, store) => {
  it.each(Object.entries(PREFERENCES))('%s says what the server reads: %s', (method, param) => {
    const code = readFileSync(join(mobile, store), 'utf8')
    const sent = [...code.matchAll(new RegExp(`["']${method}["'], [[{]:?\\s*["']?(\\w+)?`, 'g'))].map((call) => call[1])
    expect(sent).toEqual([param])
  })
})
