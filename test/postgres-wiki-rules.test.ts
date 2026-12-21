// The team wiki's rules on PostgreSQL with no database (src/core/postgres/wiki-rules.ts) and its methods at the door
// (src/server/postgres-wiki.ts), against a pool no call reaches: titles and keys as the SQLite wiki tells pages
// apart, links outside code, a pasted frontmatter block, searches folded for accents and taken literally, snippets
// with their marks, the hash a save is checked against, and refusals before anything is read. Every page is made up.
import { describe, expect, it } from 'vitest'
import { Refusal } from '../src/core/postgres/refusal'
import { cleanBody, cleanTitle, fold, foldedOf, hashOf, kindOf, likeAnywhere, linksIn, metaOf, ownFront, pageKey, searchWords, snippetOf, summaryOf, titleOf, WIKI_LIMITS } from '../src/core/postgres/wiki-rules'
import type { PostgresMethod } from '../src/server/postgres-chat'
import { serveWiki, WIKI_METHODS } from '../src/server/postgres-wiki'
import { setLang } from '../src/shared/lang'
import type { Method } from '../src/shared/rpc'

setLang('en')
const refusal = (f: () => unknown): string => {
  try {
    f()
  } catch (e) {
    return e instanceof Refusal ? e.message : `not a refusal: ${(e as Error).message}`
  }
  return 'ok'
}

describe('titles and keys', () => {
  it('keeps a title as the SQLite wiki does: NFC, nothing invisible, single spaces', () => {
    expect(cleanTitle('  Marcos\u200b  Lima\n')).toBe('Marcos Lima')
    expect(cleanTitle('Cafe\u0301')).toBe('Café')
    expect(titleOf(' Reforma ')).toBe('Reforma')
    expect(refusal(() => titleOf(' \u200b\n'))).toBe('The page needs a title.')
    expect(refusal(() => titleOf('x'.repeat(121)))).toBe('Title too long: use up to 120 characters.')
    expect(refusal(() => titleOf('é'.repeat(101)))).toBe('Title too long: use up to 120 characters.') // 202 bytes
    expect(titleOf('x'.repeat(120))).toHaveLength(120)
  })

  it('tells one page from another by a key every spelling of its title shares', () => {
    expect(fold(cleanBody('Orc\u0327amento'))).toBe('orcamento\n')
    expect([...pageKey('İ'.repeat(61))].length).toBeLessThanOrEqual(120)
    expect(pageKey('Marcos Lima')).toBe('marcos lima')
    expect(pageKey(' marcos  LIMA ')).toBe('marcos lima')
    expect(pageKey('A/b')).toBe(pageKey('A-b'))
    expect(pageKey('Cafe\u0301')).toBe(pageKey('Café'))
    expect(pageKey('..Oculta')).toBe('oculta')
    expect(pageKey('Ma\u200bria')).toBe('maria')
    expect(pageKey('Maria')).not.toBe(pageKey('Mária'))
  })

  it('takes a kind cut to its limit, or none', () => {
    expect(kindOf(' Pessoa ')).toBe('Pessoa')
    expect(kindOf('  ')).toBeUndefined()
    expect(kindOf(undefined)).toBeUndefined()
    expect([...kindOf('k'.repeat(200))!].length).toBe(WIKI_LIMITS.kind)
  })
})

describe('what a body holds', () => {
  it('links to pages outside code, once each, and never to an attachment or a source', () => {
    const body = 'De [[Marcos Lima]], com a [[Construtora Alpha|Alpha]] e [[marcos lima#Contato]]. `[[não é link]]`\n```\n[[nem este]]\n```\n![[foto.png]] [[fontes/2026-01-01 x]] [[Pasta/Outra.md]]'
    expect(linksIn(body)).toEqual(['Marcos Lima', 'Construtora Alpha', 'Outra'])
  })

  it('says its first line worth reading', () => {
    expect(summaryOf('# Título\n\n- Cliente de [[Marcos Lima|Marcos]] e **bom**.\n')).toBe('Cliente de Marcos e bom.')
    expect(summaryOf('x'.repeat(200))).toHaveLength(138)
    expect(cleanBody('a\r\nb\n\n\n')).toBe('a\nb\n')
  })

  it("takes a frontmatter block at its top out of the text, keeping its keys but the wiki's own", () => {
    const own = ownFront('\n---\ntipo: Agente\ncriada: 2020-01-01\ntags:\n  - time\n  - "infra"\nalias: Ship\n---\n\n# Shipper\n\nInstala.')
    expect(own).toEqual({ kind: 'Agente', meta: { tags: 'time, infra', alias: 'Ship' }, body: '\n# Shipper\n\nInstala.' })
    expect(ownFront('---\nUm parágrafo entre réguas.\n---\nFim.')).toBeNull()
    expect(ownFront('Texto sem bloco.')).toBeNull()
  })

  it('shows its kind and dates under the language’s keys', () => {
    expect(metaOf({ alias: 'Ship' }, 'Pessoa', Date.UTC(2026, 0, 2), Date.UTC(2026, 1, 3))).toEqual({ alias: 'Ship', type: 'Pessoa', created: '2026-01-02', updated: '2026-02-03' })
    setLang('pt')
    expect(metaOf({}, 'Pessoa', 0, 0)).toEqual({ tipo: 'Pessoa', criada: '1970-01-01', atualizada: '1970-01-01' })
    setLang('en')
  })

  it('hashes what a person reads and changes of a page, whatever the order of its keys', () => {
    const p = { title: 'A', kind: 'Pessoa', meta: { a: '1', b: '2' }, body: 'x\n' }
    expect(hashOf(p)).toMatch(/^[0-9a-f]{16}$/)
    expect(hashOf({ ...p, meta: { b: '2', a: '1' } })).toBe(hashOf(p))
    for (const other of [{ ...p, title: 'B' }, { ...p, kind: 'Outro' }, { ...p, body: 'y\n' }, { ...p, meta: { a: '1' } }]) expect(hashOf(other)).not.toBe(hashOf(p))
  })
})

describe('the search', () => {
  it('folds accents and case, one character for one, so a place in the folded text is the same in the text', () => {
    expect(fold('Orçamento ÁRVORE')).toBe('orcamento arvore')
    const text = 'Ünïcödé 😀 çà'
    expect([...fold(text)].length).toBe([...text].length)
    expect(foldedOf('Reforma', 'Orçamento')).toBe('reforma\norcamento')
  })

  it('takes words of two or more letters or digits, folded, at most twelve, each taken literally', () => {
    expect(searchWords('ORÇAMENTO aprovado, a 302!')).toEqual(['orcamento', 'aprovado', '302'])
    expect(searchWords('  ')).toEqual([])
    expect(searchWords(Array.from({ length: 20 }, (_, i) => `w${i}`).join(' '))).toHaveLength(WIKI_LIMITS.words)
    expect(refusal(() => searchWords(5))).toBe("That request isn't valid.")
    expect(likeAnywhere('50%_a\\b')).toBe('%50\\%\\_a\\\\b%')
  })

  it('cuts a snippet around the first word found, with every word marked, as one plain line', () => {
    const body = `${'antes '.repeat(30)}\n\n## Custos\n\n- Orçamento aprovado: R$ 12.960, com [[Marcos Lima|Marcos]].\n\n${'depois '.repeat(40)}`
    const s = snippetOf(body, ['orcamento', 'aprovado'])
    expect(s).toContain('**Orçamento** **aprovado**')
    expect(s).toContain('com Marcos.')
    expect(s.startsWith('…')).toBe(true)
    expect(s.endsWith('…')).toBe(true)
    expect(s).not.toContain('##')
    expect(snippetOf('Curto.', ['nada'])).toBe('Curto.')
  })
})

describe('the methods on the pages', () => {
  it('registers the seven it answers, and refuses a wrong shape before reading anything or telling anyone', async () => {
    const methods = new Map<Method, PostgresMethod>()
    const told: unknown[] = []
    const pool = { connect: () => Promise.reject(new Error('no database in this test')) }
    serveWiki({ register: (m, a) => void methods.set(m, a), tell: (e, to) => void told.push([e, to]) }, pool as never)
    expect([...methods.keys()].sort()).toEqual([...WIKI_METHODS].sort())
    for (const m of ['wikiChanges', 'wikiSources', 'wikiAddFile', 'wikiKeepMessage', 'wikiSaveSchema', 'wikiImportZip', 'wikiGitSync', 'wikiRelease'] as const) expect(methods.has(m), m).toBe(false)
    const call = (method: Method, params: unknown) => methods.get(method)!({ person: { id: 'person-ana', name: 'Ana', role: 'member', about: '' }, params, now: 1 })
    for (const [method, params] of [
      ['wikiPage', {}],
      ['wikiPage', { title: 3 }],
      ['wikiSearch', { q: 'x'.repeat(1_001) }],
      ['wikiSave', { title: 'A' }],
      ['wikiSave', { title: 'A', body: 'b', expectedHash: 7 }],
      ['wikiSave', { title: 'x'.repeat(201), body: 'b' }],
      ['wikiSave', { title: 'A', body: 'b'.repeat(1_000_001) }],
      ['wikiRemove', { title: null }],
      ['wikiHistory', {}],
      ['wikiRestore', { id: '3' }]
    ] as const)
      await expect(call(method, params), `${method} ${JSON.stringify(params).slice(0, 40)}`).rejects.toBeInstanceOf(Refusal)
    expect(told).toEqual([])
  })
})
