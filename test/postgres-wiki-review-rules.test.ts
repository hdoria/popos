import { describe, expect, it } from 'vitest'
import { Refusal } from '../src/core/postgres/refusal'
import type { PostgresMethod } from '../src/server/postgres-chat'
import { serveWikiReview, WIKI_REVIEW_METHODS } from '../src/server/postgres-wiki-review'
import type { Method } from '../src/shared/rpc'
import { linksIn, pageKey } from '../src/core/postgres/wiki-rules'
import { lintPages, reviewPage } from '../src/core/postgres/wiki-review-rules'

const page = (title: string, body = '') => reviewPage({ title, body, links: linksIn(body) })
const diary = (n: number) => '## Histórico\n' + '- Atualização\n'.repeat(n)

describe('the wiki review without a model', () => {
  it('uses the same page keys as a save, groups broken links and ignores code, files and self-links for backlinks', () => {
    const found = lintPages([
      page('A', '[[B-C]] [[Orçamento]] [[orçamento]] `[[hidden]]` ![[photo.png]]'),
      page('B/C', '[[a]] [[folder/ORÇAMENTO.md#sec|Total]]'),
      page('D', '[[D]] [[fontes/file.txt]]'),
      page('E')
    ], pageKey)
    expect(found).toMatchObject([
      { kind: 'broken', name: 'Orçamento', pages: ['A', 'B/C'] },
      { kind: 'orphan', pages: ['D', 'E'] }
    ])
    expect(found[0]!.text).toContain('[[Orçamento]]')
    expect(lintPages([page('A'), page('B'), page('C')], pageKey)).toEqual([])
  })

  it('counts distinct pages for a missing name, skipping the owner, known and broken titles, months and markup', () => {
    const text = 'Construtora Azul. Construtora Azul. Ana Exemplo. Loja Rosa. Casa Verde. On Nov 10. Campanha Fev. The Foundry. `Outra Loja`.\n# Título Grande'
    const pages = [page('A', text + '\n[[CASA VERDE]]'), page('B', text), page('Loja Rosa', text)]
    expect(lintPages(pages, pageKey, 'Ana Exemplo')).toMatchObject([
      { kind: 'broken', name: 'CASA VERDE' },
      { kind: 'missing', name: 'Construtora Azul', pages: ['A', 'B', 'Loja Rosa'] }
    ])
    expect(lintPages(pages.slice(0, 2), pageKey).some((f) => f.kind === 'missing')).toBe(false)
  })

  it('flags eight items in a single history section, in either language', () => {
    const found = lintPages([
      page('One', diary(7) + diary(7)),
      page('Two', diary(8)),
      page('Three', diary(9).replace('Histórico', 'Updates'))
    ], pageKey)
    expect(found).toMatchObject([{ kind: 'log', pages: ['Two'] }, { kind: 'log', pages: ['Three'] }])
  })
})

it('checks review params before touching the database or notifying pages', async () => {
  const methods = new Map<Method, PostgresMethod>()
  const told: unknown[] = []
  const pool = { connect: () => Promise.reject(new Error('unexpected database access')) }
  serveWikiReview({ register: (method, answer) => void methods.set(method, answer), tell: (event) => void told.push(event) }, pool as never)
  expect([...methods.keys()]).toEqual([...WIKI_REVIEW_METHODS])
  const person = { id: 'test', name: 'Example', role: 'owner', about: '' } as const
  for (const [method, params] of [['wikiReview', []], ['wikiRunReview', 0], ['wikiDismissFinding', {}], ['wikiDismissFinding', { id: 1 }]] as const) {
    await expect(methods.get(method)!({ params, person, now: 1 })).rejects.toBeInstanceOf(Refusal)
  }
  expect(told).toEqual([])
})
