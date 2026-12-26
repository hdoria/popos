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
  '#490 connectors': [
    'addCatalogConnector', 'addConnector', 'authorizeConnector', 'connectorCatalog', 'finishConnectorAuth', 'ownApp',
    'ownAppGuide', 'reconnectConnector', 'removeConnector', 'setConnectorToken', 'setOwnApp', 'updateTool',
  ],
  '#492 AI accounts': [
    'addAccount', 'installEngine', 'loginAccount', 'loginEngine', 'loginInput', 'loginScreen', 'refreshEngines',
    'removeAccount', 'stopLogin', 'testEngine',
  ],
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
    setPush: ['Chat.swift', 'FirstSteps.swift', 'Root.swift', 'Store.swift'],
  },
  Android: {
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
    'Store.swift: call(method)', 'Store.swift: call(method)', 'Store.swift: request(method)', 'Store.swift: request(method)', 'Store.swift: request(method)',
  ],
  Android: [
    'Advanced.tsx: request(method)', 'Advanced.tsx: request(method)', 'Store.ts: act(method)', 'Store.ts: call(method)',
    'Store.ts: call(method)', 'Store.ts: request(method)',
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

/** Rights the server never said, written by a screen: its own, or a form opened on the role alone. */
const GUESSED = /\bInviteRights\((?!\))|setOpened\((?!form\))|opened = (?!(?:rights|opened)\b)\S/

/** What each screen asks of the core, which has the tests: that it asks, and not that it draws it well. */
const WIRED: Record<string, Record<string, RegExp>> = {
  iPhone: {
    'cancelling takes the invite back': /role: \.destructive\) \{ cancel\(i\) \}[\s\S]*func cancel\([^{]*\{\s+Task \{\s+do \{\s+if try await desk\.revoke\(i\) == \.gone \{\s+store\.problem = /,
    'what the person sees is asked': /let scoped = draft\.asksAccess\(opened\)[\s\S]*if scoped \{ access\(/,
    'the form waits for the live snapshot and the rights': /access\.form\(store\.me, loaded: store\.loaded\)[\s\S]*onChange\(of: form, initial: true\) \{ if opened == nil, case \.open\(let rights\) = form/,
    'the rights are read again at the news': /\.task\(id: Moment\(people: store\.peopleRevision, invites: store\.invitesRevision\)\) \{ await access\.read\(store\) \}/,
    'signed out, the rights go': /\.closedOut\(store\) \{ access\.close\(\) \}/,
    'signed out, the form and its link go': /\.closedOut\(store\) \{ dismiss\(\) \}[\s\S]*\.closedOut\(store\) \{ desk\.close\(\) \}/,
    'signed out, the list and its links go': /\.closedOut\(store\) \{ desk\.close\(\); canceling = nil \}/,
    'a link closed brings the next': /onDismiss: \{ desk\.sent\(\); ready = desk\.ready\.first \}/,
    'a screen reader hears whose invite it is': /spoken\(String\(localized: "Gerar outro link"\), i\)[\s\S]*spoken\(String\(localized: "Cancelar convite"\), i\)/,
    'the link says what it gives': /said\(ready\.summary\)/,
  },
  Android: {
    'cancelling takes the invite back': /const cancel = [^\n]*\s+void desk\.revoke\(i\)\.then\([\s\S]*end === 'gone'\) store\.problem = [\s\S]*onConfirm=\{\(\) => cancel\(canceling\)\}/,
    'what the person sees is asked': /const scoped = draft\.asksAccess\(opened\)[\s\S]*\{scoped \? \(/,
    'the form waits for the live snapshot and the rights': /const form = access\.form\(store\.me, store\.loaded\)[\s\S]*form instanceof InviteRights\) setOpened\(form\)/,
    'the rights are read again at the news': /void access\.read\(store\)\s+\}, \[store, access, people, invitesRevision\]\)/,
    'signed out, the rights go': /useClosedOut\(\(\) => access\.close\(\)\)/,
    'signed out, the form and its link go': /useClosedOut\(\(\) => desk\.close\(\)\)[\s\S]*useClosedOut\(onDismiss\)/,
    'signed out, nothing waits to be confirmed': /useClosedOut\(\(\) => setCanceling\(null\)\)/,
    'a link closed brings the next': /<InviteReady key=\{ready\.id\} ready=\{ready\} onDismiss=\{\(\) => desk\.sent\(\)\} \/>/,
    'a screen reader hears whose invite it is': /label=\{spoken\(t\('Gerar outro link'\), i\)\}[\s\S]*label=\{spoken\(t\('Cancelar convite'\), i\)\}/,
    'the link says what it gives': /said\(ready\.summary\)/,
  },
}

// The screens have no tests, and the iPhone's Store none either: what they must not lose, by their source.
describe.each([
  ['iPhone', 'ios/Tucano/Invites.swift', 'ios/Core/Sources/TucanoCore', /\b(?:print|debugPrint|dump|NSLog|os_log|Logger)\s*\(/],
  ['Android', 'android/src/screens/Invites.tsx', 'android/src/core', /\bconsole\s*\./],
] as const)('inviting, in the %s app', (app, screen, core, log) => {
  const extension = app === 'iPhone' ? 'swift' : 'ts'
  const files = [screen, `${core}/Invites.${extension}`, `${core}/InviteDesk.${extension}`, `${core}/InviteAccess.${extension}`].map((path) => readFileSync(join(mobile, path), 'utf8'))

  it('asks about each method it leads to', () => {
    expect(INVITING.filter((name) => !apps[app].gates.has(name))).toEqual([])
  })

  it('writes to no log', () => {
    expect(files.filter((text) => log.test(text))).toEqual([])
  })

  it('does what the core decides, and guesses nothing', () => {
    expect(Object.keys(WIRED[app]).filter((what) => !WIRED[app][what].test(files[0]))).toEqual([])
    expect(GUESSED.exec(files[0])?.[0]).toBeUndefined()
  })
})

it('the iPhone hears that the invites or the people changed', () => {
  const store = readFileSync(join(mobile, 'ios/Tucano/Store.swift'), 'utf8')
  expect(store).toMatch(/case \.invites: invitesRevision \+= 1/)
  expect(store).toMatch(/case \.people\(let list, let gone\):\s+people = list\s+peopleRevision \+= 1/)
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

// No test draws the screens, so what decides these two is read in them.
it('only an admin sees the button that pauses everything, and each step of the opening is told as it is left', () => {
  const screens = join(mobile, 'android/src/screens')
  expect(readFileSync(join(screens, 'More.tsx'), 'utf8')).toMatch(/\n( *)\{store\.isAdmin \? \((?:(?!\n\1\) : null\})[\s\S])*Pausar tudo/)
  expect(readFileSync(join(screens, 'Onboarding.tsx'), 'utf8')).toMatch(/store\.leftStep\(step, later\)/)
  const iphone = (file: string): string => readFileSync(join(mobile, 'ios/Tucano', file), 'utf8')
  expect(iphone('Root.swift')).toMatch(/\n( *)if store\.isAdmin \{(?:(?!\n\1\}\n)[\s\S])*Pausar tudo/)
  expect(iphone('Onboarding.swift')).toMatch(/store\.leftStep\(step, later: later\)/)
})

// What the Core decides has its tests there (PreferencesTests.swift). That the app asks it, and when, is read here.
const KEPT: Record<string, [string, RegExp][]> = {
  'signed out, the preferences and the look of who was here go': [
    ['Store.swift', /if phase == \.signedOut \{\s+Offline\.erase\(server\.id\)(?:(?!\n {12}\}\n)[\s\S])*\n {16}preferences\.left\(\)\n/],
    ['Offline.swift', /static func erase\((?:(?!\n {4}\}\n)[\s\S])*\n {8}UserDefaults\.standard\.removeObject\(forKey: Spoken\.key\(id\)\)/],
    ['Offline.swift', /static func erase\((?:(?!\n {4}\}\n)[\s\S])*\n {8}UserDefaults\.standard\.set\(Look\.system\.rawValue, forKey: "appearance"\)/],
  ],
  'the preferences hear the whole state and each piece of news': [
    ['Store.swift', /link\.call\("snapshot"[^\n]*\n[^\n]*\n\s+preferences\.opened\(snap\.settings\)/],
    ['Store.swift', /case \.settings\(let s\):\s+preferences\.heard\(s\)/],
  ],
  'a state asked for again waits for the one on its way': [
    ['Store.swift', /func reload\(\) async \{\s+await reread\(\)\s+await catchUp\(\)\s+\}/],
    ['Store.swift', /func reread\(\) async \{ await reloading\?\.value \}/],
  ],
  'a pause, told or accepted, reaches the replies, and what is told the computers too': [
    ['Store.swift', /case \.agentsPaused\(let paused\):\s+preferences\.heard\(paused: paused\)\s+pauseReplies\(\)\s+computers\.doubt\(\)/],
    ['Store.swift', /"pauseAgents"[^\n]*\n\s+if end\.keep != nil \{ self\.pauseReplies\(\) \}/],
    ['Store.swift', /func pauseReplies\(\) \{\s+replyBook\.access\.paused = settings\.raw\["paused"\] == \.bool\(true\)/],
  ],
  'how dark it was picked shows while it is saved, and is kept': [
    ['Store.swift', /func look\(black: Bool\) -> Look \{ preferences\.look\(black: black\) \}/],
    ['Root.swift', /onChange\(of: store\.loaded \? store\.look\(black: black\) : nil, initial: true\)/],
    ['Root.swift', /store\.setLook\(look\) \{ black = \$0 \}/],
  ],
  'a text saved longer than its field stays whole': [
    ['Join.swift', /onChange\(of: name\) \{ before, now in name = limited\(before, now, max: 60, saved: store\.me\?\.name \?\? ""\) \}/],
    ['Join.swift', /onChange\(of: about\) \{ before, now in about = limited\(before, now, max: 200, saved: was \?\? ""\) \}/],
    ['Onboarding.swift', /onChange\(of: name\) \{ before, now in name = limited\(before, now, max: 60, saved: store\.me\?\.name \?\? ""\) \}/],
  ],
}

it.each(Object.entries(KEPT))('on the iPhone, %s', (_, asks) => {
  for (const [file, how] of asks) expect(readFileSync(join(mobile, 'ios/Tucano', file), 'utf8')).toMatch(how)
})
