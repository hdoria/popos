import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { zipFromBuffer, zipFromFile } from '../src/core/zip'
import { ZipWriter } from '../src/core/zip-write'

const dirs: string[] = []
const tmp = (): string => {
  const d = mkdtempSync(join(tmpdir(), 'tucano-zip-'))
  dirs.push(d)
  return d
}
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

it('writes a .zip that the reader takes back, stored and deflated, with UTF-8 names', () => {
  const d = tmp()
  const file = join(d, 'a.zip')
  const z = new ZipWriter(file)
  const text = Buffer.from('olá, tucano '.repeat(500))
  const noise = Buffer.from(Array.from({ length: 2000 }, (_, i) => (i * 7919) % 251))
  z.add('páginas/Decisões.md', text)
  z.add('bin', noise)
  z.add('vazio', Buffer.alloc(0))
  z.close()
  const zip = zipFromFile(file)
  expect([...zip.entries.keys()]).toEqual(['páginas/Decisões.md', 'bin', 'vazio'])
  expect(zip.entries.get('páginas/Decisões.md')!.method).toBe(8)
  expect(zip.read('páginas/Decisões.md', 1e6)!.equals(text)).toBe(true)
  expect(zip.read('bin', 1e6)!.equals(noise)).toBe(true)
  expect(zip.read('vazio', 1e6)!.length).toBe(0)
  zip.close()
})

it('does not report success for a stored entry whose declared length differs from the actual bytes', () => {
  const file = join(tmp(), 'wrong-length.zip')
  const z = new ZipWriter(file)
  z.add('a', Buffer.from('abc'), false)
  z.close()
  const bytes = readFileSync(file)
  const offset = bytes.indexOf(Buffer.from([0x50, 0x4b, 1, 2]))
  bytes.writeUInt32LE(2, offset + 24)
  expect(() => zipFromBuffer(bytes).read('a', 10)).toThrow()
})
