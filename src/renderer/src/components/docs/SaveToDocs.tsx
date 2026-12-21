// From a file shown in chat to a copy kept in Documentos. Once kept, open it where it lives now.
import { useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { acceptsDoc } from '../../../../shared/docs'
import { L } from '../../../../shared/lang'
import type { Params } from '../../../../shared/rpc'
import { call } from '../../rpc'
import { onPostgres, serves } from '../../served'
import { navigate, toast, useStore, type Artifact } from '../../store'
import { confirmDialog } from '../Dialogs'
import { Icon } from '../ui'
import { FolderPicker, suggestFolder } from './doc-ui'
import { folderOf, mayEdit, pathText, useDocs, useSavedArtifacts } from './useDocs'

export function SaveToDocs({ artifact }: { artifact: Artifact }): ReactNode {
  const visible = useStore((s) => !onPostgres() || s.conversations.some((c) => c.id === artifact.conversationId))
  if (!visible || !serves('docs', 'docSaveArtifact') || !acceptsDoc(artifact.name)) return null
  if (onPostgres() && artifact.agentId) return null // only a person's attachments
  return <KeepFile key={artifact.id} artifact={artifact} />
}

function KeepFile({ artifact }: { artifact: Artifact }): ReactNode {
  const saved = useSavedArtifacts()[artifact.id]
  const { tree } = useDocs()
  const agents = useStore((s) => s.agents)
  const you = useStore((s) => s.you)
  const [step, setStep] = useState<'picker' | 'confirm' | null>(null)

  const keep = async (folderId: string): Promise<void> => {
    let current = tree
    const params: Params<'docSaveArtifact'> = { artifactId: artifact.id, folderId }
    if (onPostgres()) {
      // A folder created in the picker may not have arrived through the docs event yet.
      if (!current || !folderOf(current, folderId)) current = await call('docs')
      const folder = folderOf(current, folderId)
      if (!folder || !mayEdit(current, folderId) || (!folder.privateTo && !folder.audience)) throw new Error(L('ui.docs.documents.thatFileOrFolderIsntHere'))
      setStep('confirm')
      const accepted = await confirmDialog({
        title: L('ui.saveAttachment.confirm', { name: artifact.name, folder: pathText(current, folderId) }),
        body: L('ui.saveAttachment.copy'),
        confirm: L('ui.docs.saveToDocs.keepInDocuments')
      })
      if (!accepted) return
      setStep('picker')
      params.consent = true
      params.audience = folder.audience
    }
    const doc = await call('docSaveArtifact', params)
    // A visible copy may already exist in another folder.
    const where = current ? pathText(current, doc.folderId) : ''
    toast(where ? L('ui.docs.saveToDocs.keptInWhere', { where }) : L('ui.docs.saveToDocs.keptInDocuments'), { label: L('ui.docs.saveToDocs.open'), run: () => navigate({ kind: 'documents', folder: doc.folderId, doc: doc.id }) })
  }

  if (saved)
    return (
      <>
        <span className="chip chip--ok dc-saved">
          <Icon name="check" size={12} /> {L('ui.docs.saveToDocs.kept')}
        </span>
        <button className="btn btn--sm" onClick={() => navigate({ kind: 'documents', folder: saved.folderId, doc: saved.docId })}>
          {L('ui.docs.saveToDocs.openInDocuments')}
        </button>
      </>
    )
  return (
    <>
      <button className="btn btn--sm btn--primary" title={L('ui.docs.saveToDocs.keepInDocuments')} aria-label={L('ui.docs.saveToDocs.keepInDocuments')} aria-haspopup="dialog" onClick={() => setStep('picker')}>
        <Icon name="folder" size={13} /> {L('ui.docs.saveToDocs.keepInDocuments')}
      </button>
      {/* Outside the card's clipping area, hidden while the app's confirmation is on top. */}
      {step && createPortal(
        <div hidden={step === 'confirm'}>
          <FolderPicker
            title={L('ui.docs.saveToDocs.keepInWhichFolder')}
            confirm={L('ui.docs.saveToDocs.keepHere')}
            suggest={tree ? suggestFolder(tree, { agents, you }, artifact.agentId) : null}
            onPick={keep}
            onClose={() => setStep(null)}
          />
        </div>,
        document.body
      )}
    </>
  )
}
