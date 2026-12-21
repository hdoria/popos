// What a person does with one file: open, download, rename, move, send to the trash. The same menu in
// a folder's row and at the top of an open document; the windows it opens live here too.
import { useState, type ReactNode } from 'react'
import { L } from '../../../../shared/lang'
import { docUrl, type Doc, type DocsTree } from '../../../../shared/docs'
import type { Params } from '../../../../shared/rpc'
import { call } from '../../rpc'
import { onPostgres, serves } from '../../served'
import { getState, navigate, toast } from '../../store'
import { message } from '../Invite'
import { confirmDialog, type MenuItem } from '../Dialogs'
import { Modal } from '../Modal'
import { FolderPicker, NameDialog } from './doc-ui'
import { copyAudience } from './SaveToDocs'
import { folderOf, mayEdit, pathText, useDocs } from './useDocs'

// Down to the computer. (The file itself is served at docUrl; the browser or the app saves it.)
export function downloadDoc(doc: Pick<Doc, 'id' | 'name'>, version?: number): void {
  const a = document.createElement('a')
  a.href = docUrl(doc, version)
  a.download = doc.name
  a.click()
  toast(L('ui.docs.docActions.downloadingName', { name: doc.name }))
}

type WikiFile = Pick<Doc, 'id' | 'name' | 'status' | 'version'>

// PostgreSQL makes an independent team copy. A folder move or revocation will not recall it.
export async function sendToWiki(files: WikiFile[], forAll: boolean): Promise<void> {
  if (!forAll) return toast(L('ui.docs.docActions.onlyADocumentTheWholeTeam'))
  const ready = files.filter((file) => file.status !== 'review' && file.status !== 'draft')
  if (ready.length < files.length) toast(L('ui.docs.docActions.thisDocumentIsStillWaiting'))
  if (!ready.length) return
  if (onPostgres()) {
    const label = L('ui.docs.docActions.sendToTheWiki')
    if (!await confirmDialog({ title: label, body: L('ui.docs.docActions.wikiCopy'), confirm: label })) return
  }
  for (const file of ready) await sendFile(file)
}

function sendFile(doc: WikiFile): Promise<void> {
  return call('docToWiki', { id: doc.id, ...(onPostgres() ? { version: doc.version } : {}) }).then(
    () => toast(onPostgres() ? L('ui.docs.docActions.wikiSourceAdded', { name: doc.name }) : L('ui.docs.docActions.curatorIsReadingNameAndWill', { name: doc.name }), { label: L('ui.docs.docActions.openTheWiki'), run: () => navigate({ kind: 'wiki' }) }),
    (e: unknown) => toast(`${L('ui.docs.docActions.iCouldntSendItToTheWiki')} ${message(e)}`.trim())
  )
}

const extOf = (name: string): string => (name.lastIndexOf('.') > 0 ? name.slice(name.lastIndexOf('.')) : '')
const baseOf = (name: string): string => name.slice(0, name.length - extOf(name).length)

export function suggestedDestination(tree: DocsTree | null, doc: Doc): string | undefined {
  const id = doc.filing?.suggestedFolderId
  if (!onPostgres() || !tree || !id || !mayEdit(tree, id)) return
  const folder = folderOf(tree, id)
  if (folder && !folder.privateTo && folder.audience) return id
}

type Move = { doc: Doc; params: Params<'docMove'>; path: string; readers?: string }

// Both Chegada and the file menu submit the version and audience that the person reviewed.
export function useDocMove(tree: DocsTree | null, onMoved: (path: string) => void) {
  const [review, setReview] = useState<Move | null>(null)
  const submit = async (move: Move, name?: string): Promise<void> => {
    await call('docMove', { ...move.params, ...(name ? { name } : {}) })
    onMoved(move.path)
    setReview(null)
  }
  const pick = async (doc: Doc, folderId: string): Promise<void> => {
    const params: Params<'docMove'> = { id: doc.id, folderId }
    if (!onPostgres()) return submit({ doc, params, path: tree ? pathText(tree, folderId) : '' })
    // A folder just created in the picker may not yet be in the page's tree.
    const current = tree && folderOf(tree, folderId) ? tree : await call('docs')
    const from = folderOf(current, doc.folderId)
    const into = folderOf(current, folderId)
    if (!from || !into || !mayEdit(current, folderId) || (!into.privateTo && !into.audience)) throw new Error(L('ui.docs.documents.thatFileOrFolderIsntHere'))
    params.version = doc.version
    params.audience = into.audience
    const move: Move = { doc, params, path: pathText(current, folderId) }
    if (from.privateTo && !into.privateTo) move.readers = copyAudience(current, into, getState())
    if (move.readers || doc.filing?.suggestedName) return setReview(move)
    await submit(move)
  }
  return { pick, dialog: review && <MoveReview move={review} onSubmit={submit} onClose={() => setReview(null)} /> }
}

function MoveReview({ move, onSubmit, onClose }: { move: Move; onSubmit: (move: Move, name?: string) => Promise<void>; onClose: () => void }): ReactNode {
  const { doc, path, readers } = move
  const suggested = doc.filing?.suggestedName
  const ext = extOf(doc.name)
  const [name, setName] = useState(baseOf(doc.name))
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const submit = (): void => {
    if (busy) return
    const base = name.trim()
    const next = base.toLowerCase().endsWith(ext.toLowerCase()) ? base : base + ext
    setBusy(true)
    onSubmit(move, suggested && base !== baseOf(doc.name) ? next : undefined).catch((e: unknown) => (setError(message(e)), setBusy(false)))
  }
  return (
    <Modal title={L('ui.docs.arrivalServer.review')} onClose={() => !busy && onClose()}>
      <p className="modal__lead" style={{ overflowWrap: 'anywhere' }}>{L('ui.docs.arrivalServer.destination', { name: doc.name, path })}</p>
      {readers && (
        <>
          <p className="modal__lead">{L('ui.docs.arrivalServer.share')}</p>
          <p className="small modal__lead" style={{ whiteSpace: 'pre-line', overflowWrap: 'anywhere' }}>{readers}</p>
        </>
      )}
      {suggested && (
        <>
          <label className="field">
            <span className="small">{L('ui.docs.docActions.newName')} ({ext})</span>
            <input value={name} maxLength={200} disabled={busy} onChange={(e) => setName(e.target.value)} />
          </label>
          <button className="text-btn" style={{ overflowWrap: 'anywhere' }} disabled={busy} onClick={() => setName(baseOf(suggested))}>
            {L('ui.docs.arrivalServer.useName', { name: suggested })}
          </button>
        </>
      )}
      {error && <p role="alert" className="note note--error">{error}</p>}
      <footer className="modal__foot">
        <span className="grow" />
        <button className="btn btn--ghost btn--sm" autoFocus disabled={busy} onClick={onClose}>{L('ui.docs.docUi.cancel')}</button>
        <button className="btn btn--primary btn--sm" disabled={busy || (!!suggested && !name.trim())} onClick={submit}>
          {readers ? L('ui.docs.arrivalServer.moveAndShare') : L('ui.docs.docArrivals.move')}
        </button>
      </footer>
    </Modal>
  )
}

export function useDocActions(onGone?: (doc: Doc) => void): { items: (doc: Doc, may: boolean, open?: () => void) => MenuItem[]; dialogs: ReactNode } {
  const { tree } = useDocs()
  const [renaming, setRenaming] = useState<Doc | null>(null)
  const [moving, setMoving] = useState<Doc | null>(null)
  const move = useDocMove(tree, (path) => toast(L('ui.docs.docActions.movedToTheFolder', { pathText: path || L('ui.docs.docActions.folder'), hasTree: !!tree, pathText2: path || undefined })))

  const trash = (doc: Doc): void => {
    call('docTrash', { id: doc.id }).then(
      () => {
        toast(L('ui.docs.docActions.nameWentToTheTrash', { name: doc.name }), {
          label: L('ui.docs.docActions.undo'),
          run: () =>
            void call('docRestore', { id: doc.id }).then(
              () => toast(L('ui.docs.docActions.fileBack')),
              (e: unknown) => toast(`${L('ui.docs.docActions.iCouldntBringItBack')} ${message(e)}`.trim())
            )
        })
        onGone?.(doc)
      },
      (e: unknown) => toast(`${L('ui.docs.docActions.iCouldntSendItToTheTrash')} ${message(e)}`.trim())
    )
  }

  const items = (doc: Doc, may: boolean, open?: () => void): MenuItem[] => [
    ...(open ? ([{ label: L('ui.docs.docActions.open'), icon: 'eye', onClick: open }] as MenuItem[]) : []),
    { label: L('ui.docs.docActions.download'), icon: 'down', onClick: () => downloadDoc(doc) },
    ...(doc.trashedAt || !serves('docToWiki') || (onPostgres() && (!may || !tree?.forAll.includes(doc.folderId))) ? [] : ([{ label: L('ui.docs.docActions.sendToTheWiki'), icon: 'book', onClick: () => void sendToWiki([doc], !!tree?.forAll.includes(doc.folderId)) }] as MenuItem[])),
    ...(may
      ? ([
          { label: L('ui.docs.docActions.rename'), icon: 'edit', onClick: () => setRenaming(doc) },
          { label: L('ui.docs.docActions.moveToAnotherFolder'), icon: 'folder', onClick: () => setMoving(doc) },
          'separator',
          { label: L('ui.docs.docActions.sendToTheTrash'), icon: 'trash', danger: true, onClick: () => trash(doc) }
        ] as MenuItem[])
      : [])
  ]

  const dialogs = (
    <>
      {renaming && (
        <NameDialog
          title={L('ui.docs.docActions.renameFile')}
          label={L('ui.docs.docActions.newName')}
          initial={baseOf(renaming.name)}
          confirm={L('ui.docs.docActions.rename')}
          onSubmit={async (name) => {
            const ext = extOf(renaming.name)
            await call('docRename', { id: renaming.id, name: ext && name.toLowerCase().endsWith(ext.toLowerCase()) ? name : name + ext })
            toast(L('ui.docs.docActions.renamed'))
          }}
          onClose={() => setRenaming(null)}
        />
      )}
      {moving && (
        <FolderPicker
          title={L('ui.docs.docActions.moveName', { name: moving.name })}
          confirm={L('ui.docs.docActions.moveHere')}
          current={moving.folderId}
          suggest={suggestedDestination(tree, moving)}
          onPick={(folderId) => move.pick(moving, folderId)}
          onClose={() => setMoving(null)}
        />
      )}
      {move.dialog}
    </>
  )
  return { items, dialogs }
}
