// No database or document parser. The file and RPC guards precede every write.
import { describe, expect, it, vi } from 'vitest'
import { DOC_LIMITS } from '../src/core/postgres/documents-rules'
import { Refusal } from '../src/core/postgres/refusal'
import { checkSourceSpace, wikiFile, wikiNote } from '../src/core/postgres/wiki-sources'
import type { PostgresMethod } from '../src/server/postgres-chat'
import { serveWikiSources, WIKI_SOURCE_METHODS } from '../src/server/postgres-wiki-sources'
import { L, setLang } from '../src/shared/lang'
import type { Method } from '../src/shared/rpc'

setLang('en')
const upload = (name: string, data: string | Buffer) => ({ name, data: Buffer.from(data).toString('base64') })

describe('explicit wiki sources', () => {
  it('keeps the supplied text and normalizes a title, a Markdown heading or a fallback', () => {
    expect(wikiNote({ text: '  ## Tema\n\nTexto. \n' })).toEqual({ title: 'Tema', body: '## Tema\n\nTexto.', data: null, kind: 'note' })
    expect(wikiNote({ title: '  Cafe\u0301   teste  ', text: 'Texto' }).title).toBe('Café teste')
    expect(wikiNote({ text: '##' }).title).toBe(L('core.index.note'))
    expect(wikiNote({ text: '𐐀'.repeat(70) }).title).toBe('𐐀'.repeat(60))
    for (const input of [{ text: '   ' }, { text: '\0' }, { text: '\ud800' }, { text: 'x', title: 'a\0b' }]) {
      expect(() => wikiNote(input)).toThrow(Refusal)
    }
  })

  it('reads text locally, keeps the original, and limits the extracted text without splitting a character', async () => {
    const extract = vi.fn(async () => '')
    const before = 'a'.repeat(DOC_LIMITS.text - 1)
    const bytes = Buffer.from(before + '𐐀fim')
    const file = await wikiFile(upload('../pasta/ata.txt', bytes), extract)
    expect(file.title).not.toMatch(/[\\/\0]/)
    expect(file.body).toBe(before + '𐐀')
    expect(file.data?.equals(bytes)).toBe(true)
    expect(extract).not.toHaveBeenCalled()
  })

  it('checks the extension, bytes and decoded size before extraction, including a one-byte overflow', async () => {
    const extract = vi.fn(async () => 'Leitura.\0')
    const pdf = Buffer.alloc(DOC_LIMITS.bytes + 1)
    pdf.write('%PDF-')
    for (const input of [
      upload('ata.pdf', 'not a PDF'), upload('ata.xlsx', 'not a zip'), upload('ata.txt', 'x\0y'),
      upload('ata.txt', Buffer.from([255])), upload('ata.html', '<p>html</p>'), upload('imagem.gif', 'GIF8'),
      upload('ata\n.txt', 'texto'), upload('ata.pdf', pdf), { name: 'ata.txt', data: '=$$$' }
    ]) await expect(wikiFile(input, extract)).rejects.toBeInstanceOf(Refusal)
    expect(extract).not.toHaveBeenCalled()
    const file = await wikiFile(upload('ata.PDF', pdf.subarray(0, -1)), extract)
    expect(file.data?.length).toBe(10 * 1024 * 1024)
    expect(file.body).toBe('Leitura.')
    expect(extract).toHaveBeenCalledTimes(1)
  })

  it('counts both UTF-8 text and original bytes against the shared quota', async () => {
    const uploaded = await wikiFile(upload('item.md', 'é'), async () => '')
    const used = { n: DOC_LIMITS.teamFiles - 1, bytes: DOC_LIMITS.teamBytes - 4 }
    expect(() => checkSourceSpace(used, uploaded)).not.toThrow()
    expect(() => checkSourceSpace({ ...used, bytes: used.bytes + 1 }, uploaded)).toThrow(L('core.postgresWiki.noSpace'))
    expect(() => checkSourceSpace({ ...used, n: used.n + 1 }, uploaded)).toThrow(Refusal)
    expect(() => checkSourceSpace(used, wikiNote({ text: 'curta' }))).toThrow(Refusal)
  })

  it('declines unreadable files without exposing parser errors, and preserves the reader capacity refusal', async () => {
    const file = upload('ata.docx', 'PK\x03\x04')
    await expect(wikiFile(file, async () => '  ')).rejects.toThrow(L('core.postgresDocuments.noText'))
    await expect(wikiFile(file, async () => { throw new Error('private parser error') })).rejects.toThrow(L('core.postgresDocuments.noText'))
    const busy = new Refusal(L('core.postgresDocuments.readersBusy'))
    await expect(wikiFile(file, async () => { throw busy })).rejects.toBe(busy)
  })

  it('registers only team sources and schema, rejecting malformed calls before accessing the pool', async () => {
    const methods = new Map<Method, PostgresMethod>()
    const tell = vi.fn()
    const connect = vi.fn(async () => { throw new Error('unexpected database connection') })
    serveWikiSources({ onAccess: vi.fn<() => void>(), register: (m, action) => void methods.set(m, action), tell }, { connect } as never)
    expect([...methods.keys()].sort()).toEqual([...WIKI_SOURCE_METHODS].sort())
    expect(methods.has('wikiKeepMessage')).toBe(false)
    expect(methods.has('wikiAddLink')).toBe(true)
    const person = { id: 'ficticia', name: 'Pessoa Fictícia', role: 'admin', about: '' } as const
    for (const [method, params] of [
      ['wikiSources', []], ['wikiSource', {}], ['wikiOpenOriginal', { id: 1 }], ['wikiRemoveSource', { id: null }],
      ['wikiAddNote', { text: 'x'.repeat(1_000_001) }], ['wikiAddNote', { text: 'x', title: 't'.repeat(201) }],
      ['wikiAddFile', { data: 'abc' }], ['wikiAddFile', upload('ata.txt', ' ')],
      ['wikiAddLink', {}], ['wikiAddLink', { url: 1 }],
      ...[' ', 'http://', 'file:///tmp/a', 'https://user:pass@example.com', 'https://example.com/\na',
        'https://127.0.0.1', 'http://[::1]/', 'https://example.com/' + 'a'.repeat(4000),
        'https://example.com/' + 'é'.repeat(900)].map(url => ['wikiAddLink', { url }] as const),
      ['wikiSchema', false], ['wikiSaveSchema', { text: '\0' }], ['wikiSaveSchema', { text: 'x'.repeat(1_000_001) }]
    ] as const) await expect(methods.get(method)!({ person, params, now: 1 }), method).rejects.toBeInstanceOf(Refusal)
    expect(connect).not.toHaveBeenCalled()
    expect(tell).not.toHaveBeenCalled()
  })
})
