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
  '#491 settings': ['updateSettings'],
  '#492 AI accounts': [
    'addAccount', 'installEngine', 'loginAccount', 'loginEngine', 'loginInput', 'loginScreen', 'refreshEngines',
    'removeAccount', 'stopLogin', 'testEngine',
  ],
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
    updateSettings: ['Onboarding.swift', 'Root.swift'],
  },
  Android: {
    setPush: ['Chat.tsx', 'More.tsx', 'StartFirstSteps.tsx', 'Store.ts', 'Today.tsx'],
    updateSettings: ['More.tsx', 'Onboarding.tsx'],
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

const FILING = ['exportAgents', 'importAgentFile', 'previewAgentFile']

/** What each screen of agents in a file asks of the core, or must not lose. */
const FILED: Record<string, Record<string, RegExp>> = {
  iPhone: {
    'out of the right or signed out, both sheets go with what they held':
      /phase == \.signedOut \|\| !allowed, initial: true\)[\s\S]*\.leaves\(store, allowed: store\.exportsAgents\) \{\s+desk\.close\(\)[\s\S]*ExportFile\.erase\(\)\s+dismiss\(\)[\s\S]*\.leaves\(store, allowed: store\.importsAgents\) \{\s+desk\.close\(\)[\s\S]*?dismiss\(\)/,
    'nothing is picked while an import is on its way': /\{ picking = true \}\.disabled\(desk\.sending\)/,
    'nothing is confirmed while a file is read': /desk\.confirm\(\)(?:(?!Button)[\s\S])*\.disabled\(desk\.sending \|\| desk\.reading\)/,
    'what the server found shows': /if !file\.findings\.isEmpty \{\s+Section \{\s+ForEach\(Array\(file\.findings\.enumerated\(\)\)[\s\S]*Quoted\(text: f\.text/,
    'the skills show, whole': /ForEach\(Array\(preview\.skills\.enumerated\(\)\)[\s\S]*coming\(s\)[\s\S]*if !a\.skills\.isEmpty \{ Said[\s\S]*Quoted\(text: s\.about[\s\S]*Quoted\(text: s\.body/,
    'what stays out shows': /if !preview\.left\.isEmpty \{\s+Section \{ ForEach\(preview\.left, id: \\\.self\) \{ Text\(verbatim: leftName/,
    'the file shared is taken out when that ends': /onDismiss: \{ ExportFile\.erase\(\) \}\) \{ ShareSheet/,
    'nothing is saved but by the button': /^(?:(?!desk\.confirm\(\))[\s\S])*Button \{ run \{ try await desk\.confirm\(\) \} \}(?:(?!desk\.confirm\(\))[\s\S])*$/,
    'the news of the team settles a doubt': /onChange\(of: store\.agents\) \{ desk\.look\(\) \}/,
    'a cut text says so, and opens whole': /if start\.more \{ Button\("Continua: abrir o texto inteiro"\) \{ open = true \}[\s\S]*Whole\(text: text/,
    'the words of the file are plain text': /^(?![\s\S]*(?:MarkdownView|AttributedString|\bLink\())[\s\S]*Text\(verbatim: oneLine\(text\)\)/,
  },
  Android: {
    'out of the right or signed out, both sheets go with what they held':
      /const out = !allowed \|\| phase === 'signedOut'[\s\S]*desk\.close\(\)\s+onDismiss\(\)[\s\S]*if \(useLeaving\(store\.exportsAgents, desk, onDismiss\)\) return null[\s\S]*if \(useLeaving\(store\.importsAgents, desk, onDismiss\)\) return null/,
    'nothing is picked while an import is on its way': /enabled=\{!sending\} onClick=\{pick\}/,
    'nothing is confirmed while a file is read': /enabled=\{!sending && !reading\}\s+busy=\{sending\}\s+onClick=\{\(\) => run\(desk\.confirm\(\)\)\}/,
    'what the server found shows': /file\.findings\.length > 0 \? \([\s\S]*file\.findings\.map\([\s\S]*<Quoted text=\{f\.text\}/,
    'the skills show, whole': /preview\.skills\.map\(\(s\) => <SkillComing[\s\S]*a\.skills\.length > 0 \? <Said[\s\S]*<Quoted text=\{s\.description\}[\s\S]*<Quoted text=\{s\.body\}/,
    'what stays out shows': /preview\.left\.length > 0 \? \([\s\S]*preview\.left\.map\(\(x\) => <Text/,
    'the file shared is taken out when that ends': /await shareExport\(file\.name, file\.text, \(out\) => shareFiles\(\[out\]\)\)/,
    'nothing is saved but by the button': /^(?:(?!desk\.confirm\(\))[\s\S])*onClick=\{\(\) => run\(desk\.confirm\(\)\)\}(?:(?!desk\.confirm\(\))[\s\S])*$/,
    'the news of the team settles a doubt': /useEffect\(\(\) => desk\.look\(\), \[desk, agents\]\)/,
    'a cut text says so, and opens whole': /start\.more \? <SmallButton title=\{t\('Continua: abrir o texto inteiro'\)\}[\s\S]*<Whole text=\{text\}/,
    'the words of the file are plain text': /^(?![\s\S]*(?:MarkdownView|TalkText|Linking|dataDetectorType))[\s\S]*\{oneLine\(text\)\}/,
  },
}

it('only who may sees the ways to export and to import agents', () => {
  const [team, screens] = ['android/src/screens/Team.tsx', 'ios/Tucano/Screens.swift'].map((path) => readFileSync(join(mobile, path), 'utf8'))
  expect(team).toMatch(/\{store\.importsAgents \? <MenuChoice title=\{t\('Importar de um arquivo'\)\}/)
  expect(team).toMatch(/\{store\.exportsAgents && !a\.archived && !a\.deleted \? <HeroAction icon=\{Icons\.IosShare\}/)
  expect(screens).toMatch(/if store\.importsAgents \{ Button\("Importar de um arquivo"/)
  expect(screens).toMatch(/if store\.exportsAgents && !a\.archived && !a\.deleted \{\s+ToolbarItem\(placement: \.primaryAction\) \{ Button \{ exporting = true \}/)
  for (const opens of [/setImporting\(true\)/g, /setExporting\(true\)/g]) expect(team.match(opens)).toHaveLength(1)
  for (const opens of [/importing = true/g, /exporting = true/g]) expect(screens.match(opens)).toHaveLength(1)
})

it('the iPhone takes out a file of agents when the app opens and when a server is forgotten', () => {
  const [app, offline] = ['TucanoApp.swift', 'Offline.swift'].map((name) => readFileSync(join(mobile, 'ios/Tucano', name), 'utf8'))
  expect(app).toMatch(/servers: Servers = \{\s+(?:\/\/.*\s+)*ExportFile\.erase\(\)/)
  expect(offline).toMatch(/static func erase\(_ id: UUID\) \{[^}]*ExportFile\.erase\(\)/)
})

describe.each([
  ['iPhone', 'ios/Tucano/AgentTransfer.swift', 'ios/Core/Sources/TucanoCore/AgentTransfer.swift', /\b(?:print|debugPrint|dump|NSLog|os_log|Logger)\s*\(/],
  ['Android', 'android/src/screens/AgentTransfer.tsx', 'android/src/core/AgentTransfer.ts', /\bconsole\s*\./],
] as const)('agents in a file, in the %s app', (app, screen, core, log) => {
  const [drawn, ruled] = [screen, core].map((path) => readFileSync(join(mobile, path), 'utf8'))

  it('asks about each method it leads to', () => {
    expect(FILING.filter((name) => !apps[app].gates.has(name))).toEqual([])
  })

  it('writes to no log', () => {
    expect([log.test(drawn), log.test(ruled)]).toEqual([false, false])
  })

  it('does what the core decides', () => {
    expect(Object.keys(FILED[app]).filter((what) => !FILED[app][what].test(drawn))).toEqual([])
  })
})

it('no app asks for what only a program on the server could give', () => {
  const gone = ['exportTeam', 'harnessMcps', 'importAgents', 'importHarnessMcp', 'importTeam', 'localPath']
  for (const { called, gates } of Object.values(apps)) expect(gone.filter((name) => called.has(name) || gates.has(name))).toEqual([])
})

it('the iPhone hears that the invites or the people changed', () => {
  const store = readFileSync(join(mobile, 'ios/Tucano/Store.swift'), 'utf8')
  expect(store).toMatch(/case \.invites: invitesRevision \+= 1/)
  expect(store).toMatch(/case \.people\(let list, let gone\):\s+people = list\s+peopleRevision \+= 1/)
})
