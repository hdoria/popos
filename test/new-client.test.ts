// ops/new-client.ts without Docker: what it accepts, what a dry run leaves behind, when it refuses, and that a run
// cut short anywhere is finished by the next one with the same secrets. A made-up Docker stands in and remembers
// its volumes. The real thing is test/new-client-docker.test.ts.
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { beforeEach, describe, expect, it } from 'vitest'
import { checkDomain, checkRoot, checkSlug, layoutOf, parseEnv, parsePort, readIdentity, setEnv, siteText, takeTurn } from '../ops/installation'
import { type Docker, dockerEnv, newClient, parseOptions, UsageError } from '../ops/new-client'
import { POSTGRES_IMAGE } from './helpers/postgres-proof'

const REPO = join(import.meta.dirname, '..')

describe('what new-client accepts', () => {
  it('takes a slug that can name a Compose project, a volume and a folder', () => {
    for (const slug of ['acme', 'a1', 'acme-labs-2']) expect(checkSlug(slug)).toBe(slug)
    for (const slug of ['', 'Acme', '1acme', 'acme_labs', 'acme--labs', '-acme', 'acme-', '../acme', 'a b', 'a'.repeat(33)]) expect(() => checkSlug(slug), slug).toThrow(/slug/)
  })

  it('takes a plain host name and nothing that could write into the proxy configuration', () => {
    expect(checkDomain('Chat.Acme.com')).toBe('chat.acme.com')
    expect(checkDomain('chat.xn--p1ai')).toBe('chat.xn--p1ai')
    for (const domain of ['', 'acme', 'https://acme.com', 'acme.com:443', 'acme.com/chat', '*.acme.com', '10.0.0.1', '-a.acme.com', 'a..com', 'ação.com', 'a.com {', 'a.com\nb.com', `${'a'.repeat(64)}.com`]) {
      expect(() => checkDomain(domain), domain).toThrow(/domain/)
    }
  })

  it('reads the command line, and says how to use it when it is wrong', () => {
    expect(parseOptions(['acme', '--domain', 'chat.acme.com', '--brand', '/b', '--dry-run'])).toMatchObject({ slug: 'acme', domain: 'chat.acme.com', brand: '/b', dryRun: true, build: false })
    for (const argv of [[], ['a', 'b'], ['acme', '--force'], ['acme', '--tls', 'off'], ['acme', '--image', 'x', '--build'], ['acme', '--image', '--privileged'], ['acme', '--owner', ' ']]) expect(() => parseOptions(argv), argv.join(' ')).toThrow(UsageError)
  })

  it('takes a port, or one on an address', () => {
    expect(parsePort('443', 'P')).toEqual({ host: '127.0.0.1', port: 443 })
    expect(parsePort('10.0.0.5:8443', 'P')).toEqual({ host: '10.0.0.5', port: 8443 })
    for (const port of ['', '0', '70000', 'https', '443:443:443']) expect(() => parsePort(port, 'P'), port).toThrow(/P must be a port/)
  })

  it("keeps the shell's own settings out of Compose", () => {
    expect(dockerEnv({ PATH: '/bin', DOCKER_HOST: 'unix:///d', POPOS_IMAGE: 'x', TUCANO_URL: 'x', COMPOSE_FILE: 'x' })).toEqual({ PATH: '/bin', DOCKER_HOST: 'unix:///d' })
  })
})

it("keeps the operator's lines in a settings file", () => {
  const text = setEnv("# mine\nPOPOS_SERVER_MEMORY='2g'\nPOPOS_DOMAIN='a.com'\n", { POPOS_DOMAIN: 'b.com', POPOS_IMAGE: 'x' })
  expect(text).toBe("# mine\nPOPOS_SERVER_MEMORY='2g'\nPOPOS_DOMAIN='b.com'\nPOPOS_IMAGE='x'\n")
  expect(parseEnv(text)).toEqual({ POPOS_SERVER_MEMORY: '2g', POPOS_DOMAIN: 'b.com', POPOS_IMAGE: 'x' })
})

// Compose obeys `export NAME=…` and `NAME: …`, so passing over a line it reads would run what nobody checked.
it('refuses a settings file with a line that Compose would read and this would not, without repeating it', () => {
  const lines = ['export POPOS_BRAND_DIR=/', 'POPOS_BRAND_DIR: /', 'POPOS_BRAND_DIR =/', ' POPOS_BRAND_DIR=/', 'POPOS_BRAND_DIR', "A='x' # note", 'A=x # note', 'A=$HOME', 'A="${HOME}"', "A='one", "A=it's", 'A=a b', 'a=1', 'POPOS_DOMAIN=twice', '\ufeffA=1', 'A=1\u2028export B=2']
  for (const line of lines) {
    const text = `POPOS_DOMAIN='a.com'\n${line}\n`
    for (const read of [() => parseEnv(text, 'settings.env'), () => setEnv(text, { POPOS_IMAGE: 'x' })]) {
      const error = (() => { try { read(); return '' } catch (e) { return (e as Error).message } })()
      expect(error, line).toContain('line 2')
      expect(error, line).not.toContain(line)
    }
  }
  for (const value of ["x'\nexport A='1", 'a\nb', 'a\\']) expect(() => setEnv('', { A: value })).toThrow(/A cannot have/)
  expect(parseEnv('# note\r\n\nA=\nB="two words"\r\nC=/a/b:1,2@x=y  \n')).toEqual({ A: '', B: 'two words', C: '/a/b:1,2@x=y' })
})

it('asks for its own certificate only when told to, and never serves the health check', () => {
  expect(siteText('acme', 'chat.acme.com', 'public')).not.toContain('tls')
  expect(siteText('acme', 'chat.acme.com', 'internal')).toContain('tls internal')
  expect(siteText('acme', 'chat.acme.com', 'public')).toContain('respond /readyz 404')
})

it('runs the PostgreSQL the proof ran', () => {
  expect(readFileSync(join(REPO, 'deploy', 'compose.yaml'), 'utf8')).toContain(`image: ${POSTGRES_IMAGE}`)
})

// The command is for Linux and macOS.
describe.skipIf(process.platform === 'win32')('new-client on a Docker host', () => {
  let base = ''
  let root = ''
  let brand = ''
  let said: string[] = []
  let calls: { args: string[]; input: string }[] = []
  let volumes: Map<string, string>
  let people = 0
  let owners = 0
  let keyLeft = false
  // The call that fails, as if the run had been stopped there.
  let stopAt = Infinity

  const docker: Docker = async (args, { input = '' } = {}) => {
    calls.push({ args, input })
    if (calls.length > stopAt) throw new Error('stopped')
    const line = args.join(' ')
    if (args[0] === 'version') return '29.5.2'
    if (line.startsWith('compose version')) return '5.8.1'
    if (line.startsWith('volume ls')) return [...volumes].map(([name, id]) => `${name}\t${id}`).join('\n')
    if (line.startsWith('volume create')) volumes.set(args.at(-1)!, args[3]!.split('=')[1]!)
    if (line.includes(' owner ')) {
      if (keyLeft) throw new Error('owner.key already exists')
      people = owners = 1
    }
    if (line.includes('mv /state/owner.key') && keyLeft) {
      keyLeft = false
      return 'moved'
    }
    if (line.includes('SELECT count(*)')) return `${people}|${owners}`
    return ''
  }
  const run = (...argv: string[]): Promise<boolean> => newClient(parseOptions([...argv, '--root', root]), { docker, say: (l) => said.push(l), httpsWaitMs: 0 })
  const install = (...more: string[]): Promise<boolean> => run('acme', '--domain', 'chat.acme.com', '--brand', brand, ...more)
  const tree = (): string[] => readdirSync(root, { recursive: true, encoding: 'utf8' }).sort()
  const secrets = (): string => readFileSync(layoutOf(checkRoot(root), 'acme').identity, 'utf8') + readFileSync(layoutOf(checkRoot(root), 'acme').password, 'utf8')
  const changes = (): string[] => calls.map((c) => c.args.join(' ')).filter((l) => / (?:up|exec|create|build)\b|^build/.test(` ${l}`))

  beforeEach(() => {
    base = mkdtempSync(join(tmpdir(), 'new-client-'))
    root = join(base, 'installations')
    brand = join(base, 'brand')
    mkdirSync(brand)
    writeFileSync(join(brand, 'brand.json'), JSON.stringify({ name: 'Acme Works' }))
    chmodSync(brand, 0o755)
    chmodSync(join(brand, 'brand.json'), 0o644)
    said = []
    calls = []
    volumes = new Map()
    people = owners = 0
    keyLeft = false
    stopAt = Infinity
    // Nothing listens on port 1, so HTTPS is never there and no other server of this machine is asked.
    mkdirSync(join(root, '_proxy'), { recursive: true })
    writeFileSync(join(root, '_proxy', 'settings.env'), 'POPOS_HTTPS_PORT=127.0.0.1:1\n')
  })

  it('writes and starts nothing on a dry run', async () => {
    const before = tree()
    expect(await install('--dry-run')).toBe(true)
    expect(tree()).toEqual(before)
    expect(changes()).toEqual([])
    expect(said.join('\n')).toContain('Acme Works')
  })

  it('refuses a bad brand, a brand the server could not read, and a folder inside Git, before writing', async () => {
    const before = tree()
    chmodSync(join(brand, 'brand.json'), 0o600)
    await expect(install()).rejects.toThrow(/cannot read .*brand\.json/)
    chmodSync(join(brand, 'brand.json'), 0o644)
    writeFileSync(join(brand, 'brand.json'), JSON.stringify({ name: 'Acme', color: 'red' }))
    await expect(install()).rejects.toThrow(/brand in BRAND_DIR was refused/)
    expect(() => checkRoot(join(REPO, 'installations'))).toThrow(/inside the Git checkout/)
    symlinkSync(REPO, join(base, 'link'))
    expect(() => checkRoot(join(base, 'link', 'installations'))).toThrow(/inside the Git checkout/)
    expect(tree()).toEqual(before)
    expect(changes()).toEqual([])
  })

  it('refuses an engine that is too old', async () => {
    const old: Docker = async (args, o) => (args[0] === 'version' ? '27.5.1' : docker(args, o))
    await expect(newClient(parseOptions(['acme', '--domain', 'a.com', '--brand', brand, '--root', root]), { docker: old, say: () => undefined })).rejects.toThrow(/Engine 28/)
  })

  it('keeps its files to the operator, and its secrets out of what it says and of every command line', async () => {
    // Up, but HTTPS does not answer in this test.
    expect(await install('--owner', 'Ana Ficticia')).toBe(false)
    const layout = layoutOf(checkRoot(root), 'acme')
    expect(statSync(layout.dir).mode & 0o777).toBe(0o700)
    for (const file of readdirSync(layout.dir)) expect(statSync(join(layout.dir, file)).mode & 0o777, file).toBe(0o600)
    const identity = readIdentity(layout.identity)
    const password = readFileSync(layout.password, 'utf8')
    expect(new Set([identity.appPassword, identity.migrationPassword, password]).size).toBe(3)
    const visible = [...said, ...calls.flatMap((c) => c.args), readFileSync(layout.settings, 'utf8')].join('\n')
    for (const secret of [identity.appPassword, identity.migrationPassword, password]) expect(visible.includes(secret)).toBe(false)
    // The roles get theirs through standard input.
    expect(calls.filter((c) => c.input.includes(identity.appPassword))).toHaveLength(1)
  })

  it('finishes a run cut short at any step, with the same secrets and volumes', async () => {
    await install('--owner', 'Ana Ficticia')
    const steps = calls.length
    expect(steps).toBeGreaterThan(12)
    for (let step = 0; step < steps; step++) {
      rmSync(join(root, 'acme'), { recursive: true, force: true })
      volumes = new Map()
      people = owners = 0
      calls = []
      stopAt = step
      await install('--owner', 'Ana Ficticia').catch(() => undefined)
      const kept = existsSync(join(root, 'acme')) ? secrets() : undefined
      const made = new Map(volumes)
      calls = []
      stopAt = Infinity
      await install('--owner', 'Ana Ficticia')
      if (kept) expect(secrets(), `stopped at ${step}`).toBe(kept)
      for (const [name, id] of made) expect(volumes.get(name)).toBe(id)
      expect([volumes.size, people]).toEqual([3, 1])
    }
  }, 60_000)

  it('keeps everything on a second run, and takes no second owner', async () => {
    await install('--owner', 'Ana Ficticia')
    const [before, settings] = [secrets(), readFileSync(join(root, 'acme', 'settings.env'), 'utf8')]
    calls = []
    said = []
    await run('acme', '--owner', 'Someone Else')
    expect(secrets()).toBe(before)
    expect(readFileSync(join(root, 'acme', 'settings.env'), 'utf8')).toBe(settings)
    expect(calls.some((c) => c.args.includes('owner') || c.args[1] === 'create')).toBe(false)
    expect(said).toContain('Owner already active')
  })

  it('shows what a restore took away again, on every run until the operator deletes it', async () => {
    await install()
    const { report } = layoutOf(checkRoot(root), 'acme')
    writeFileSync(report, 'Taken away again:\n  removed: Ana Ficticia\n')
    said = []
    calls = []
    stopAt = 9
    await expect(run('acme')).rejects.toThrow('stopped')
    expect(said.join('\n')).toContain('removed: Ana Ficticia')
    stopAt = Infinity
    said = []
    await run('acme')
    expect(said.join('\n')).toMatch(/removed: Ana Ficticia\n.*restore-report\.txt\. Delete it/)
    rmSync(report)
    said = []
    await run('acme')
    expect(said.join('\n')).not.toContain('removed: Ana Ficticia')
  })

  it('refuses a settings file it cannot read whole, and starts nothing', async () => {
    await install()
    const file = join(root, 'acme', 'settings.env')
    writeFileSync(file, `${readFileSync(file, 'utf8')}export POPOS_BRAND_DIR=/\n`)
    calls = []
    await expect(run('acme')).rejects.toThrow(/settings\.env: line \d+/)
    expect(changes()).toEqual([])
  })

  it('changes the brand, the domain and the image without changing who the installation is', async () => {
    await install()
    const before = secrets()
    writeFileSync(join(brand, 'brand.json'), JSON.stringify({ name: 'Acme Renamed' }))
    await run('acme', '--domain', 'novo.acme.com', '--image', 'registry.example/popos:2')
    expect(secrets()).toBe(before)
    const settings = parseEnv(readFileSync(join(root, 'acme', 'settings.env'), 'utf8'))
    expect(settings).toMatchObject({ POPOS_DOMAIN: 'novo.acme.com', POPOS_IMAGE: 'registry.example/popos:2' })
    // Later runs stay on that image, whatever this checkout is at.
    await run('acme')
    expect(parseEnv(readFileSync(join(root, 'acme', 'settings.env'), 'utf8'))['POPOS_IMAGE']).toBe('registry.example/popos:2')
  })

  it.each(['installation.env', 'postgres-password'])('refuses to make another %s over existing data', async (file) => {
    await install()
    rmSync(join(root, 'acme', file))
    calls = []
    await expect(install()).rejects.toThrow(new RegExp(`already has data.*${file} is missing`))
    expect(existsSync(join(root, 'acme', file))).toBe(false)
    expect(changes()).toEqual([])
  })

  it('refuses the volumes of an installation made with another root, one of another, and one that is gone', async () => {
    await install()
    const mine = root
    root = join(base, 'elsewhere')
    await expect(install()).rejects.toThrow(/already has data/)
    expect(existsSync(join(root, 'acme'))).toBe(false)
    root = mine
    const id = volumes.get('popos-acme-state')!
    volumes.set('popos-acme-state', 'other-1')
    await expect(install()).rejects.toThrow(/popos-acme-state was not made for/)
    volumes.set('popos-acme-state', id)
    volumes.delete('popos-acme-database')
    await expect(install()).rejects.toThrow(/popos-acme-database is missing/)
    expect(volumes.has('popos-acme-database')).toBe(false)
  })

  it('refuses a damaged identity without saying what is in it', async () => {
    await install()
    const file = join(root, 'acme', 'installation.env')
    writeFileSync(file, readFileSync(file, 'utf8').replace('@database:', '@elsewhere:'))
    const error = await install().then(() => '', (e: Error) => e.message)
    expect(error).toContain('damaged')
    expect(error).not.toContain('postgres://')
  })

  it("refuses another installation's domain", async () => {
    await install()
    await expect(run('globex', '--domain', 'chat.acme.com', '--brand', brand)).rejects.toThrow(/already belongs to installation acme/)
    expect(existsSync(join(root, 'globex'))).toBe(false)
  })

  it('keeps a domain the proxy still serves after a change of domain was cut short', async () => {
    await install()
    const { site } = layoutOf(checkRoot(root), 'acme')
    calls = []
    stopAt = 9
    await expect(run('acme', '--domain', 'novo.acme.com')).rejects.toThrow('stopped')
    stopAt = Infinity
    expect(parseEnv(readFileSync(join(root, 'acme', 'settings.env'), 'utf8'))['POPOS_DOMAIN']).toBe('novo.acme.com')
    expect(readFileSync(site, 'utf8')).toContain('chat.acme.com {')
    for (const domain of ['chat.acme.com', 'novo.acme.com']) await expect(run('globex', '--domain', domain, '--brand', brand), domain).rejects.toThrow(/already belongs to installation acme/)
    // Finishing the change frees the old one.
    await run('acme')
    await run('globex', '--domain', 'chat.acme.com', '--brand', brand)
    expect(readFileSync(layoutOf(checkRoot(root), 'globex').site, 'utf8')).toContain('chat.acme.com {')
  })

  it('runs one at a time on a root, and is not held by a run that was killed', async () => {
    const both = await Promise.allSettled([install(), run('globex', '--domain', 'chat.acme.com', '--brand', brand)])
    expect(both.filter((r) => r.status === 'rejected').map((r) => String(r.reason))).toEqual([expect.stringMatching(/Another command is working on/)])
    const gone = spawnSync(process.execPath, ['-e', '']).pid
    writeFileSync(join(root, `.running-${gone}-aa`), '')
    // From before this machine started, with a process id that something else has now.
    const old = join(root, `.running-${process.pid}-bb`)
    writeFileSync(old, '')
    await expect(install()).rejects.toThrow(/Another command is working on/)
    utimesSync(old, 1, 1)
    await install()
    expect(readdirSync(root).filter((name) => name.startsWith('.running-'))).toEqual([])
    const done = takeTurn(checkRoot(root))
    expect(await install('--dry-run')).toBe(true)
    done()
  })

  it('activates the owner after an activation cut short left its key', async () => {
    await install()
    keyLeft = true
    await run('acme', '--owner', 'Ana Ficticia')
    expect(said.join('\n')).toMatch(/cut short before.*owner\.key\.unused-\d+[^]*Owner activated: Ana Ficticia/)
  })

  it('does not call an owner active when the installation has people and none', async () => {
    await install()
    people = 2
    said = []
    calls = []
    await run('acme', '--owner', 'Ana Ficticia')
    expect(said.join('\n')).toContain('no active owner')
    expect(said.join('\n')).not.toMatch(/already active|activated|one-time link/)
    expect(calls.some((c) => c.args.includes('owner'))).toBe(false)
  })

  it('refuses the proxy of another root', async () => {
    const other: Docker = async (args, o) => (args[0] === 'ps' ? '/srv/other/_proxy/conf' : docker(args, o))
    await expect(newClient(parseOptions(['acme', '--domain', 'a.com', '--brand', brand, '--root', root]), { docker: other, say: () => undefined })).rejects.toThrow(/serves the installations of \/srv\/other/)
    expect(changes()).toEqual([])
  })
})
