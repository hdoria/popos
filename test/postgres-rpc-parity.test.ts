import { readFileSync } from 'node:fs'
import { expect, it } from 'vitest'
import { SHAPES } from '../src/shared/rpc-shapes'
import inventory from './fixtures/tucano-rpc.json'

// The HTTP test checks the other side of this inventory against the running server.
// Having a handler with the same name does not prove that every use of it works.
it('accounts for each Tucano RPC exactly once and separates fork additions', () => {
  const inherited = Object.values(inventory.areas).flat()
  expect(inherited).toHaveLength(329)
  expect(new Set(inherited).size).toBe(inherited.length)
  // Retired SQLite operations remain in the upstream inventory.
  const absent = ['revealArtifact', 'saveArtifact', ...inventory.areas.recovery]
  expect(inherited.filter(name => !Object.hasOwn(SHAPES, name)).sort()).toEqual(absent.sort())
  const local = inherited.filter(name => !absent.includes(name))
  const forkOptional = Object.values(inventory.forkOptional).flat()
  expect([...local, ...inventory.forkOnly, ...forkOptional].sort()).toEqual(Object.keys(SHAPES).sort())

  const mapped = [...inventory.sameName, ...Object.values(inventory.optional).flat(), ...Object.keys(inventory.alternative)]
  expect(new Set(mapped).size).toBe(mapped.length)
  for (const name of mapped) expect(inherited).toContain(name)
  for (const methods of Object.values(inventory.alternative)) {
    expect(methods.length).toBeGreaterThan(0)
    for (const name of methods) expect(inventory.forkOnly).toContain(name)
  }
  // Only on a server set up for them, so never among the default ones.
  for (const name of forkOptional) {
    expect([...mapped, ...inventory.forkOnly]).not.toContain(name)
  }
})

it('keeps WhatsApp out of the default methods and Cloud API out of the optional ones', () => {
  const defaults = [...inventory.sameName, ...inventory.forkOnly]
  expect(defaults.filter((name) => name.startsWith('whatsapp'))).toEqual([])
  const cloud = ['whatsappTemplates', 'whatsappSubscribe', 'whatsappReplaceKeys']
  const linkedDevice = inventory.areas.messengers.filter((name) => name.startsWith('whatsapp') && !cloud.includes(name))
  expect([...inventory.optional.whatsapp].sort()).toEqual(linkedDevice.sort())
})

it('keeps the published counts in sync with the RPC inventory', () => {
  const guide = readFileSync(new URL('../docs/plans/tucano-parity.md', import.meta.url), 'utf8')
  const counts = [...guide.matchAll(/^\| [^|]+ \| (\d+) \|/gm)].map((match) => Number(match[1]))
  const same = inventory.sameName.length
  const optional = Object.values(inventory.optional).flat().length
  const alternatives = Object.keys(inventory.alternative).length
  const inherited = Object.values(inventory.areas).flat().length
  expect(guide).toContain(`/blob/${inventory.upstream}/src/shared/rpc.ts`)
  expect(guide).toContain(`${inherited} métodos`)
  expect(counts).toEqual([same, optional, alternatives, inherited - same - optional - alternatives, inventory.forkOnly.length, Object.values(inventory.forkOptional).flat().length])
})
