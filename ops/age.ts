// Encryption for the backups: age (https://age-encryption.org), so its own tool opens a copy without this code. The
// official build is downloaded once and checked against a digest fixed here. A key goes in by standard input only,
// so no command line and no file of ours ever has it.
import { spawn, type ChildProcessByStdio } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { createReadStream, createWriteStream, existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { Readable, Writable } from 'node:stream'
import { pipeline } from 'node:stream/promises'

const VERSION = '1.4.0'
// From the release's own list at https://github.com/FiloSottile/age/releases/tag/v1.4.0
const BUILDS: Record<string, string> = {
  'linux-amd64': '63d2f666efd5456eff86c956449ecb322f2b6eb6c5a5af4714ebb318650867cd',
  'linux-arm64': '2d6f8a8c3eb30f365103993601a71fce71e57eeccf6a4c43c42192f899eab436',
  'darwin-amd64': '1e85787809b37cd1917f67029f47f47ee9c9940545beb1f60e08ee5feac3fade',
  'darwin-arm64': '4df1e454ac5385da12332df159e74c1c834cd59aac80dc084d0dcac3a9ce4876'
}

export interface Sum {
  bytes: number
  sha256: string
}

export type Running = ChildProcessByStdio<Writable, Readable, Readable> & { done: Promise<void> }

// A program with its three streams. `done` rejects with the end of what it said when it fails.
export function start(command: string, args: string[], signal: AbortSignal, env: NodeJS.ProcessEnv = process.env): Running {
  const child = spawn(command, args, { env, signal, stdio: ['pipe', 'pipe', 'pipe'] }) as unknown as Running
  let said = ''
  child.stderr.on('data', (d: Buffer) => (said = (said + d.toString()).slice(-4_000)))
  child.stdin.on('error', () => undefined)
  child.done = new Promise((resolve, reject) => {
    child.once('error', (error) => reject(signal.aborted ? new Error('Interrupted') : new Error(`Cannot run ${command}: ${error.message}`)))
    child.once('close', (code) => (code === 0 ? resolve() : code === null ? reject(new Error('Interrupted')) : reject(new Error(`${[command.split('/').at(-1), args.find((a) => /^(?:exec|run|pg_\w+)$/.test(a))].filter(Boolean).join(' ')} failed: ${said.trim() || `exit code ${code}`}`))))
  })
  child.done.catch(() => undefined)
  return child
}

// Runs steps that depend on each other. When one fails the others are stopped and waited for, and the first
// failure is the one told.
export async function together<T>(signal: AbortSignal, fn: (signal: AbortSignal) => Promise<T>[]): Promise<T[]> {
  const stop = new AbortController()
  const steps = fn(AbortSignal.any([signal, stop.signal]))
  try {
    return await Promise.all(steps)
  } catch (error) {
    stop.abort()
    await Promise.allSettled(steps)
    signal.throwIfAborted()
    throw error
  }
}

export async function output(child: Running, input?: string | Buffer): Promise<Buffer> {
  child.stdin.end(input)
  const chunks: Buffer[] = []
  child.stdout.on('data', (d: Buffer) => chunks.push(d))
  await child.done
  return Buffer.concat(chunks)
}

// Passes a stream on as it is, adding up its size and digest, and to `also` one chunk at a time.
export function counted(also: Writable[] = []): { through: (source: AsyncIterable<Buffer>) => AsyncGenerator<Buffer>; sum: () => Sum } {
  const hash = createHash('sha256')
  let bytes = 0
  return {
    through: async function* (source) {
      for await (const chunk of source) {
        hash.update(chunk)
        bytes += chunk.length
        // A reader that has seen enough closes its end, which is not a failure here: its exit code tells.
        for (const to of also) if (to.writable) await new Promise<void>((done) => to.write(chunk, () => done()))
        yield chunk
      }
      for (const to of also) to.end()
    },
    sum: () => ({ bytes, sha256: hash.digest('hex') })
  }
}

export async function sumOf(path: string): Promise<Sum> {
  const count = counted()
  for await (const _ of count.through(createReadStream(path)));
  return count.sum()
}

export class Age {
  private constructor(private readonly dir: string) {}

  static async ready(cache = join(homedir(), '.cache', 'popos')): Promise<Age> {
    const build = `${process.platform}-${process.arch === 'x64' ? 'amd64' : process.arch}`
    const digest = BUILDS[build]
    if (!digest) throw new Error(`There is no age build for ${build} here. Use Linux or macOS on x64 or ARM64`)
    const dir = join(cache, `age-${VERSION}-${build}`)
    if (existsSync(join(dir, 'age'))) return new Age(dir)
    const url = `https://github.com/FiloSottile/age/releases/download/v${VERSION}/age-v${VERSION}-${build}.tar.gz`
    mkdirSync(cache, { recursive: true, mode: 0o700 })
    const temp = join(cache, `.age-${randomBytes(6).toString('hex')}`)
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(120_000) }).catch((error: Error) => { throw new Error(`Cannot download age from ${url}: ${error.message}. On a host without internet, put its age and age-keygen in ${dir}`, { cause: error }) })
      if (!response.ok) throw new Error(`Cannot download age from ${url}: it answered ${response.status}`)
      const file = Buffer.from(await response.arrayBuffer())
      if (createHash('sha256').update(file).digest('hex') !== digest) throw new Error(`What ${url} gave is not age ${VERSION}: its digest differs. Nothing was installed`)
      mkdirSync(temp, { mode: 0o700 })
      writeFileSync(join(temp, 'age.tar.gz'), file)
      await output(start('tar', ['-xzf', join(temp, 'age.tar.gz'), '-C', temp], AbortSignal.timeout(60_000)))
      try {
        renameSync(join(temp, 'age'), dir)
      } catch (error) {
        // Another run put it there first.
        if (!existsSync(join(dir, 'age'))) throw error
      }
    } finally {
      rmSync(temp, { recursive: true, force: true })
    }
    return new Age(dir)
  }

  // Makes a private key in a new file only its owner reads, and gives its public half.
  async keygen(file: string): Promise<string> {
    const child = start(join(this.dir, 'age-keygen'), ['-o', file], AbortSignal.timeout(30_000))
    await output(child)
    return (await output(start(join(this.dir, 'age-keygen'), ['-y', file], AbortSignal.timeout(30_000)))).toString().trim()
  }

  // `source` encrypted to `file`, a new one. Nothing is written in the clear. Gives the sums of what went in and
  // of what was written.
  async encrypt(source: AsyncIterable<Buffer>, file: string, recipients: string[], signal: AbortSignal, also: Writable[] = []): Promise<{ plain: Sum; cipher: Sum }> {
    const [plain, cipher] = [counted(also), counted()]
    await together(signal, (s) => {
      const age = start(join(this.dir, 'age'), ['--encrypt', ...recipients.flatMap((r) => ['--recipient', r])], s)
      const out = createWriteStream(file, { flags: 'wx', mode: 0o600, flush: true })
      return [age.done, pipeline(source, plain.through, age.stdin, { signal: s }), pipeline(age.stdout, cipher.through, out, { signal: s })]
    })
    return { plain: plain.sum(), cipher: cipher.sum() }
  }

  // The running tool. Read its output and wait for `done`: a wrong key, a cut and a change all fail there, and
  // only there, so what came out before is worth nothing until then.
  decrypt(file: string, key: string, signal: AbortSignal): Running {
    const child = start(join(this.dir, 'age'), ['--decrypt', '--identity', '-', file], signal)
    child.stdin.end(key)
    return child
  }

  async read(file: string, key: string, signal: AbortSignal): Promise<Buffer> {
    const child = this.decrypt(file, key, signal)
    const chunks: Buffer[] = []
    child.stdout.on('data', (d: Buffer) => chunks.push(d))
    await child.done.catch((error: Error) => { throw new Error(opening(file, error), { cause: error }) })
    return Buffer.concat(chunks)
  }
}

export const opening = (file: string, error: Error): string =>
  /no identity matched/i.test(error.message) ? `The key given does not open ${file}: it was encrypted to another key` : `${file} cannot be opened: it was cut or changed (${error.message})`

// A private key as age-keygen writes it, checked without repeating any of it.
export function checkKey(text: string): string {
  if (/BEGIN AGE ENCRYPTED FILE/.test(text)) throw new Error('This key file is locked with a passphrase. Open it with age -d and give the result on standard input (--key -)')
  if (!/^AGE-SECRET-KEY-[A-Z0-9-]+\s*$/m.test(text)) throw new Error('This is not an age private key, as npm run backup -- key makes one')
  return text
}

export async function readAll(stream: Readable): Promise<string> {
  let text = ''
  stream.on('data', (d: Buffer) => (text += d.toString()))
  if (!stream.readableEnded) await once(stream, 'end')
  return text
}
