import { parseURI } from './URI'

/**
 * Where a link written in a text (a message, a skill, a wiki page) may take the app, by the web
 * page's rule (src/shared/links.ts): the web, mail and the app's own places. Anything else goes
 * nowhere, as anyone who writes a text here could name another app or a file of the phone.
 */
export type TextLink =
  | { readonly kind: 'wiki'; readonly title: string }
  | { readonly kind: 'chat'; readonly id: string }
  | { readonly kind: 'agent'; readonly id: string }
  /** a page of this server, signed in */
  | { readonly kind: 'server' }
  /** the browser or mail */
  | { readonly kind: 'outside' }
  | { readonly kind: 'refuse' }

const WIKI = 'tucano-wiki:' // Markdown.wikiLinks writes it

export const TextLink = {
  decide(url: string, server: string): TextLink {
    if (url.startsWith(WIKI)) return place('wiki', url.slice(WIKI.length))
    if (url.startsWith('#/')) {
      const [kind, ...rest] = url.slice(2).split('/')
      if (kind === 'wiki' && rest[0] === 'page') return place('wiki', rest.slice(1).join('/'))
      if (kind === 'c' && rest.length === 1) return place('chat', rest[0])
      if (kind === 'agent' && rest.length === 1) return place('agent', rest[0])
      return { kind: 'refuse' }
    }
    if (/^mailto:/i.test(url)) return { kind: 'outside' }
    if (!/^https?:\/\//i.test(url)) return { kind: 'refuse' }
    const host = parseURI(url)?.host?.toLowerCase()
    return { kind: host !== undefined && host === parseURI(server)?.host?.toLowerCase() ? 'server' : 'outside' }
  },
}

function place(kind: 'wiki' | 'chat' | 'agent', written: string): TextLink {
  let name = ''
  try {
    name = decodeURIComponent(written)
  } catch {
    /* Not an address. */
  }
  if (name.length === 0) return { kind: 'refuse' }
  return kind === 'wiki' ? { kind, title: name } : { kind, id: name }
}
