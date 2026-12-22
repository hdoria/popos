// The server image's tag is given once (.github/scripts/publish-image.sh). The registry here is a file that a fake
// `docker` reads and writes, with the words the real buildx says.
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { beforeEach, describe, expect, it } from 'vitest'

const SCRIPT = join(import.meta.dirname, '..', '.github', 'scripts', 'publish-image.sh')
const REF = 'ghcr.io/example/popos-server:1.0.0-abc'
const [AMD, ARM, OTHER, INDEX] = ['a', 'b', 'c', 'd'].map((c) => `sha256:${c.repeat(64)}`) as [string, string, string, string]
let dir = ''

const command = (name: string, body: string): void => {
  writeFileSync(join(dir, name), `#!/usr/bin/env bash\n${body}\n`)
  chmodSync(join(dir, name), 0o755)
}
// `down`: what the registry says instead of answering.
const registry = (down = ''): void =>
  command('docker', `
tag=${dir}/tag
if [ "$3" = create ]; then
  shift 5; echo "$@" > ${dir}/created
  printf '{"digest":"${INDEX}","manifests":[%s]}' "$(for a in "$@"; do printf '{"digest":"%s"},' "\${a#*@}"; done | sed 's/,$//')" > $tag
  exit
fi
if [ -n "${down}" ]; then echo "${down}" >&2; exit 1; fi
if [ -f $tag ]; then cat $tag; else echo "ERROR: ${REF}: not found" >&2; exit 1; fi`)
const run = (...args: string[]) => {
  const { status, stdout, stderr } = spawnSync('bash', [SCRIPT, ...args], { env: { PATH: `${dir}:${process.env['PATH']}` }, encoding: 'utf8' })
  return { ok: status === 0, out: stdout.trim(), said: stderr }
}

describe.skipIf(process.platform === 'win32')('publishing the server image', () => {
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'publish-image-'))
    registry()
    command('gh', `echo 'gh: Bad gateway (HTTP 502)' >&2; exit 1`)
  })

  it('gives a free tag to both builds and says its digest', () => {
    expect(run('check', REF).ok).toBe(true)
    expect(run('publish', REF, AMD, ARM)).toMatchObject({ ok: true, out: `${REF}@${INDEX}` })
    expect(readFileSync(join(dir, 'created'), 'utf8').trim()).toBe(`ghcr.io/example/popos-server@${AMD} ghcr.io/example/popos-server@${ARM}`)
  })

  it('never moves a published tag: the same builds only hear its digest again, others are refused', () => {
    run('publish', REF, AMD, ARM)
    writeFileSync(join(dir, 'created'), '')
    expect(run('check', REF).ok).toBe(false)
    expect(run('publish', REF, ARM, AMD)).toMatchObject({ ok: true, out: `${REF}@${INDEX}` })
    expect(run('publish', REF, OTHER, ARM).ok).toBe(false)
    expect(readFileSync(join(dir, 'created'), 'utf8')).toBe('')
  })

  it('publishes nothing without the digest of every build', () => {
    for (const builds of [[], [AMD, ''], ['latest', ARM]]) expect(run('publish', REF, ...builds).ok).toBe(false)
    expect(existsSync(join(dir, 'created'))).toBe(false)
  })

  it.each(['ERROR: failed to do request: dial tcp: lookup ghcr.io: no such host', 'ERROR: unexpected status from HEAD request: 503 Service Unavailable', 'ERROR: failed to authorize: 403 Forbidden'])(
    'stops when nobody can tell whether it is published: %s', (down) => {
      registry(down)
      expect(run('check', REF)).toMatchObject({ ok: false, said: expect.stringContaining(down) as string })
      expect(run('publish', REF, AMD, ARM).ok).toBe(false)
      expect(existsSync(join(dir, 'created'))).toBe(false)
    })

  it('takes a refusal for a free tag only before the builds, and only when GitHub has no such package', () => {
    const missing = `[ "$2" = users/example/packages/container/popos-server ] && echo 'gh: Package not found. (HTTP 404)' >&2; exit 1`
    command('gh', missing)
    registry('ERROR: failed to do request: dial tcp: i/o timeout')
    expect(run('check', REF).ok).toBe(false)
    expect(run('publish', REF, AMD, ARM).ok).toBe(false)
    registry('ERROR: unexpected status from HEAD request: 403 Forbidden')
    expect(run('check', REF).ok).toBe(true)
    expect(run('publish', REF, AMD, ARM).ok).toBe(false)
    expect(existsSync(join(dir, 'created'))).toBe(false)
    command('gh', `echo '{"name":"popos-server"}'`)
    expect(run('check', REF).ok).toBe(false)
  })
})
