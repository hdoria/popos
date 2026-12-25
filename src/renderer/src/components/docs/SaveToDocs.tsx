// From a file shown in chat to a copy kept in Documentos. Once kept, open it where it lives now.
import { useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { accessInWords, effectiveAccess } from '../../../../shared/doc-access'
import { acceptsDoc, type DocFolder, type DocsTree } from '../../../../shared/docs'
import { L, locale } from '../../../../shared/lang'
import type { Params } from '../../../../shared/rpc'
import { call } from '../../rpc'
import { onPostgres, serves } from '../../served'
import { navigate, toast, useStore, type Artifact, type State } from '../../store'
import { confirmDialog } from '../Dialogs'
import { Icon } from '../ui'
import { FolderPicker, suggestFolder } from './doc-ui'
import { folderOf, mayEdit, pathText, useDocs, useSavedArtifacts } from './useDocs'

// A parent or some agent grants can be hidden. Name the visible readers without claiming the list is complete.
export function copyAudience(tree: DocsTree, folder: DocFolder, { people, agents }: Pick<State, 'people' | 'agents'>): string {
  const { access, privateTo } = effectiveAccess(tree.folders, folder.id)
  if (privateTo) return L('ui.docs.docAccess.onlyYouCanSeeThisFolder')
  const list = new Intl.ListFormat(locale())
  const details: string[] = []
  if (access.everyone) {
    details.push(accessInWords(access, { people, agents }))
  } else {
    const names = list.format(people.filter((p) => Object.hasOwn(access.people, p.id)).map((p) => p.name))
    if (names) details.push(L('ui.saveAttachment.readers', { names }))
    if (access.allAgents) details.push(L('shared.docAccess.everyAgentReads'))
  }
  if (!access.allAgents) {
    const names = list.format(agents.filter((a) => Object.hasOwn(access.agents, a.id)).map((a) => a.name))
    if (names) details.push(L('ui.saveAttachment.agents', { names }))
  }
  if (details.length && !folder.access && folder.parentId) details.push(L('ui.docs.docFolder.comesFromTheFolderAbove'))
  return [details.join(' '), L('ui.saveAttachment.team')].filter(Boolean).join('\n\n')
}

export function SaveToDocs({ artifact }: { artifact: Artifact }): ReactNode {
  const visible = useStore((s) => !onPostgres() || s.conversations.some((c) => c.id === artifact.conversationId))
  if (!visible || !serves('docs', 'docSaveArtifact') || !acceptsDoc(artifact.name)) return null
  if (onPostgres() && artifact.agentId) return null // only a person's attachments
  return <KeepFile key={artifact.id} artifact={artifact} />
}

function KeepFile({ artifact }: { artifact: Artifact }): ReactNode {
  const saved = useSavedArtifacts()[artifact.id]
  const { tree } = useDocs()
  const context = useStore((s) => ({ agents: s.agents, people: s.people, you: s.you }))
  const [step, setStep] = useState<'picker' | 'confirm' | null>(null)
  const pg = onPostgres()
  const suggested = step && tree && suggestFolder(tree, context, artifact.agentId)
  const label = saved ? L('ui.saveAttachment.another') : L('ui.docs.saveToDocs.keepInDocuments')
  const open = L('ui.docs.saveToDocs.openInDocuments')

  const keep = async (folderId: string): Promise<void> => {
    if (saved?.folderId === folderId) return
    let current = tree
    const params: Params<'docSaveArtifact'> = { artifactId: artifact.id, folderId }
    if (pg) {
      // A folder created in the picker may not have arrived through the docs event yet.
      if (!current || !folderOf(current, folderId)) current = await call('docs')
      const folder = folderOf(current, folderId)
      if (!folder || !mayEdit(current, folderId) || (!folder.privateTo && !folder.audience)) throw new Error(L('ui.docs.documents.thatFileOrFolderIsntHere'))
      setStep('confirm')
      const accepted = await confirmDialog({
        title: L('ui.saveAttachment.confirm', { name: artifact.name, folder: pathText(current, folderId) }),
        body: [L('ui.saveAttachment.copy'), copyAudience(current, folder, context)].join('\n\n'),
        confirm: L('ui.docs.saveToDocs.keepInDocuments')
      })
      if (!accepted) return
      setStep('picker')
      params.consent = true
      params.audience = folder.audience
    }
    const doc = await call('docSaveArtifact', params)
    const where = current ? pathText(current, doc.folderId) : ''
    toast(where ? L('ui.docs.saveToDocs.keptInWhere', { where }) : L('ui.docs.saveToDocs.keptInDocuments'), { label: L('ui.docs.saveToDocs.open'), run: () => navigate({ kind: 'documents', folder: doc.folderId, doc: doc.id }) })
  }

  return (
    <>
      {saved && (
        <>
          {!pg && <span className="chip chip--ok dc-saved"><Icon name="check" size={12} /> {L('ui.docs.saveToDocs.kept')}</span>}
          <button className={pg ? 'btn btn--sm dc-saved' : 'btn btn--sm'} title={open} aria-label={open} onClick={() => navigate({ kind: 'documents', folder: saved.folderId, doc: saved.docId })}>
            <Icon name={pg ? 'check' : 'folder'} size={13} /> {open}
          </button>
        </>
      )}
      {(!saved || pg) && (
        <button className={saved ? 'btn btn--sm' : 'btn btn--sm btn--primary'} title={label} aria-label={label} aria-haspopup="dialog" onClick={() => setStep('picker')}>
          <Icon name={saved ? 'plus' : 'folder'} size={13} /> {label}
        </button>
      )}
      {/* Outside the card's clipping area, hidden while the app's confirmation is on top. */}
      {step && createPortal(
        <div hidden={step === 'confirm'}>
          <FolderPicker
            title={L('ui.docs.saveToDocs.keepInWhichFolder')}
            confirm={L('ui.docs.saveToDocs.keepHere')}
            current={saved?.folderId}
            suggest={suggested === saved?.folderId ? null : suggested}
            onPick={keep}
            onClose={() => setStep(null)}
          />
        </div>,
        document.body
      )}
    </>
  )
}
