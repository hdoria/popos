// Documentos on PostgreSQL (docs/postgres-documents.md): each person's personal folder, made the first time they look,
// and the folders and files they keep in it, no one else's, the owner and an admin included; names cleaned and never a
// path; a file's kind agreeing with its bytes; the text kept for reading and search; rename, move, trash, restore and
// purge with their history; the limits counted under the documents' turn; someone removed refused from the commit on,
// the download included; each installation apart; and the person's own pages told only after the commit. Every file
// and name is made up. The ZIP test runs the file reader. No AI service runs. These tests start real PostgreSQL
// servers in Docker, so they run only with POSTGRES_PROOF=1.
import { existsSync, mkdirSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { sql as query } from 'drizzle-orm'
import pg from 'pg'
import type { Pool } from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { PostgresAdministration } from '../src/core/postgres/administration'
import { documentContains, documentSnippet } from '../src/core/postgres/document-search'
import { PostgresDocuments } from '../src/core/postgres/documents'
import { drizzleOn } from '../src/core/postgres/drizzle'
import { loadMigrations } from '../src/core/postgres/migrations'
import { PostgresPeople } from '../src/core/postgres/people'
import { Refusal } from '../src/core/postgres/refusal'
import { extractFile } from '../src/core/wiki-extract'
import type { PostgresMethod } from '../src/server/postgres-chat'
import { startPostgres } from '../src/server/postgres-mode'
import { DOCUMENT_METHODS, serveDocuments } from '../src/server/postgres-documents'
import type { Doc, DocFolder, DocsTree } from '../src/shared/docs'
import { setLang } from '../src/shared/lang'
import type { CoreEvent, Method } from '../src/shared/rpc'
import { cleanProof, connection, defaultRevocations, discardRevocations, FIXTURE, loadProof, prepareProof, type ProofInstallation, startInstallation } from './helpers/postgres-proof'
import { oversizedWordFile } from './helpers/word-file'

const PROOF = process.env['POSTGRES_PROOF'] === '1'

const why = async (p: Promise<unknown>): Promise<string> => {
  try {
    await p
  } catch (error) {
    return error instanceof Refusal ? error.message : `not a refusal: ${(error as Error).message}`
  }
  return 'ok'
}
const b64 = (s: string | Buffer): string => Buffer.from(s).toString('base64')
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13])

describe.skipIf(!PROOF)('Documentos on PostgreSQL', () => {
  let root = ''
  let alpha: ProofInstallation
  let beta: ProofInstallation
  let sql: Pool // alpha with the migration credentials: looking from outside the application
  const pools: Pool[] = []

  const server = async (installation: ProofInstallation, limits?: ConstructorParameters<typeof PostgresDocuments>[1]) => {
    const pool = await startInstallation(installation)
    pools.push(pool)
    return { pool, docs: new PostgresDocuments(pool, limits), people: new PostgresPeople(pool), admin: new PostgresAdministration(pool) }
  }
  type Server = Awaited<ReturnType<typeof server>>
  let n = 0
  const newcomer = async (s: Server, name = `Pessoa ${++n}`): Promise<string> => {
    const { code } = await s.admin.createInvite(FIXTURE.owner, { role: 'member' })
    const out = await s.people.join(code, name)
    if ('error' in out) throw new Error(out.error)
    return out.person.id
  }
  const personal = (tree: DocsTree): DocFolder => tree.folders.find((f) => f.parentId === null)!

  beforeAll(async () => {
    setLang('en')
    root = join(mkdtempSync(join(tmpdir(), 'pg-docs-')), 'proof')
    mkdirSync(root)
    await prepareProof(root)
    ;[alpha, beta] = loadProof(root) as [ProofInstallation, ProofInstallation]
    sql = new pg.Pool(connection(alpha, 'admin'))
    sql.on('error', () => undefined)
  }, 300_000)

  afterAll(async () => {
    for (const pool of pools.splice(0)) await pool.end().catch(() => undefined)
    await sql?.end().catch(() => undefined)
    if (root && existsSync(join(root, 'proof.json'))) await cleanProof(root)
    if (root) discardRevocations(defaultRevocations(root))
  }, 120_000)

  it('gives each person a personal folder of their own, and nothing of anyone else’s, the owner and an admin included', async () => {
    const s = await server(alpha)
    const ana = await newcomer(s, 'Ana Ficticia')
    const mine = await s.docs.tree(ana, 10)
    expect(mine.folders).toEqual([{ id: expect.any(String), parentId: null, name: 'Only mine', rule: 'Your personal files. Only you can see them.', access: null, privateTo: ana, needsApproval: false, createdBy: `person:${ana}`, createdAt: 10 }])
    expect(mine).toMatchObject({ docs: [], dates: [], can: { [personal(mine).id]: 'edit' }, forAll: [] })
    // Two first looks at once still make one.
    const both = await Promise.all([s.docs.tree(FIXTURE.owner), s.docs.tree(FIXTURE.owner)])
    expect(both[0].folders).toEqual(both[1].folders)
    expect(both[0].folders).toHaveLength(1)

    const doc = await s.docs.add(ana, { folderId: personal(mine).id, name: 'Contrato ficticio.txt', data: b64('Valor fictício: 100') })
    for (const other of [FIXTURE.owner, FIXTURE.member]) {
      const theirs = await s.docs.tree(other)
      expect(theirs.folders.map((f) => f.privateTo)).toEqual([other])
      expect(theirs.docs).toEqual([])
      expect(await why(s.docs.text(other, doc.id))).toBe("That document doesn't exist, or you don't have access to it.")
      expect(await why(s.docs.rename(other, doc.id, 'Tomado.txt'))).toBe("That document doesn't exist, or you don't have access to it.")
      expect(await why(s.docs.trash(other, doc.id))).toBe("That document doesn't exist, or you don't have access to it.")
      expect(await why(s.docs.add(other, { folderId: personal(mine).id, name: 'Intruso.txt', data: b64('x') }))).toBe("That folder doesn't exist, or you don't have access to it.")
      expect(await why(s.docs.saveFolder(other, { parentId: personal(mine).id, name: 'Intrusa', rule: '' }))).toBe("That folder doesn't exist, or you don't have access to it.")
      expect(await s.docs.search(other, 'fictício')).toEqual([])
      expect(await s.docs.file(other, doc.id)).toBeUndefined()
    }
    // An id no one has gets the same answer as another's.
    expect(await why(s.docs.text(ana, '00000000-0000-4000-8000-000000000000'))).toBe("That document doesn't exist, or you don't have access to it.")
  })

  it('keeps names as names, kinds as their bytes say, and the text for reading and search', async () => {
    const s = await server(alpha)
    const bia = await newcomer(s, 'Bia Ficticia')
    const top = personal(await s.docs.tree(bia)).id
    const folder = (await s.docs.saveFolder(bia, { parentId: top, name: ' ../Notas:2026\u0007 ', rule: 'Notas fictícias' })).value
    expect(folder).toMatchObject({ parentId: top, name: '-Notas-2026-', rule: 'Notas fictícias', privateTo: bia })
    expect((await s.docs.saveFolder(bia, { parentId: top, name: '-notas-2026-', rule: '' })).value.name).toBe('-notas-2026- (2)')
    // The top holds each person's personal folder and the team's folders, which only an owner or an admin makes.
    expect(await why(s.docs.saveFolder(bia, { parentId: null, name: 'No topo', rule: '' }))).toBe('Only the owner or an admin can do that.')
    expect(await why(s.docs.saveFolder(bia, { parentId: top, name: 'Partilhada', rule: '', access: { everyone: 'view', people: {}, sectors: {}, agents: {} } }))).toBe('A personal folder cannot be shared.')
    expect(await why(s.docs.saveFolder(bia, { parentId: top, name: 'Aprovada', rule: '', needsApproval: true }))).toBe('A personal folder cannot be shared.')
    expect(await why(s.docs.saveFolder(bia, { id: folder.id, parentId: folder.id, name: 'Dentro', rule: '' }))).toBe("A folder can't go inside itself.")

    const md = await s.docs.add(bia, { folderId: folder.id, name: '../../segredo/Plano?.md', data: b64('# Plano\n\nRevisar o orçamento fictício em março.') }, 100)
    expect(md).toMatchObject({ folderId: folder.id, name: '-..-segredo-Plano-.md', kind: 'markdown', summary: 'Plano Revisar o orçamento fictício em março.', version: 1, status: null, trashedAt: null, createdAt: 100, updatedAt: 100 })
    const again = await s.docs.add(bia, { folderId: folder.id, name: '-..-SEGREDO-plano-.md', data: b64('outro') })
    expect(again.name).toBe('-..-SEGREDO-plano- (2).md')
    const picture = await s.docs.add(bia, { folderId: folder.id, name: 'foto.png', data: b64(PNG) })
    expect(picture.kind).toBe('image')
    for (const [name, data] of [
      ['foto.png', b64('not a picture')],
      ['relatorio.pdf', b64('not a pdf')],
      ['planilha.xlsx', b64('not a zip')],
      ['programa.exe', b64('MZ')],
      ['texto.txt', b64(Buffer.from([0x61, 0, 0x62]))],
      ['texto.txt', 'not base64!']
    ]) expect(await why(s.docs.add(bia, { folderId: folder.id, name, data })), name).toBe("That kind of file doesn't fit in Documents. Use a PDF, Word, spreadsheet, text, web page or picture.")

    expect(await s.docs.text(bia, md.id)).toEqual({ text: '# Plano\n\nRevisar o orçamento fictício em março.' })
    expect(await why(s.docs.text(bia, md.id, 2))).toBe("That document doesn't exist, or you don't have access to it.")
    const page = await s.docs.add(bia, { folderId: folder.id, name: 'pagina.html', data: b64('<p>Olá <b>mundo</b></p><script>alert(1)</script>') })
    expect(await s.docs.text(bia, page.id)).toEqual({ text: 'Olá mundo' })

    const hits = await s.docs.search(bia, 'ORÇAMENTO março')
    expect(hits.map((h) => h.doc.id)).toEqual([md.id])
    expect(hits[0]!.snippet).toContain('orçamento fictício')
    expect(await s.docs.search(bia, '%')).toEqual([])
    expect((await s.docs.search(bia, 'plano', top)).map((h) => h.doc.id).sort()).toEqual([md.id, again.id].sort())
    expect(await why(s.docs.search(FIXTURE.member, 'plano', top))).toBe("That folder doesn't exist, or you don't have access to it.")
  })

  it('keeps the original file private and downloadable when the Word reader refuses its ZIP size', async () => {
    const s = await server(alpha, { extract: extractFile })
    const who = await newcomer(s)
    const folderId = personal(await s.docs.tree(who)).id
    const bytes = await oversizedWordFile()
    const doc = await s.docs.add(who, { folderId, name: 'arquivo.docx', data: b64(bytes) })
    expect(await why(s.docs.text(who, doc.id))).toBe('I could not read any text from this file.')
    expect(await s.docs.search(who, 'pangolim')).toEqual([])
    expect((await s.docs.file(who, doc.id))?.data).toEqual(bytes)
    expect(await s.docs.file(FIXTURE.owner, doc.id)).toBeUndefined()
  })

  it('finds Portuguese words with or without accents and shows the matching text at its original spelling', async () => {
    const s = await server(alpha)
    const who = await newcomer(s, 'Marina Ficticia')
    const folderId = personal(await s.docs.tree(who)).id
    const doc = await s.docs.add(who, {
      folderId, name: 'Relatório.txt', data: b64('antes '.repeat(110) + 'ORÇAMENTO em março e revisão de 50%_a')
    })
    const other = await s.docs.add(who, { folderId, name: 'outro.txt', data: b64('orcamento em outro arquivo') })
    const find = (q: string) => s.docs.search(who, q, folderId)
    const hits = await find('orcamento relatorio marco')
    expect(hits.map(h => h.doc.id)).toEqual([doc.id])
    expect(hits[0]!.snippet).toContain('ORÇAMENTO em março')
    expect((await find('orçamento outro')).map(h => h.doc.id)).toEqual([other.id])
    expect((await find('REVISAO 50%_a')).map(h => h.doc.id)).toEqual([doc.id])
    expect((await find('orc\u0327amento marc\u0327o')).map(h => h.doc.id)).toEqual([doc.id])
    expect(await find('50%a')).toEqual([])
    expect(await find('50_')).toEqual([])
  })

  it.each([
    ['chat', undefined],
    ['search_icu', "LOCALE_PROVIDER icu ICU_LOCALE 'en-US'"],
    ['search_c', "LOCALE 'C'"]
  ])('folds and cuts the same text whatever the locale of the database (%s)', async (database, locale) => {
    if (locale) await sql.query(`CREATE DATABASE ${database} TEMPLATE template0 ENCODING 'UTF8' ${locale}`)
    const pool = new pg.Pool({ ...connection(alpha, 'admin'), database, max: 1 })
    const c = await pool.connect()
    try {
      const db = drizzleOn(c)
      const search = async (text: string, q: string) => {
        const { rows } = await db.execute<{ found: boolean; snippet: string }>(query`
          SELECT ${documentContains(query`t`, q)} AS found, ${documentSnippet(query`t`, q)} AS snippet FROM (SELECT ${text}::text AS t) x`)
        return rows[0]!
      }
      const found = async (text: string, q: string) => (await search(text, q)).found
      // The snippet's offsets hold only while every character lowercases to exactly one.
      const { rows } = await c.query(`SELECT count(*)::int AS n FROM generate_series(1, 1114111) i
        WHERE i NOT BETWEEN 55296 AND 57343 AND length(lower(chr(i) COLLATE "pg_c_utf8")) <> 1`)
      expect(rows[0].n).toBe(0)

      for (const text of ['ORÇAMENTO', 'orçamento', 'orcamento', 'ORÇAMENTO'.normalize('NFD')])
        for (const q of ['orcamento', 'Orçamento', 'orçamento'.normalize('NFD')]) expect(await found(text, q), `${q} in ${text}`).toBe(true)
      for (const text of ['İstanbul', 'İstanbul'.normalize('NFD'), 'istanbul'])
        for (const q of ['istanbul', 'İSTANBUL', 'İstanbul'.toLowerCase()]) expect(await found(text, q), `${q} in ${text}`).toBe(true)
      // Marks that aren't Portuguese accents still count, in either form.
      for (const word of ['skrå', 'tiếng', 'ŝi']) {
        for (const text of [word, word.toUpperCase(), word.normalize('NFD')])
          for (const q of [word, word.normalize('NFD')]) expect(await found(text, q), `${q} in ${text}`).toBe(true)
        for (const text of [word, word.normalize('NFD')])
          expect(await found(text, word.normalize('NFD').replace(/\p{M}/gu, '')), text).toBe(false)
      }
      // One accent is ignored; a second mark makes another letter, composed or not.
      for (const text of ['\u00e2\u0301', 'a\u0302\u0301', '\u1ea5'])
        for (const after of ['', 'b']) expect(await found(text + after, 'a' + after), text + after).toBe(false)
      for (const text of ['ΟΔΟΣ', 'οδος', 'οδοσ'])
        for (const q of ['ΟΔΟΣ', 'ΟΔΟΣ'.toLowerCase(), 'οδοσ']) expect(await found(text, q), `${q} in ${text}`).toBe(true)
      // Pattern characters are only themselves.
      const symbols = '%_\\.*+?()[]{}^$|/-#&~\'"`@!<>=:;,'
      for (const s of symbols) {
        expect(await found(`a${s}b`, `A${s}b`), s).toBe(true)
        expect(await found('axxb', `a${s}b`), s).toBe(false)
      }
      expect(await found(symbols, symbols)).toBe(true)
      for (const q of ['***=a', '(?i)a', '\\d', '\\m', 'a|b', '^a', 'a{1}']) expect(await found('a1', q), q).toBe(false)
      expect(await found('é'.repeat(200), 'E'.repeat(200))).toBe(true)

      const written = 'İ'.repeat(300) + ' antes ' + 'c\u0327'.repeat(100) + ' ORÇAMENTO ' + 'depois '.repeat(60)
      const at = written.indexOf('ORÇAMENTO')
      expect((await search(written, 'orcamento')).snippet).toBe(written.slice(at - 60, at + 140))
      // The same letters with a mark after them are not the match, wherever the real one is.
      const decoy = 'cafe\u030a ' + 'x'.repeat(300) + ' cafe'
      for (const text of [decoy, decoy + '\nfim']) expect((await search(text, 'cafe')).snippet).toBe(text.slice(text.lastIndexOf('cafe') - 60).slice(0, 200))
    } finally {
      c.release()
      await pool.end()
      if (locale) await sql.query(`DROP DATABASE ${database}`)
    }
  }, 60_000)

  it('does not start on a database whose encoding has no such search, and leaves it empty', async () => {
    await sql.query(`CREATE DATABASE search_latin TEMPLATE template0 ENCODING 'LATIN1' LOCALE 'C'`)
    const latin = { ...connection(alpha, 'admin'), database: 'search_latin' }
    const pool = new pg.Pool({ ...latin, max: 1 })
    try {
      const starting = startPostgres({ connection: latin, migrationConnection: latin, installation: { id: 'latin', name: 'Latin' } },
        { dataDir: mkdtempSync(join(tmpdir(), 'pg-latin-')), key: Buffer.alloc(32, 1), migrations: loadMigrations() })
      await expect(starting).rejects.toMatchObject({ reason: 'schema', message: expect.stringContaining('encoded in LATIN1') })
      const { rows } = await pool.query(`SELECT nspname FROM pg_namespace WHERE nspname NOT LIKE 'pg\\_%' AND nspname NOT IN ('information_schema', 'public')`)
      expect(rows).toEqual([])
    } finally {
      await pool.end()
      await sql.query('DROP DATABASE search_latin')
    }
  })

  it('renames, moves, trashes, restores and purges, with a history of each', async () => {
    const s = await server(alpha)
    const caio = await newcomer(s, 'Caio Ficticio')
    const top = personal(await s.docs.tree(caio)).id
    const other = (await s.docs.saveFolder(caio, { parentId: top, name: 'Arquivo', rule: '' })).value
    const doc = await s.docs.add(caio, { folderId: top, name: 'nota.txt', data: b64('Nota fictícia') }, 1)
    expect(await why(s.docs.rename(caio, doc.id, 'nota.html'))).toBe("That kind of file doesn't fit in Documents. Use a PDF, Word, spreadsheet, text, web page or picture.")
    expect((await s.docs.rename(caio, doc.id, 'Nota final.txt', 2)).value).toMatchObject({ name: 'Nota final.txt', updatedAt: 2 })
    expect((await s.docs.rename(caio, doc.id, 'Nota final.txt')).changed).toBe(false)
    expect((await s.docs.move(caio, doc.id, other.id, undefined, 3)).value.folderId).toBe(other.id)
    expect((await s.docs.trash(caio, doc.id, 4)).value.trashedAt).toBe(4)
    expect((await s.docs.trash(caio, doc.id)).changed).toBe(false)
    expect(await why(s.docs.rename(caio, doc.id, 'Outra.txt'))).toBe('This document is in the trash. Restore it before changing it.')
    // Its name is free again while it is in the trash; back, it takes the next free one.
    await s.docs.add(caio, { folderId: other.id, name: 'nota final.txt', data: b64('Outra nota') })
    expect((await s.docs.restore(caio, doc.id, 5)).value).toMatchObject({ trashedAt: null, name: 'Nota final (2).txt' })
    const { versions, events } = await s.docs.history(caio, doc.id)
    expect(versions).toEqual([{ id: 1, docId: doc.id, n: 1, at: 1, by: `person:${caio}`, note: '', size: Buffer.byteLength('Nota fictícia'), hash: doc.hash }])
    expect(events.map((e) => [e.action, e.detail, e.at])).toEqual([
      ['created', '', 1],
      ['renamed', 'Nota final.txt', 2],
      ['moved', 'Arquivo', 3],
      ['trashed', '', 4],
      ['restored', 'Nota final (2).txt', 5]
    ])

    expect(await why(s.docs.removeFolder(caio, top))).toBe('Your personal folder stays.')
    expect(await why(s.docs.removeFolder(caio, other.id))).toBe('Only an empty folder can be deleted. Move its files and folders out first.')
    expect(await why(s.docs.purge(caio, doc.id))).toBe('Send the file to the trash before deleting it for good.')
    for (const d of (await s.docs.tree(caio)).docs) await s.docs.trash(caio, d.id)
    expect(await why(s.docs.removeFolder(caio, other.id))).toBe('This folder still has files in the trash.')
    for (const d of (await s.docs.tree(caio)).docs) await s.docs.purge(caio, d.id)
    expect((await sql.query('SELECT count(*)::int AS n FROM document_events e JOIN documents d ON d.id = e.document_id WHERE d.owner = $1', [caio])).rows[0].n).toBe(0)
    expect(await s.docs.removeFolder(caio, other.id)).toBe(true)
    expect((await s.docs.tree(caio)).folders).toHaveLength(1)
  })

  it('counts the limits under each person’s turn, and refuses someone removed from the commit on', async () => {
    const s = await server(alpha, { limits: { files: 5, folders: 3, depth: 2 } })
    const dani = await newcomer(s, 'Dani Ficticia')
    const top = personal(await s.docs.tree(dani)).id
    const outs = await Promise.all(Array.from({ length: 8 }, (_, i) => why(s.docs.add(dani, { folderId: top, name: 'mesmo.txt', data: b64(`cópia ${i}`) }))))
    expect(outs.filter((o) => o === 'ok')).toHaveLength(5)
    expect(new Set((await s.docs.tree(dani)).docs.map((d) => d.name.toLowerCase())).size).toBe(5)
    const a = (await s.docs.saveFolder(dani, { parentId: top, name: 'A', rule: '' })).value
    const b = (await s.docs.saveFolder(dani, { parentId: a.id, name: 'B', rule: '' })).value
    expect(await why(s.docs.saveFolder(dani, { parentId: b.id, name: 'C', rule: '' }))).not.toBe('ok')

    const kept = (await s.docs.tree(dani)).docs[0]!
    expect(await s.docs.file(dani, kept.id)).toMatchObject({ name: kept.name, kind: 'text' })
    await s.admin.removePerson(FIXTURE.owner, dani)
    expect(await s.docs.file(dani, kept.id)).toBeUndefined()
    expect(await why(s.docs.tree(dani))).toBe('You may not do that.')
    expect(await why(s.docs.text(dani, kept.id))).toBe('You may not do that.')
    expect(await why(s.docs.add(dani, { folderId: top, name: 'depois.txt', data: b64('x') }))).toBe('You may not do that.')
  })

  it('keeps each installation apart', async () => {
    const a = await server(alpha)
    const b = await server(beta)
    const top = personal(await a.docs.tree(FIXTURE.member)).id
    const doc = await a.docs.add(FIXTURE.member, { folderId: top, name: 'alfa.txt', data: b64('só na alfa') })
    expect((await b.docs.tree(FIXTURE.member)).docs).toEqual([])
    expect(await b.docs.file(FIXTURE.member, doc.id)).toBeUndefined()
  })

  it('serves the methods to pages, telling only the person’s own pages, after the commit', async () => {
    const pool = await startInstallation(alpha)
    pools.push(pool)
    const s = { pool, people: new PostgresPeople(pool), admin: new PostgresAdministration(pool) }
    const [gil, hana] = [await newcomer(s as Server, 'Gil Ficticio'), await newcomer(s as Server, 'Hana Ficticia')]
    const methods = new Map<Method, PostgresMethod>()
    const told: { event: CoreEvent; to: string | undefined; rows: number }[] = []
    let pending: Promise<void>[] = []
    serveDocuments(
      {
        register: (method, answer) => void methods.set(method, answer),
        // What the database shows from outside the transaction when the pages are told.
        tell: (event, to) => void pending.push(sql.query('SELECT count(*)::int AS n FROM documents WHERE owner = $1 AND trashed_at IS NULL', [to]).then((r) => void told.push({ event, to, rows: r.rows[0].n })))
      },
      pool,
      { extract: async () => '' }
    )
    expect([...methods.keys()].sort()).toEqual([...DOCUMENT_METHODS].sort())
    const call = (who: string, method: Method, params?: unknown) => methods.get(method)!({ person: { id: who, name: '', role: 'member', about: '' }, params, now: 4242 })
    const settle = async (): Promise<void> => {
      await Promise.all(pending)
      pending = []
    }

    const tree = (await call(gil, 'docs')) as DocsTree
    await settle()
    expect(told).toEqual([])
    const doc = (await call(gil, 'docAdd', { folderId: personal(tree).id, name: 'pela-pagina.txt', data: b64('Pela página') })) as Doc
    await settle()
    expect(doc).toMatchObject({ name: 'pela-pagina.txt', createdAt: 4242 })
    expect(told).toEqual([{ event: { type: 'docs' }, to: gil, rows: 1 }])

    // Refusals, a wrong shape and a call that changes nothing tell no page.
    told.length = 0
    expect(await why(call(gil, 'docTrash', {}))).not.toBe('ok')
    expect(await why(call(gil, 'docRename', { id: doc.id, name: 5 }))).not.toBe('ok')
    expect(await why(call(hana, 'docTrash', { id: doc.id }))).toBe("That document doesn't exist, or you don't have access to it.")
    expect(await call(gil, 'docRename', { id: doc.id, name: 'pela-pagina.txt' })).toMatchObject({ id: doc.id })
    expect(methods.has('docByArtifact')).toBe(true)
    expect(methods.has('docSaveArtifact')).toBe(true)
    await settle()
    expect(told).toEqual([])

    await call(gil, 'docTrash', { id: doc.id })
    await settle()
    expect(told).toEqual([{ event: { type: 'docs' }, to: gil, rows: 0 }])
  })
})
