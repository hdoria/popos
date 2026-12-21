// Even a developer who built the SQLite-backed WhatsApp helper locally must ship a clean client.
import { readFileSync, statSync } from 'node:fs'
import { join, sep } from 'node:path'
import { getFileMatchers } from 'app-builder-lib/out/fileMatcher.js'
import { getConfig } from 'app-builder-lib/out/util/config/config.js'
import { expect, it } from 'vitest'

const root = join(import.meta.dirname, '..')
const targets = [['mac', 'arm64'], ['mac', 'x64'], ['linux', 'arm64'], ['linux', 'x64'], ['win', 'x64']] as const

it.each(targets)('excludes the local WhatsApp helper from %s-%s', async (os, arch) => {
  const config = await getConfig(root, null, null)
  const options = {
    defaultSrc: root,
    globalOutDir: join(root, 'dist'),
    customBuildOptions: config[os] ?? {},
    macroExpander: (value: string) => value.replaceAll('${os}', os).replaceAll('${arch}', arch)
  }
  const groups = ['files', 'extraFiles', 'extraResources'] as const
  const matchers = groups.flatMap((group) => getFileMatchers(config, group, options.globalOutDir, options) ?? [])
  // Check hypothetical regular files without building a binary for any platform.
  const stat = statSync(import.meta.filename)
  const ships = (path: string): boolean => matchers.some((matcher) => {
    const file = join(root, path)
    if (file !== matcher.from && !file.startsWith(matcher.from + sep)) return false
    return matcher.isEmpty() || matcher.createFilter()(file, stat)
  })
  expect(ships('out/main/index.js')).toBe(true)
  expect(ships('build/sounds/tucano-pronto.wav')).toBe(true)
  expect(ships(`build/whatsapp/${os}-${arch}/tucano-whatsapp${os === 'win' ? '.exe' : ''}`)).toBe(false)
  expect(ships('native/whatsapp/main.go')).toBe(false)
})

it.each(['scripts/dist.sh', 'scripts/release.sh', '.github/workflows/linux.yml', '.github/workflows/windows.yml'])('%s skips the local connector', (file) => {
  expect(readFileSync(join(root, file), 'utf8')).not.toMatch(/whatsapp-link\.mjs|native\/whatsapp|tucano-whatsapp/)
})
