import { describe, expect, it } from 'vitest'
import { Markdown } from '../Markdown'
import { TextLink } from '../TextLink'

const to = (url: string) => TextLink.decide(url, 'https://ana.example.com')

describe('a link written in a text', () => {
  it('goes to the browser or mail', () => {
    for (const url of ['https://example.com/x', 'HTTP://example.com', 'mailto:a@example.com']) expect(to(url)).toEqual({ kind: 'outside' })
  })

  it('opens a page of this server here', () => {
    expect(to('https://ana.example.com/file')).toEqual({ kind: 'server' })
    expect(to('https://ANA.example.com')).toEqual({ kind: 'server' })
    expect(to('https://ana.example.com.evil.com/')).toEqual({ kind: 'outside' })
    expect(to('https://ana.example.com@evil.com/')).toEqual({ kind: 'outside' })
  })

  it('opens a place of the app', () => {
    const wiki = /\((.+)\)/.exec(Markdown.wikiLinks('[[Preços 100%]]'))![1]
    expect(to(wiki)).toEqual({ kind: 'wiki', title: 'Preços 100%' })
    expect(to('#/wiki/page/Pre%C3%A7os')).toEqual({ kind: 'wiki', title: 'Preços' })
    expect(to('#/wiki/page/a/b')).toEqual({ kind: 'wiki', title: 'a/b' })
    expect(to('#/c/geral')).toEqual({ kind: 'chat', id: 'geral' })
    expect(to('#/agent/vera')).toEqual({ kind: 'agent', id: 'vera' })
  })

  it.each([
    'tel:123', 'sms:123', 'intent://x#Intent;end', 'tucano://connect?x', 'tucano://ana.example.com/x', 'file:///etc/hosts', 'javascript:alert(1)',
    'content://x', 'whatsapp://send', 'https:', 'example.com', '/x', '', '#', '#x', '#/', '#/c/', '#/wiki', '#/agent/a/study', 'tucano-wiki:', 'tucano-wiki:%', '#/c/%E0',
  ])('goes nowhere with %s', (url) => {
    expect(to(url)).toEqual({ kind: 'refuse' })
  })
})
