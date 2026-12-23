// One-time pairing codes and links. Device keys and sign-in are covered in postgres-devices.test.ts.
import { mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { askedMinutes, browserName, CODE_MINUTES, codeMinutes, deviceLabel, MAX_CODE_MINUTES, PairCodes } from '../src/server/pair-codes'
import { TUCANO_SCHEME } from '../src/shared/identity'
import { pairingLink, parsePairing } from '../src/shared/servers'

const file = (): string => join(mkdtempSync(join(tmpdir(), 'tucano-pair-')), 'pair-codes.json')

describe('one-time pairing codes', () => {
  it('are good once, for whom they were made, and the file keeps only their hash', () => {
    const f = file()
    const codes = new PairCodes(f)
    const { code, expiresAt } = codes.make('bia')
    expect(code).toMatch(/^[A-Za-z0-9_-]{24}$/)
    expect(expiresAt - Date.now()).toBeGreaterThan((CODE_MINUTES - 1) * 60_000)
    if (process.platform !== 'win32') expect(statSync(f).mode & 0o777).toBe(0o600) // Windows has no Unix modes
    expect(readFileSync(f, 'utf8')).not.toContain(code)
    expect(codes.spend(code)).toEqual({ person: 'bia', madeAt: expect.any(Number) })
    expect(codes.spend(code)).toBeUndefined()
  })

  it("are the owner's when made with no one (the server's `pair`)", () => {
    const codes = new PairCodes(file())
    expect(codes.spend(codes.make(null).code)).toMatchObject({ person: null })
  })

  it('are spent even when late, and a wrong or odd one opens nothing', () => {
    let now = 1_000_000
    const codes = new PairCodes(file(), () => now)
    const { code } = codes.make(null, 1)
    now += 61_000
    expect(codes.spend(code)).toBeUndefined()
    now -= 61_000
    expect(codes.spend(code)).toBeUndefined() // gone, not just late
    for (const x of ['', 'short', 'x'.repeat(65), 'a b c d e f g h i j k', 42, null]) expect(codes.spend(x)).toBeUndefined()
  })

  it('made by another process (`server.js pair`) are seen by the running server', () => {
    const f = file()
    const server = new PairCodes(f)
    expect(server.spend('A'.repeat(24))).toBeUndefined() // read once, empty
    const { code } = new PairCodes(f).make(null)
    expect(server.spend(code)).toMatchObject({ person: null })
  })

  it('made by an older version say nothing of when, so an account reactivated since refuses them', () => {
    const f = file()
    const { code } = new PairCodes(f).make('bia')
    writeFileSync(f, readFileSync(f, 'utf8').replace(/,"madeAt":\d+/, ''))
    expect(new PairCodes(f).spend(code)).toEqual({ person: 'bia' })
  })

  it('last whole minutes, one to a week', () => {
    expect([undefined, '30', '10080', 'abc', '0', '-5', '1e3', '10081'].map(askedMinutes)).toEqual([CODE_MINUTES, 30, 10_080, undefined, undefined, undefined, undefined, undefined])
    expect(codeMinutes(undefined)).toBe(CODE_MINUTES)
    expect(codeMinutes('abc')).toBe(CODE_MINUTES)
    expect(codeMinutes('0')).toBe(CODE_MINUTES)
    expect(codeMinutes('-5')).toBe(1)
    expect(codeMinutes('30')).toBe(30)
    expect(codeMinutes(String(10 * MAX_CODE_MINUTES))).toBe(MAX_CODE_MINUTES)
  })

  it('name the device from what it says, never trusting it', () => {
    expect(deviceLabel('iPhone de Ana', 'iOS')).toBe('iPhone de Ana · ios')
    expect(deviceLabel('a\u0000b‮c', undefined)).toBe('a b c')
    expect(deviceLabel(undefined, undefined)).toBe('Aparelho')
    expect(deviceLabel('x'.repeat(500), 'p'.repeat(50)).length).toBeLessThanOrEqual(80 + 3 + 20)
    expect(browserName('Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Version/18.0 Mobile/15E148 Safari/604.1')).toBe('Safari · iPhone')
  })
})

describe('the link a code makes', () => {
  it('carries the code, not a token, and the token link still reads', () => {
    expect(pairingLink({ origin: 'https://ana.example.com', code: 'abcDEF123_-abcDEF123_-ab' })).toBe('popos://connect?url=https%3A%2F%2Fana.example.com&code=abcDEF123_-abcDEF123_-ab')
    // The phone apps out there read only this scheme (mobile/).
    expect(pairingLink({ origin: 'https://ana.example.com', code: 'abcDEF123_-abcDEF123_-ab' }, TUCANO_SCHEME)).toBe('tucano://connect?url=https%3A%2F%2Fana.example.com&code=abcDEF123_-abcDEF123_-ab')
    const p = { origin: 'https://ana.example.com', token: 'abcdefghijklmnopqrstuvwxyz' }
    expect(parsePairing(pairingLink(p))).toEqual(p)
  })
})
