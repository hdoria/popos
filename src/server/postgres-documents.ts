// Documentos as a signed-in page calls them on PostgreSQL (src/core/postgres/documents.ts, docs/postgres-documents.md):
// each person's personal folder and the folders they make in it, the team's folders, and the files in all of them.
// Registered on the chat's pages: docs, docFolderSave, docFolderRemove, docAdd, docSaveArtifact, docByArtifact, docAddVersion, docRestoreVersion,
// docMove, docRename, docTrash, docRestore, docPurge, docText, docHistory, docSearch, and approval in the team's folders:
// docDecide and docMakeOfficial. The params are checked at the door as on SQLite; what the
// signed-in person may see or change is decided in the database, from their id alone. After a change commits, the pages
// of everyone who saw what changed or sees it now hear `docs` and read again (someone who just lost a folder too); the
// event names nothing, so it tells no one what changed or where. A refusal, or a call that changed nothing, tells no page
// anything.
//
// The files themselves are served at /doc/<id>/<name> (the address docUrl, src/shared/docs.ts, gives a page on the
// server), by serveDocument: only to a signed-in person who sees them, asked of the database on every request. The web
// server sends a path that isDocumentPath accepts there, after its sign-in.
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Pool } from 'pg'
import { servedDoc } from '../core/postgres/documents-rules'
import { PostgresDocuments, type DocumentsOptions } from '../core/postgres/documents'
import { Refusal } from '../core/postgres/refusal'
import { documentReader } from './document-reader'
import type { Method, Params } from '../shared/rpc'
import { limitError, paramsError } from '../shared/rpc-shapes'
import type { Person } from '../shared/types'
import { attachment, BASE_HEADERS, decodedPath } from './guard'
import type { PostgresChatPages } from './postgres-chat'

export const DOCUMENT_METHODS = ['docs', 'docFolderSave', 'docFolderRemove', 'docAdd', 'docInboxAdd', 'docUnfile', 'docDateDismiss', 'docRemind', 'docSaveArtifact', 'docByArtifact', 'docAddVersion', 'docRestoreVersion', 'docMove', 'docRename', 'docTrash', 'docRestore', 'docPurge', 'docText', 'docHistory', 'docSearch', 'docDecide', 'docMakeOfficial', 'docToWiki'] as const satisfies readonly Method[]

export function serveDocuments(pages: Pick<PostgresChatPages, 'register' | 'tell'>, pool: Pool, o: DocumentsOptions = {}): PostgresDocuments {
  // The store calls this once a write committed, with everyone whose view of Documentos changed.
  const told = (personIds: string[]): void => {
    for (const id of personIds) pages.tell({ type: 'docs' }, id)
  }
  const docs = new PostgresDocuments(pool, { ...o, extract: o.extract ?? documentReader(), told: (ids) => (told(ids), o.told?.(ids)) })
  pages.register('docs', async ({ person, now }) => docs.tree(person.id, now))
  pages.register('docFolderSave', async ({ person, params, now }) => (await docs.saveFolder(person.id, checked('docFolderSave', params), now)).value)
  pages.register('docFolderRemove', async ({ person, params }) => void (await docs.removeFolder(person.id, checked('docFolderRemove', params).id)))
  pages.register('docAdd', async ({ person, params, now, stopped }) => docs.add(person.id, checked('docAdd', params), now, stopped))
  pages.register('docInboxAdd', async ({ person, params, now, stopped }) => docs.arrive(person.id, checked('docInboxAdd', params), now, stopped))
  pages.register('docUnfile', async ({ person, params, now }) => (await docs.unfile(person.id, checked('docUnfile', params), now)).value)
  pages.register('docDateDismiss', async ({ person, params }) => docs.dismissDate(person.id, checked('docDateDismiss', params).id))
  pages.register('docRemind', async ({ person, params, now }) => {
    const result = await docs.remind(person.id, checked('docRemind', params), now)
    pages.tell({ type: 'routines_changed' }, person.id)
    return result
  })
  pages.register('docSaveArtifact', async ({ person, params, now, stopped }) => docs.saveFromArtifact(person.id, checked('docSaveArtifact', params), now, stopped))
  pages.register('docByArtifact', async ({ person, params }) => {
    checked('docByArtifact', params)
    return docs.docByArtifact(person.id)
  })
  pages.register('docAddVersion', async ({ person, params, now, stopped }) => docs.addVersion(person.id, checked('docAddVersion', params), now, stopped))
  pages.register('docRestoreVersion', async ({ person, params, now }) => {
    return docs.restoreVersion(person.id, checked('docRestoreVersion', params), now)
  })
  pages.register('docToWiki', async ({ person, params, now }) => {
    const result = await docs.toWiki(person.id, checked('docToWiki', params), now)
    if (result.changed) pages.tell({ type: 'wiki' })
    return result.value
  })
  pages.register('docMove', async ({ person, params, now }) => {
    const p = checked('docMove', params)
    return (await docs.move(person.id, p.id, p.folderId, p.name, now, { version: p.version, audience: p.audience })).value
  })
  pages.register('docRename', async ({ person, params, now }) => {
    const p = checked('docRename', params)
    return (await docs.rename(person.id, p.id, p.name, now)).value
  })
  pages.register('docTrash', async ({ person, params, now }) => (await docs.trash(person.id, checked('docTrash', params).id, now)).value)
  pages.register('docRestore', async ({ person, params, now }) => (await docs.restore(person.id, checked('docRestore', params).id, now)).value)
  pages.register('docPurge', async ({ person, params, now }) => void (await docs.purge(person.id, checked('docPurge', params).id, now)))
  pages.register('docText', async ({ person, params }) => {
    const p = checked('docText', params)
    return docs.text(person.id, p.id, p.version)
  })
  pages.register('docHistory', async ({ person, params }) => docs.history(person.id, checked('docHistory', params).id))
  pages.register('docSearch', async ({ person, params }) => {
    const p = checked('docSearch', params)
    return docs.search(person.id, p.q, p.folderId)
  })
  pages.register('docDecide', async ({ person, params, now }) => docs.decide(person.id, checked('docDecide', params), now))
  pages.register('docMakeOfficial', async ({ person, params, now }) => docs.makeOfficial(person.id, checked('docMakeOfficial', params), now))
  return docs
}

function checked<M extends (typeof DOCUMENT_METHODS)[number]>(method: M, params: unknown): Params<M> {
  const wrong = paramsError(method, params) ?? limitError(method, params)
  if (wrong) throw new Refusal(wrong)
  return (params ?? {}) as Params<M>
}

// ---------- the files ----------

const DOCUMENT = /^\/doc\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/([^/]+)$/
const INLINE_CSP = "sandbox; default-src 'none'; img-src 'self'; style-src 'unsafe-inline'; frame-ancestors 'self'"
const SAVE_CSP = "sandbox; default-src 'none'"

export const isDocumentPath = (path: string): boolean => DOCUMENT.test(path)

// A signed-in person's request for a file they see (isDocumentPath): shown (a picture, a PDF, text as plain text)
// or, with ?download and for Word and Excel, saved under its own name. `?v=1` selects the first revision. Anyone else, a
// name that isn't the file's, a missing or private revision or a person no longer here gets the same 404 as a file that isn't
// there. Nothing is cached and nothing is ever served as a page. `fail`: what to do with a database failure.
export function serveDocument(docs: Pick<PostgresDocuments, 'file'>, req: IncomingMessage, res: ServerResponse, url: URL, person: Person, still: () => boolean, fail: (error: unknown) => void): void {
  const notFound = (): void => void (!res.headersSent && res.writeHead(404, { ...BASE_HEADERS, 'cache-control': 'no-store' }).end())
  if (req.method !== 'GET' && req.method !== 'HEAD') return void res.writeHead(405, BASE_HEADERS).end()
  // Asked from another site (a link or a picture there): nothing, whatever the cookie says.
  if (req.headers['sec-fetch-site'] === 'cross-site') return notFound()
  const m = DOCUMENT.exec(url.pathname)
  const name = m ? decodedPath(m[2]!) : undefined
  const v = url.searchParams.get('v')
  if (!m || name === undefined || (v !== null && (!/^[1-9]\d{0,9}$/.test(v) || url.searchParams.getAll('v').length !== 1))) return notFound()
  docs.file(person.id, m[1]!, v === null ? undefined : Number(v)).then(
    (file) => {
      if (!still()) return void res.writeHead(401, BASE_HEADERS).end()
      if (!file || file.name !== name) return notFound()
      const as = servedDoc(file, url.searchParams.has('download'))
      res.writeHead(200, {
        ...BASE_HEADERS,
        'content-type': as.type,
        'content-length': String(file.data.length),
        'content-disposition': as.inline ? attachment(file.name).replace(/^attachment/, 'inline') : attachment(file.name),
        'content-security-policy': as.inline ? INLINE_CSP : SAVE_CSP,
        'cache-control': 'private, no-store',
        'cross-origin-resource-policy': 'same-origin'
      })
      res.end(req.method === 'HEAD' ? undefined : file.data)
    },
    (error: unknown) => {
      fail(error)
      if (!res.headersSent) res.writeHead(503, { ...BASE_HEADERS, 'retry-after': '5' }).end()
    }
  )
}
