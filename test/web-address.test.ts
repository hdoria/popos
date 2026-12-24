import { describe, expect, it } from 'vitest'
import { hashToThread, hashToView, viewToHash } from '../src/renderer/src/address'
import type { View } from '../src/renderer/src/store'

describe('the screen in a browser page address', () => {
  const back: View[] = [
    { kind: 'conversation', id: 'c-1' },
    { kind: 'app', id: 'ap 1' },
    { kind: 'apps' },
    { kind: 'agent', id: 'ag 2/x' },
    { kind: 'new-agent' },
    { kind: 'settings' },
    { kind: 'approvals' },
    { kind: 'board' },
    { kind: 'missions' },
    { kind: 'wiki' },
    { kind: 'wiki', tab: 'sources' },
    { kind: 'wiki', title: 'Plano de ação/2026' },
    { kind: 'wiki', source: 'fontes/relatório.pdf' }
  ]
  it.each(back)('comes back from a reload: %o', (view) => {
    expect(hashToView(viewToHash(view)!)).toEqual(view)
  })

  it('keeps out what only this page holds', () => {
    expect(viewToHash({ kind: 'tuca' })).toBeUndefined()
    expect(viewToHash({ kind: 'conversation', id: 'c', message: 'm' })).toBe('#/c/c')
    expect(hashToView(viewToHash({ kind: 'new-agent', fromMessage: 'm' })!)).toEqual({ kind: 'new-agent' })
  })

  it('ignores hashes that are not a screen', () => {
    for (const h of ['', '#', '#wiki/Page', '#abrir/conectores', '#/nope', '#/c', '#/settings/x', '#/c/%E0%A4%A']) expect(hashToView(h)).toBeUndefined()
    expect(hashToView('#/wiki/tab/bogus')).toEqual({ kind: 'wiki' })
  })

  it('opens the thread a notice was about, beside its conversation', () => {
    expect(hashToView('#/c/c%201/t/m%2F1')).toStrictEqual({ kind: 'conversation', id: 'c 1' })
    expect(hashToThread('#/c/c%201/t/m%2F1')).toBe('m/1')
    for (const h of ['', '#/c/c-1', '#/c/c-1/t/', '#/c/c-1/x/m', '#/agent/a/t/m', '#/c/c-1/t/%E0%A4%A']) {
      expect(hashToThread(h)).toBeUndefined()
    }
  })
})
