// Chegada keeps recent arrivals for a day. PostgreSQL always starts in the sender's personal folder.
import { useRef, useState, type ReactNode } from 'react'
import { L } from '../../../../shared/lang'
import { docKind, type Doc, type DocsTree } from '../../../../shared/docs'
import { call } from '../../rpc'
import { onPostgres, serves } from '../../served'
import { navigate, toast, useStore } from '../../store'
import { message } from '../Invite'
import { ContextMenu, type MenuState } from '../Dialogs'
import { Modal } from '../Modal'
import { Toggle } from '../Pages'
import { Icon } from '../ui'
import { suggestedDestination, useDocMove } from './DocActions'
import { FileBadge, FolderPicker, Sending, menuAt } from './doc-ui'
import { ACCEPT, type useInboxUpload } from './upload'
import { folderOf, mayEdit, pathText } from './useDocs'

const DAY = 24 * 60 * 60 * 1000

type Arrivals = { pending: Doc[]; filed: Doc[]; kept: Doc[] }

export function ArrivalConsent({ name, service, decide }: { name: string; service: boolean; decide: ReturnType<typeof useInboxUpload>['decide'] }): ReactNode {
  const [ask, setAsk] = useState(false)
  const available = service && docKind(name) !== 'image'
  const cancel = (): void => decide('cancel')
  return (
    <Modal title={L('ui.docs.arrivalServer.title')} onClose={cancel}>
      <p className="modal__lead" style={{ overflowWrap: 'anywhere' }}><strong>{name}</strong></p>
      <p className="modal__lead">{L('ui.docs.arrivalServer.private')}</p>
      {available && (
        <>
          <p className="small modal__lead">{L('ui.docs.arrivalServer.disclosure')}</p>
          <div className="row">
            <Toggle on={ask} onChange={setAsk} label={L('ui.docs.arrivalServer.ask')} />
            <span>{L('ui.docs.arrivalServer.ask')}</span>
          </div>
        </>
      )}
      <footer className="modal__foot" style={{ flexWrap: 'wrap', justifyContent: 'flex-end' }}>
        <span className="grow" />
        <button className="btn btn--ghost btn--sm" autoFocus onClick={cancel}>{L('ui.docs.docUi.cancel')}</button>
        <button className="btn btn--primary btn--sm" onClick={() => decide(available && ask ? 'suggest' : 'private')}>
          {available && ask ? L('ui.docs.arrivalServer.saveAndAsk') : L('ui.docs.arrivalServer.save')}
        </button>
      </footer>
    </Modal>
  )
}

// My files that went through Chegada: waiting, put away in the last day, and the ones left in Só meus with a reason.
function arrivalsOf(tree: DocsTree, me: string): Arrivals {
  const now = Date.now()
  const mine = tree.docs.filter((d) => !d.trashedAt && d.filing?.by === me)
  const recent = (d: Doc): boolean => now - Math.max(d.filing!.at, d.updatedAt) < DAY
  const byNew = (a: Doc, b: Doc): number => b.updatedAt - a.updatedAt
  return {
    pending: mine.filter((d) => d.filing!.state === 'pending').sort(byNew),
    filed: mine.filter((d) => d.filing!.state === 'filed' && recent(d)).sort(byNew),
    // Still in my personal folder: once it is moved out, the question is answered.
    kept: mine.filter((d) => d.filing!.state === 'kept' && (onPostgres() || !!d.filing!.note) && recent(d) && folderOf(tree, d.folderId)?.privateTo === me).sort(byNew)
  }
}

export function DocArrivals({ tree, upload, dropping }: { tree: DocsTree; upload: ReturnType<typeof useInboxUpload>; dropping: boolean }): ReactNode {
  const me = useStore((s) => s.you)
  const input = useRef<HTMLInputElement>(null)
  const [moving, setMoving] = useState<{ doc: Doc; choose: boolean } | null>(null)
  const [busy, setBusy] = useState<string | null>(null)
  const [menu, setMenu] = useState<MenuState>(null)
  const [all, setAll] = useState(false)
  const pg = onPostgres()
  const move = useDocMove(tree, (path) => toast(L('ui.docs.docArrivals.keptInTheFolder', { pathText: path, hasPathText: !!path })))
  const { pending, filed, kept } = arrivalsOf(tree, me)
  // Three kept files show at most; the rest wait behind "Ver mais".
  const rows = [...filed.map((d) => ({ d, keep: false, suggested: undefined })), ...kept.map((d) => ({ d, keep: true, suggested: suggestedDestination(tree, d) }))]
  const shown = all ? rows : rows.slice(0, 3)
  const open = (d: Doc): void => navigate({ kind: 'documents', folder: d.folderId, doc: d.id })
  const undo = (d: Doc): void => {
    setBusy(d.id)
    call('docUnfile', { id: d.id, ...(pg ? { version: d.version } : {}) }).then(
      () => (toast(L('ui.docs.docArrivals.backInOnlyMine')), setBusy(null)),
      (e: unknown) => (toast(`${L('ui.docs.docArrivals.iCouldntUndoIt')} ${message(e)}`.trim()), setBusy(null))
    )
  }
  const pick = (): void => input.current?.click()

  return (
    <>
      <div
        className={`dc-arrival ${dropping ? 'is-over' : ''}`}
        role="button"
        tabIndex={0}
        aria-label={pg ? L('ui.docs.arrivalServer.choose') : L('ui.docs.docArrivals.arrivalsChooseFilesForTuca')}
        onClick={pick}
        onKeyDown={(e) => (e.key === 'Enter' || e.key === ' ') && (e.preventDefault(), pick())}
      >
        <span className="dc-arrival__ico">
          <Icon name="down" size={18} />
        </span>
        <span className="dc-arrival__text">
          <strong>{L('ui.docs.docArrivals.arrivals')}</strong>
          <span>{pg ? L('ui.docs.arrivalServer.drop') : L('ui.docs.docArrivals.dropAnyFileHereTucaReads')}</span>
        </span>
        <span className="btn btn--ghost btn--sm">{L('ui.docs.docArrivals.chooseFiles')}</span>
      </div>
      <input ref={input} type="file" multiple hidden accept={ACCEPT} onChange={(e) => (void upload.send([...(e.target.files ?? [])]), (e.target.value = ''))} />
      <Sending upload={upload} />

      {(pending.length > 0 || filed.length > 0 || kept.length > 0) && (
        <section className="dc-arrivals" aria-live="polite">
          {pending.length > 0 && (
            <>
              <h2 className="dc-eyebrow">{L('ui.docs.docArrivals.keeping')}</h2>
              {pending.map((d) => (
                <div key={d.id} className="dc-arr">
                  <span className="dc-spinner" />
                  <span className="dc-arr__name">{d.name}</span>
                  <span className="dc-arr__sub">{L('ui.docs.docArrivals.tucaIsReadingIt')}</span>
                </div>
              ))}
            </>
          )}
          {rows.length > 0 && (
            <>
              <h2 className="dc-eyebrow">{L('ui.docs.docArrivals.justKept')}</h2>
              {shown.map(({ d, keep, suggested }) =>
                keep ? (
                  <div key={d.id} className="dc-arr">
                    <FileBadge kind={d.kind} size={28} />
                    <span className="dc-arr__name" style={pg ? { whiteSpace: 'normal', overflowWrap: 'anywhere' } : undefined}>
                      {d.name}{pg ? <br /> : ': '}<em>{d.filing?.note}</em>
                      {suggested && <span className="small"><br />{L('ui.docs.arrivalServer.suggestedFolder', { path: pathText(tree, suggested) })}</span>}
                    </span>
                    <span className="dc-arr__acts">
                      {pg && <button className="btn btn--sm" onClick={() => open(d)}>{L('ui.docs.docArrivals.open')}</button>}
                      {serves('docMove') && (
                        <button className="btn btn--sm" onClick={() => setMoving({ doc: d, choose: true })}>
                          {L('ui.docs.docArrivals.chooseAFolder')}
                        </button>
                      )}
                    </span>
                  </div>
                ) : (
                  <div key={d.id} className="dc-arr">
                    <FileBadge kind={d.kind} size={28} />
                    <span className="dc-arr__name">
                      {d.name} <em>→ {pathText(tree, d.folderId)}</em>
                    </span>
                    <span className="dc-arr__acts">
                      <button className="btn btn--sm" onClick={() => open(d)}>
                        {L('ui.docs.docArrivals.open')}
                      </button>
                      {(!pg || mayEdit(tree, d.folderId)) && serves('docMove') && (
                        <button
                          className="icon-btn"
                          title={L('ui.docs.docArrivals.moreOptions')}
                          aria-label={L('ui.docs.docArrivals.moreOptions')}
                          disabled={busy === d.id}
                          onClick={(e) => {
                            const menu = menuAt(e, [
                              { label: L('ui.docs.docArrivals.move'), icon: 'folder', onClick: () => setMoving({ doc: d, choose: false }) },
                              ...(serves('docUnfile') ? [{ label: pg ? L('ui.docs.arrivalServer.takeBack') : L('ui.docs.docArrivals.takeBack'), onClick: () => undo(d) }] : [])
                            ])
                            if (pg && serves('docUnfile')) menu.head = { title: d.name, lines: [L('ui.docs.arrivalServer.undoLimit')] }
                            setMenu(menu)
                          }}
                        >
                          <Icon name="more" size={16} />
                        </button>
                      )}
                    </span>
                  </div>
                )
              )}
              {!all && rows.length > 3 && (
                <button className="text-btn" onClick={() => setAll(true)}>
                  {L('ui.docs.docArrivals.seeRowscountMore', { rowsCount: rows.length - 3 })}
                </button>
              )}
            </>
          )}
        </section>
      )}
      <ContextMenu menu={menu} onClose={() => setMenu(null)} />
      {moving && (
        <FolderPicker
          title={moving.choose ? L('ui.docs.docArrivals.whichFolderShouldItGoIn') : L('ui.docs.docArrivals.moveItWhere')}
          confirm={moving.choose ? L('ui.docs.docArrivals.keepHere') : L('ui.docs.docArrivals.moveHere')}
          current={moving.doc.folderId}
          suggest={moving.choose ? suggestedDestination(tree, moving.doc) : undefined}
          onPick={(folderId) => move.pick(moving.doc, folderId)}
          onClose={() => setMoving(null)}
        />
      )}
      {move.dialog}
    </>
  )
}
