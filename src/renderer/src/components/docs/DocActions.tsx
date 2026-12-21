// What a person does with one file: open, download, rename, move, send to the trash. The same menu in
// a folder's row and at the top of an open document; the windows it opens live here too.
import { useState, type ReactNode } from 'react'
import { L } from '../../../../shared/lang'
import { docUrl, type Doc } from '../../../../shared/docs'
import { call } from '../../rpc'
import { onPostgres, serves } from '../../served'
import { navigate, toast } from '../../store'
import { message } from '../Invite'
import { confirmDialog, type MenuItem } from '../Dialogs'
import { FolderPicker, NameDialog } from './doc-ui'
import { pathText, useDocs } from './useDocs'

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

export function useDocActions(onGone?: (doc: Doc) => void): { items: (doc: Doc, may: boolean, open?: () => void) => MenuItem[]; dialogs: ReactNode } {
  const { tree } = useDocs()
  const [renaming, setRenaming] = useState<Doc | null>(null)
  const [moving, setMoving] = useState<Doc | null>(null)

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
          initial={renaming.name.slice(0, renaming.name.length - extOf(renaming.name).length)}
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
          onPick={async (folderId) => {
            await call('docMove', { id: moving.id, folderId })
            toast(L('ui.docs.docActions.movedToTheFolder', { pathText: tree ? pathText(tree, folderId) : L('ui.docs.docActions.folder'), hasTree: !!tree, pathText2: tree ? pathText(tree, folderId) : undefined }))
          }}
          onClose={() => setMoving(null)}
        />
      )}
    </>
  )
  return { items, dialogs }
}
