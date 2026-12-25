import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

// What the phone apps call against what the server answers. The server has one list: the root's
// test/fixtures/tucano-rpc.json, which test/postgres-web-chat.test.ts holds to the running server.

/**
 * What the apps still call and the server doesn't answer, by the issue that will replace it. Their
 * entries are hidden (`serves`). A new absent method fails here, and so does one that no longer
 * belongs: each issue takes its own out.
 */
const EXCEPTIONS: Record<string, string[]> = {
  '#485 stop, retry and continue a reply': ['confirmQuestion', 'continueRun', 'retryRun', 'stopRun'],
  '#486 invites': ['createInvite'],
  '#487 agents': ['createFromDraft', 'engineModels', 'ensureTuca', 'saveAgent', 'setDelegation', 'settleDraft'],
  '#488 memories': ['decideMemory'],
  '#489 skills': ['decideSkill', 'linkSkill', 'localSkills'],
  '#490 connectors': [
    'addCatalogConnector', 'addConnector', 'authorizeConnector', 'connectorCatalog', 'finishConnectorAuth', 'ownApp',
    'ownAppGuide', 'reconnectConnector', 'removeConnector', 'setConnectorToken', 'setOwnApp', 'updateTool',
  ],
  '#491 settings': ['updateSettings'],
  '#492 AI accounts': [
    'addAccount', 'installEngine', 'loginAccount', 'loginEngine', 'loginInput', 'loginScreen', 'refreshEngines',
    'removeAccount', 'stopLogin', 'testEngine',
  ],
  '#493 computers and browsers': ['browserAction', 'browserInput', 'computerAction', 'stopService'],
  '#494 import and export': ['exportTeam', 'harnessMcps', 'importAgents', 'importHarnessMcp', 'importTeam', 'localPath'],
  '#495 integrations': ['checkTrigger', 'setGithubToken', 'setJevKey', 'setTelegramToken', 'unpairTelegram'],
  '#150 push notifications': ['setPush'],
}

type Inventory = { sameName: string[]; forkOnly: string[]; areas: Record<string, string[]> }

const mobile = join(__dirname, '../../../..')
const inventory: Inventory = JSON.parse(readFileSync(join(mobile, '../test/fixtures/tucano-rpc.json'), 'utf8'))
const answered = new Set([...inventory.sameName, ...inventory.forkOnly])
const inherited = new Set(Object.values(inventory.areas).flat().filter((name) => !answered.has(name)))

function sources(folder: string, extension: RegExp): string[] {
  return readdirSync(folder, { recursive: true, encoding: 'utf8' })
    .filter((path) => extension.test(path) && !/__tests__|__preview__|generated/.test(path))
    .map((path) => join(folder, path))
}

const GATE = /\bserves\(([^()]*)\)/g
const LITERAL = /(["'])([A-Za-z]+)\1/g
const CALL = /\b(?:request|call|perform)(?:<[^()]*?>)?\(\s*(["'])([A-Za-z]+)\1/g
const ACT = /\bact\(\s*(["'])([A-Za-z]+)\1/g

const names = (code: string, pattern: RegExp): string[] => [...code.matchAll(pattern)].map((found) => found[2])

function read(files: string[]) {
  const called = new Set<string>()
  const gated = new Set<string>()
  for (const file of files) {
    const text = readFileSync(file, 'utf8')
    for (const gate of text.matchAll(GATE)) for (const name of names(gate[1], LITERAL)) gated.add(name)
    // A gate names a method without calling it.
    const code = text.replace(GATE, '')
    for (const name of names(code, CALL)) called.add(name)
    // `act` is the Store's own; a screen has another, for its browser.
    if (/[/\\]Store\.\w+$/.test(file)) for (const name of names(code, ACT)) called.add(name)
    // The name may reach the call through a variable (`method = … ? "loginEngine" : "loginAccount"`).
    for (const name of names(code, LITERAL)) if (inherited.has(name)) called.add(name)
  }
  return { called, gated }
}

const apps = {
  iPhone: read([...sources(join(mobile, 'ios/Tucano'), /\.swift$/), ...sources(join(mobile, 'ios/Core/Sources'), /\.swift$/)]),
  Android: read(sources(join(mobile, 'android/src'), /\.tsx?$/)),
}

describe.each(Object.entries(apps))('the methods the %s app calls', (_, { called, gated }) => {
  it('are found in its source', () => {
    expect(called.size).toBeGreaterThan(60)
    expect(called).toContain('snapshot')
  })

  it('are answered by the server, but for the exceptions', () => {
    const absent = [...called].filter((name) => !answered.has(name)).sort()
    expect(absent).toEqual(Object.values(EXCEPTIONS).flat().sort())
  })

  it('are the ones its screens ask about', () => {
    expect(gated.size).toBeGreaterThan(0)
    expect([...gated].filter((name) => !called.has(name))).toEqual([])
  })
})
