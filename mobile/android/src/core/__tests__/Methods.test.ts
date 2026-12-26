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
  '#495 integrations': ['checkTrigger', 'setGithubToken', 'setJevKey', 'setTelegramToken', 'unpairTelegram'],
  '#150 push notifications': ['setPush'],
}

/** The exceptions that no `serves` names, by why. Any other has to be asked about in both apps. */
const UNGATED: Record<string, string[]> = {}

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
 * The calls whose method isn't written there: the wrappers of the Store and the Link. A new one
 * hides its names from this test: write the name in the call, or add the place here once you know
 * what goes through it.
 */
const PASSED_ON: Record<string, string[]> = {
  iPhone: [
    'Link.swift: call(method)', 'ServerCall.swift: call(c.method)', 'ServerCall.swift: call(c.method)', 'Store.swift: act(call.method)',
    'Store.swift: act(method)', 'Store.swift: call(message)', 'Store.swift: call(method)', 'Store.swift: call(method)',
    'Store.swift: request(call.method)', 'Store.swift: request(call.method)', 'Store.swift: request(method)', 'Store.swift: request(method)',
    'Store.swift: request(method)', 'WikiDesk.swift: request(call)',
  ],
  Android: [
    'Store.ts: act(method)', 'Store.ts: call(method)', 'Store.ts: call(method)', 'Store.ts: request(method)', 'Store.ts: request(method)',
  ],
}

/** Only a server on PostgreSQL answers these, and no `serves` names them: why a Tucano without a list is never asked. */
const REACHED: Record<string, string[]> = {
  'in the AI accounts, which open with aiSettings, or with myAiAccounts to who once connected one': [
    'aiAccountSignIn', 'cancelAiAccount', 'checkAiProvider', 'connectAiAccount', 'connectAiProvider', 'finishAiAccount', 'removeAiAccount',
    'removeAiProvider', 'renameAiAccount', 'setAiAccountAudience', 'setAiDefault', 'signInAiAccount',
  ],
  'in the memories of an agent, which open with agentMemories': ['editAgentMemory', 'removeAgentMemory'],
  'in the first setup and the arrival, which the server itself opens': ['endArrival', 'putOffFirstSetup'],
  'read with no button, and nothing is said when it is refused': ['listSkills', 'myAccess'],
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
const CALL = /\b(request|call|perform|act|ServerCall)(?:<[^()]*?>)?\(/g
/** The first argument, when it is the whole name. */
const WRITTEN = /^\s*(["'`])([A-Za-z][A-Za-z0-9]*)\1\s*[,)]/
/** `func call(`, and in TypeScript `call(method: string` or `request(req) {`. */
const DEFINED = { before: /\bfunc $/, after: /^(?:\w+\??:|\w+\) \{)/ }
/**
 * Same words, not the server's methods: others' functions, and calls with nothing to name one. One that starts with a
 * dot (`request(.leave)`) is one of the iPhone's ServerCall, which names it where it is written.
 */
const ELSEWHERE = { before: /\b(?:hasOwnProperty|http|Http\.default)\.$/, after: /^\s*(?:\)|\.\w)/ }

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
    // The name may reach the call through a variable (`method = … ? "one" : "another"`).
    for (const name of names(code)) if (inherited.has(name)) called.add(name)
  }
  return { called, gates, passedOn: passedOn.sort() }
}

/** What each app says only a server on PostgreSQL answers. */
const LISTED_ONLY = Object.entries({ iPhone: 'ios/Core/Sources/TucanoCore/Served.swift', Android: 'android/src/core/Served.ts' }).map(([app, path]) => {
  const list = /\b(?:listedOnly|LISTED_ONLY)\b[^=\n]*= (?:new Set\()?\[([^\]]*)\]/.exec(readFileSync(join(mobile, path), 'utf8'))
  return [app, names(list?.[1] ?? '')] as const
})
const onlyPostgres = new Set([...inventory.forkOnly, ...Object.values(inventory.forkOptional).flat()])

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

  it('are asked about when only a server on PostgreSQL has them', () => {
    expect([...called].filter((name) => onlyPostgres.has(name) && !gates.has(name)).sort()).toEqual(Object.values(REACHED).flat().sort())
  })

  it('are the ones its screens ask about', () => {
    expect([...gates.keys()].filter((name) => !called.has(name))).toEqual(Object.keys(SIGNS))
    expect(Object.keys(SIGNS).filter((name) => !answered.has(name))).toEqual([])
  })
})

// Not the other way round: a new method of the server, which no app calls yet, doesn't have to touch the apps.
describe.each(LISTED_ONLY)('what the %s app keeps from a Tucano without a list', (app, kept) => {
  it('is what the inventory gives to PostgreSQL alone', () => {
    expect(kept.length).toBeGreaterThan(60)
    expect(kept.filter((name) => !onlyPostgres.has(name))).toEqual([])
  })

  it('has every such method the app calls or asks about', () => {
    const { called, gates } = apps[app as keyof typeof apps]
    expect([...called, ...gates.keys()].filter((name) => onlyPostgres.has(name) && !kept.includes(name))).toEqual([])
  })
})

const INVITING = ['invitePerson', 'myEmail', 'openInvites', 'renewInvite', 'revokeInvite', 'teams']

/** Rights the server never said, written by a screen: its own, or a form opened on the role alone. */
const GUESSED = /\bInviteRights\((?!\))|setOpened\((?!form\))|opened = (?!(?:rights|opened)\b)\S/

/** What the iPhone's screens ask of the core, which has the tests: that they ask, and not that they draw it well. Android's are run (Invites.test.ts). */
const WIRED: Record<string, RegExp> = {
  'cancelling takes the invite back': /role: \.destructive\) \{ cancel\(i\) \}[\s\S]*func cancel\([^{]*\{\s+Task \{\s+do \{\s+switch try await desk\.revoke\(i\) \{\s+case \.gone: store\.problem = [^\n]*Nada foi cancelado[^\n]*\s+case \.closed: store\.problem = /,
  'what the person sees is asked': /let scoped = draft\.asksAccess\(opened\)[\s\S]*if scoped \{ access\(/,
  'the form waits for the live snapshot and the rights': /access\.form\(store\.me, loaded: store\.loaded\)[\s\S]*onChange\(of: form, initial: true\) \{ if opened == nil, case \.open\(let rights\) = form/,
  'the rights are read again at the news': /\.task\(id: Moment\(people: store\.peopleRevision, invites: store\.invitesRevision\)\) \{ await access\.read\(store\) \}/,
  'signed out, the rights go': /\.closedOut\(store\) \{ access\.close\(\) \}/,
  'signed out, the form and its link go': /\.closedOut\(store\) \{ dismiss\(\) \}[\s\S]*\.closedOut\(store\) \{ desk\.close\(\) \}/,
  'signed out, the list and its links go': /\.closedOut\(store\) \{ desk\.close\(\); canceling = nil \}/,
  'a link closed brings the next': /onDismiss: \{ if let shown \{ desk\.sent\(shown\) \}; show\(desk\.sheet\(showing: nil\)\) \}/,
  'a link gone closes its sheet': /onChange\(of: desk\.link\?\.id\) \{ show\(desk\.sheet\(showing: ready\)\) \}/,
  'out of the right to make it, a link goes': /switch desk\.face \{\s+case \.form: form\s+case \.link\(let made\): InviteReady\(ready: made\)[\s\S]*onChange\(of: now, initial: true\) \{ _, rights in desk\.follow\(rights\) \}[\s\S]*onChange\(of: rights, initial: true\) \{ _, now in desk\.follow\(now\) \}/,
  'a link copied leaves the clipboard on its own': /setItems\([^\n]*ready\.link[^\n]*\s+options: \[\.expirationDate: Date\(timeIntervalSinceNow: InviteLimits\.copied\)\]\)/,
  'and the sheet says for how long, until it closes': /\{ expires = true \}\s+AccessibilityNotification\.Announcement\(lasts\)\.post\(\)[\s\S]*if expires \{\s+Text\(lasting\)[\s\S]*var lasting: String \{ String\(localized: "O link copiado fica \\\(InviteLimits\.copiedMinutes\) minutos na área de transferência\."\) \}/,
  'a screen reader hears whose invite it is': /spoken\(String\(localized: "Gerar outro link"\), i\)[\s\S]*spoken\(String\(localized: "Cancelar convite"\), i\)/,
  'the link says what it gives': /said\(ready\.summary\)/,
}

// The iPhone's screens and its Store have no tests: what they must not lose, by their source.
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

  it('guesses no rights', () => {
    expect(GUESSED.exec(files[0])?.[0]).toBeUndefined()
  })
})

it("inviting, the iPhone's screens do what the core decides", () => {
  const screen = readFileSync(join(mobile, 'ios/Tucano/Invites.swift'), 'utf8')
  expect(Object.keys(WIRED).filter((what) => !WIRED[what]!.test(screen))).toEqual([])
  expect(screen).not.toMatch(/UIPasteboard\.general\.(?:url|string) = /)
})

// What a person types there gives access to their account at the provider.
it.each([
  ['iPhone', ['ios/Tucano/AiAccountScreens.swift', 'ios/Core/Sources/TucanoCore/AiAccounts.swift', 'ios/Core/Sources/TucanoCore/SignInDesk.swift'], /\b(?:print|debugPrint|dump|NSLog|os_log|Logger)\s*\(|UserDefaults|AppStorage|SceneStorage/],
  ['Android', ['android/src/screens/AiAccounts.tsx', 'android/src/core/AiAccounts.ts', 'android/src/core/SignInDesk.ts'], /\bconsole\s*\.|AsyncStorage|SecureStore/],
] as const)('the AI accounts, in the %s app, write to no log and keep nothing on the phone', (_, paths, kept) => {
  expect(paths.filter((path) => kept.test(readFileSync(join(mobile, path), 'utf8')))).toEqual([])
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
    'the file shared is taken out when that ends': /onDismiss: \{ if let out \{ Task \{ await ExportFile\.erase\(out, after: ExportFile\.grace\) \} \} \}\) \{ ShareSheet/,
    'nothing is saved but by a button, and in doubt only where asking again is safe': /^(?:(?!desk\.confirm\(\))[\s\S])*if desk\.repeats \{\s+Button\("Tentar de novo"\) \{ run \{ try await desk\.confirm\(\) \} \}(?:(?!desk\.confirm\(\))[\s\S])*Button \{ run \{ try await desk\.confirm\(\) \} \}(?:(?!desk\.confirm\(\))[\s\S])*$/,
    'a screen reader says the file ready, the limit, the doubt and every error':
      /^(?![\s\S]*error = words\()[\s\S]*if let file = desk\.file \{ announce\(brings\(file\)\)[\s\S]*== \.many \{ announce\(tooMany\)[\s\S]*error = why\s+announce\(why, failed: true\)[\s\S]*onChange\(of: desk\.unsure && !desk\.sending\) \{ if \$1 \{ announce\(\[inDoubt[\s\S]*error = why\s+announce\(why, failed: true\)/,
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
    'nothing is saved but by a button, and in doubt only where asking again is safe': /^(?:(?!desk\.confirm\(\))[\s\S])*\{repeats \? \(\s+<SoftButton title=\{t\('Tentar de novo'\)\} enabled=\{!reading\} onClick=\{\(\) => run\(desk\.confirm\(\)\)\}(?:(?!desk\.confirm\(\))[\s\S])*onClick=\{\(\) => run\(desk\.confirm\(\)\)\}(?:(?!desk\.confirm\(\))[\s\S])*$/,
    'a screen reader says the file ready, the limit, the doubt and every error':
      /accessibilityLiveRegion="assertive"><FormError text=\{text\}(?![\s\S]*<FormError)[\s\S]*<Wrong[\s\S]*footerSpoken>[\s\S]*<Text accessibilityLiveRegion="polite"[^>]*>\{t\('O arquivo tem[\s\S]*<Wrong[\s\S]*\{unsure && !sending \? \(\s+<View[^>]*>\s+<View accessibilityLiveRegion="polite"/,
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

it('the iPhone takes out a file of agents when the app opens, when it closes and when a server is forgotten', () => {
  const [app, offline, push] = ['TucanoApp.swift', 'Offline.swift', 'Push.swift'].map((name) => readFileSync(join(mobile, 'ios/Tucano', name), 'utf8'))
  expect(app).toMatch(/servers: Servers = \{\s+(?:\/\/.*\s+)*ExportFile\.erase\(\)/)
  expect(offline).toMatch(/static func erase\(_ id: UUID\) \{[^}]*ExportFile\.erase\(\)/)
  expect(push).toMatch(/func applicationWillTerminate\(_ application: UIApplication\) \{ ExportFile\.erase\(\) \}/)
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
  expect(store).toMatch(/case \.invites\(let floor\):(?:(?!\n\s+case )[^])*invitesRevision \+= 1/)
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
  // The Android's is drawn in Paused.test.ts.
  expect(iphone('Paused.swift')).toMatch(/if store\.isAdmin, store\.serves\("pauseAgents"\) \{\s+Button \{ Task \{ await store\.setPaused\(false\)/)
  expect(iphone('Onboarding.swift')).toMatch(/store\.leftStep\(step, later: later\)/)
})

// The same: Store.test.ts and Nav.test.ts say when each area is there, and here is that every way in asks.
it('the ways into the wiki, the memory, the skills and the routines go with them', () => {
  const [more, team, root, screens] = ['android/src/screens/More.tsx', 'android/src/screens/Team.tsx', 'ios/Tucano/Root.swift', 'ios/Tucano/Screens.swift']
    .map((path) => readFileSync(join(mobile, path), 'utf8'))
  for (const [area, route] of [['routines', 'Routines'], ['memory', 'Memory'], ['skills', 'Skills'], ['wiki', 'WikiChanges']]) {
    expect(more).toMatch(new RegExp(`\\{store\\.has\\('${area}'\\) \\? \\(\\s+<Link(?:(?! : null)[\\s\\S])*nav\\.open\\(Route\\.${route}\\)`))
    expect(root).toMatch(new RegExp(`if store\\.has\\(\\.${area}\\) \\{ link\\(\\.${route[0].toLowerCase()}${route.slice(1)},`))
  }
  expect(team).toMatch(/\.\.\.\(store\.has\('wiki'\) \? \[t\('Wiki'\)\] : \[\]\)/)
  expect(screens).toMatch(/\(store\.has\(\.wiki\) \? \[String\(localized: "Wiki"\)\] : \[\]\)/)
  expect(readFileSync(join(mobile, 'android/src/app/Root.tsx'), 'utf8')).toMatch(/if \(area !== null && !store\.has\(area\)\) return <NotServed /)
  expect(root).toMatch(/if let area = route\.area, !store\.has\(area\) \{ NotServed\(\) \}/)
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
  'a step left of the opening is told as a change that may be lost': [
    ['Store.swift', /func putOffFirstSetup\(\) async \{ await tell\(\.putOffFirstSetup\)/],
    ['Store.swift', /func endArrival\(\) async \{ await tell\(\.endArrival\)/],
    ['Store.swift', /await change\(write, has: \{ told\.kept\(setup: self\.firstSetup, arrival: self\.arrival\) \}\)/],
    ['Store.swift', /case \.saved, \.left: return\s+case \.refused\(let why\): problem = "[^\n]*\\\(why\)"\s+case \.unsure: problem = unsureOfSetting\n/],
    ['Store.swift', /var unsureOfSetting: String \{ String\(localized: "A resposta do servidor não chegou, e não deu para saber se a configuração foi salva\./],
  ],
  'a state asked for again waits for the one on its way': [
    ['Store.swift', /func reload\(\) async -> Bool \{\s+await reread\(\)\s+return await catchUp\(\)\s+\}/],
    ['Store.swift', /func reread\(\) async \{ _ = await reloading\?\.value \}/],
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
  'an agent made with the Tuca stays on screen as it was sent': [
    ['FirstAgent.swift', /card\.disabled\(busy\)/],
    ['FirstAgent.swift', /TestFirst\([^\n]*set: \{ if !busy \{ testing = \$0 \} \}\)\)\.disabled\(busy\)/],
    ['FirstAgent.swift', /set: \{ if !busy \{ plan\.name = /],
    ['FirstAgent.swift', /guard !busy else \{ return \}\s+UISelectionFeedbackGenerator\(\)\.selectionChanged\(\)\s+withAnimation\([^\n]*plan\.color = /],
    ['FirstAgent.swift', /Button\("Escolher outro"\) \{ if !busy \{ back\(\) \} \}[^\n]*\.disabled\(busy\)/],
    // The sheet it is in doesn't close under a finger: the last thing said of the whole screen.
    ['FirstAgent.swift', /\n {8}\.interactiveDismissDisabled\(busy\)\n {4}\}\n\n {4}private var card: /],
  ],
  'an agent made with the Tuca is sent once, and one refused lets everything move again': [
    ['FirstAgent.swift', /guard !busy else \{ return \}\s+busy = true\s+defer \{ busy = false \}\s+do \{\s+_ = try await store\.createAgent\(/],
  ],
  'the pause is said over the routines, and by VoiceOver as it begins': [
    ['Store.swift', /var saysPaused: Bool \{ agentAccess\.saysPaused\(paused\) \}/],
    ['Screens.swift', /struct RoutinesScreen: View \{(?:(?!\n\}\n)[\s\S])*\n {8}List \{\n\s+if store\.saysPaused \{ PausedNow\(\)/],
    ['Screens.swift', /struct RoutinesScreen: View \{(?:(?!\n\}\n)[\s\S])*\n {8}\.announces\(store\.saysPaused \? PausedNow\.words : nil\)/],
    ['Paused.swift', /static var words: String \{ String\(localized: "Os agentes estão pausados agora\."\) \}/],
    ['Paused.swift', /\.onChange\(of: words\) \{ if shown, let words \{ UIAccessibility\.post\(notification: \.announcement, argument: words\) \} \}/],
  ],
  'the arrival follows the pause': [
    ['Onboarding.swift', /switch Arrival\.Team\(agents: team\.count, paused: store\.saysPaused\) \{/],
    ['Onboarding.swift', /case \.paused: said\.append\(PausedNow\.words\)\n/],
    ['Onboarding.swift', /struct TeamStep: View \{(?:(?!\n\}\n)[\s\S])*\n\s+Text\(words\)\n(?:(?!\n\}\n)[\s\S])*\n {8}\.announces\(words\)/],
  ],
  'what to ask an agent first waits for the pause to end, and the notice over the field is said': [
    ['Chat.swift', /struct Hello: View \{(?:(?!\n\}\n)[\s\S])*let examples = [^\n]*\|\| store\.pausedOver\(conversationId, thread: nil\) \? \[\] : /],
    ['Paused.swift', /struct PausedOver: View \{(?:(?!\n\}\n)[\s\S])*\n {8}\.announces\(paused \? words : nil\)/],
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
