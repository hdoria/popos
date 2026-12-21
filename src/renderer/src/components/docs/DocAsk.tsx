// Asking the documents: the box that also searches, the answer (with the files it came from) and the
// small panel at the bottom of an open file. The answer cites its files as numbered chips; a chip
// takes you to its file. Editing the text drops the answer; an error shows the sentence it came with.
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { L } from '../../../../shared/lang'
import type { Doc, DocAnswer, DocFolder, DocsTree } from '../../../../shared/docs'
import { useAgentAccess } from '../../postgres-agents'
import { call } from '../../rpc'
import { onPostgres, serves } from '../../served'
import { navigate, useStore } from '../../store'
import { message } from '../Invite'
import { Modal } from '../Modal'
import { Icon } from '../ui'
import { DocRow } from './doc-ui'
import { pathText } from './useDocs'

// Three words or a question mark: it reads like a question, so the button to ask shows up.
export const askable = (q: string): boolean => {
  const t = q.trim()
  return t.endsWith('?') || t.split(/\s+/).filter(Boolean).length >= 3
}

type AskState = { status: 'idle' } | { status: 'busy' } | { status: 'done'; answer: DocAnswer } | { status: 'error'; text: string }
const IDLE: AskState = { status: 'idle' }

export interface Asking {
  state: AskState
  available: boolean
  confirmation: ReactNode
  // True while the question is being read and while its answer shows: the file results below hide then.
  answering: boolean
  ask: (q: string) => void
  retry: () => void
  clear: () => void
}

// Only Documents offers confirmation. Leve's automatic search calls useAsk() without a scope.
type AskScope = 'all' | { folder: DocFolder; doc?: never } | { doc: Doc; folder?: never }
export function useAsk(scope?: AskScope): Asking {
  const { folder, doc } = scope && scope !== 'all' ? scope : {}
  const pg = onPostgres()
  const access = useAgentAccess()
  const rev = useStore((s) => s.docsRev)
  const you = useStore((s) => s.you)
  const eligible = !doc || (doc.trashedAt === null && doc.kind !== 'image' && doc.filing?.state !== 'pending' &&
    (doc.status === null || (doc.status === 'official' && doc.officialVersion === doc.version)))
  const available = serves('docAsk') && (!pg || (!!scope && eligible && access?.service === 'available'))
  const [state, setState] = useState<AskState>(IDLE)
  const [pending, setPending] = useState('')
  const seq = useRef(0)
  const last = useRef('')
  const send = (text: string): void => {
    setPending('')
    last.current = text
    const mine = ++seq.current
    setState({ status: 'busy' })
    call('docAsk', { q: text, ...(folder ? { folderId: folder.id } : {}), ...(doc ? { docId: doc.id } : {}), ...(pg ? { consent: true } : {}) }).then(
      (answer) => mine === seq.current && setState({ status: 'done', answer }),
      (e: unknown) => mine === seq.current && setState({ status: 'error', text: message(e) })
    )
  }
  const ask = (q: string): void => {
    const text = q.trim()
    if (!text || !available) return
    if (pg) setPending(text)
    else send(text)
  }
  const clear = (): void => {
    seq.current++
    setPending('')
    setState((s) => (s.status === 'idle' ? s : IDLE))
  }
  // Drop both consent and answers before painting a different set of files or permissions.
  useLayoutEffect(() => {
    if (pg) clear()
  }, [pg, you, access?.service, available, folder?.id, doc?.id])
  useLayoutEffect(() => {
    if (!pg) return
    seq.current++
    setPending('')
    setState(s => {
      if (s.status === 'busy') return { status: 'error', text: L('core.documentQuestions.changed') }
      return s.status === 'done' ? IDLE : s
    })
  }, [pg, rev, folder?.name, doc?.name, doc?.version])
  const confirmation = pending && available && pg && (
    <QuestionConsent
      question={pending}
      scope={doc ? L('ui.docs.docAsk.scopeFile', { name: doc.name }) : folder ? L('ui.docs.docAsk.scopeFolder', { name: folder.name }) : L('ui.docs.docAsk.scopeAll')}
      onCancel={() => setPending('')}
      onConfirm={() => send(pending)}
    />
  )
  const answering = state.status === 'busy' || state.status === 'done'
  return { state, available, confirmation, answering, ask, retry: () => ask(last.current), clear }
}

function QuestionConsent({ question, scope, onCancel, onConfirm }: { question: string; scope: string; onCancel: () => void; onConfirm: () => void }): ReactNode {
  return createPortal(
    <Modal title={L('ui.docs.docAsk.confirmTitle')} onClose={onCancel}>
      <p className="modal__lead" style={{ overflowWrap: 'anywhere' }}><strong>{question}</strong></p>
      <p className="modal__lead">{L('ui.docs.docAsk.disclosure')}</p>
      <p className="modal__lead" style={{ overflowWrap: 'anywhere' }}>{scope}</p>
      <p className="small modal__lead">{L('ui.docs.docAsk.latest')}</p>
      <footer className="modal__foot">
        <span className="grow" />
        <button className="btn btn--ghost btn--sm" autoFocus onClick={onCancel}>{L('ui.dialogs.cancel')}</button>
        <button className="btn btn--primary btn--sm" onClick={onConfirm}>{L('ui.docs.docAsk.send')}</button>
      </footer>
    </Modal>,
    document.body
  )
}

// ---------- the box ----------

export function SearchBox({ value, onChange, asking, placeholder, label, always }: { value: string; onChange: (v: string) => void; asking: Asking; placeholder: string; label: string; always?: boolean }): ReactNode {
  const canAsk = asking.available && value.trim().length >= (onPostgres() ? 3 : 1) && (always || askable(value))
  const busy = asking.state.status === 'busy'
  const onAsk = (): void => asking.ask(value)
  const field = useRef<HTMLInputElement>(null)
  return (
    <label className="dc-search">
      <Icon name="search" size={16} />
      <input
        ref={field}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        onKeyDown={(e) => {
          // Enter asks only when the text reads as a question; otherwise the live file results already answer it.
          if (e.key === 'Enter' && canAsk && !busy && !e.nativeEvent.isComposing) (e.preventDefault(), onAsk())
        }}
        placeholder={asking.available ? placeholder : L('ui.docs.docAsk.findFile')}
        aria-label={asking.available ? label : L('ui.docs.docAsk.findFile')}
        maxLength={300}
      />
      {value && (
        <button type="button" className="btn btn--ghost btn--sm" onClick={() => (onChange(''), field.current?.focus())}>
          {L('ui.docs.docAsk.clear')}
        </button>
      )}
      {canAsk && (
        <button type="button" className="btn btn--sm dc-ask-btn" disabled={busy} onClick={onAsk}>
          <Icon name="spark" size={13} /> {always ? L('ui.docs.docAsk.ask') : L('ui.docs.docAsk.askTheDocuments')}
        </button>
      )}
    </label>
  )
}

// ---------- the answer ----------

// The answer's paragraphs, each [n] as a small numbered chip. `onChip` undefined: the marks are dropped (no files to point to).
function AnswerText({ text, known, onChip }: { text: string; known: Set<number>; onChip?: (n: number) => void }): ReactNode {
  return (
    <>
      {text
        .split(/\n{2,}/)
        .filter((p) => p.trim())
        .map((p, i) => (
          <p key={i}>
            {p.split(/(\[\d+\])/).map((part, j) => {
              const n = /^\[(\d+)\]$/.exec(part)?.[1]
              if (n === undefined) return part
              if (!onChip || !known.has(Number(n))) return null
              return (
                <button key={j} className="dc-cite" title={L('ui.docs.docAsk.seeFileN', { n })} aria-label={L('ui.docs.docAsk.seeFileN', { n })} onClick={() => onChip(Number(n))}>
                  {n}
                </button>
              )
            })}
          </p>
        ))}
    </>
  )
}

export function AskAnswer({ asking, tree, withFiles = true }: { asking: Asking; tree?: DocsTree; withFiles?: boolean }): ReactNode {
  const [lit, setLit] = useState<number | null>(null)
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  useEffect(() => () => clearTimeout(timer.current), [])
  const { state } = asking
  if (asking.confirmation) return asking.confirmation
  if (state.status === 'idle') return null
  if (state.status === 'busy')
    return (
      <div className="dc-reading" role="status">
        <span className="dc-spinner" />
        <span>{L('ui.docs.docAsk.readingTheFiles')}</span>
      </div>
    )
  if (state.status === 'error')
    return (
      <>
        <p className="note note--error" role="alert">
          {state.text}
        </p>
        <button className="btn btn--sm btn--ghost" onClick={asking.retry}>
          {L('ui.docs.docAsk.tryAgain')}
        </button>
      </>
    )
  const { answer } = state
  if (!answer.found)
    return (
      <div className="dc-answer is-muted" role="status">
        <AnswerText text={answer.answer} known={new Set()} />
      </div>
    )
  const sources = withFiles ? answer.sources : []
  const files = new Set(sources.map((s) => s.doc.id)).size
  const goTo = (n: number): void => {
    document.getElementById(`dc-src-${n}`)?.scrollIntoView({ block: 'center', behavior: 'smooth' })
    setLit(n)
    clearTimeout(timer.current)
    timer.current = setTimeout(() => setLit((x) => (x === n ? null : x)), 1800)
  }
  const open = (d: Doc): void => navigate({ kind: 'documents', folder: d.folderId, doc: d.id })
  return (
    <>
      <div className="dc-answer" role="status">
        <div className="dc-answer__q">{L('ui.docs.docAsk.answer')}</div>
        <AnswerText text={answer.answer} known={new Set(sources.map((s) => s.n))} {...(sources.length ? { onChip: goTo } : {})} />
      </div>
      {sources.length > 0 && (
        <>
          <h2 className="dc-eyebrow">{files === 1 ? L('ui.docs.docAsk.iTookTheAnswerFromThisFile') : L('ui.docs.docAsk.iTookTheAnswerFromTheseFiles', { files })}</h2>
          <div className="dc-list">
            {sources.map((s) => (
              <div key={s.n} id={`dc-src-${s.n}`} className={`dc-src ${lit === s.n ? 'is-lit' : ''}`}>
                <span className="dc-src__n">{s.n}</span>
                <DocRow doc={s.doc} snippet={s.snippet} {...(tree ? { folderPath: pathText(tree, s.doc.folderId) } : {})} onOpen={() => open(s.doc)} />
              </div>
            ))}
          </div>
        </>
      )}
    </>
  )
}

// ---------- at the bottom of an open file ----------

export function DocAskPanel({ doc }: { doc: Doc }): ReactNode {
  const [q, setQ] = useState('')
  const asking = useAsk({ doc })
  if (!asking.available) return null
  return (
    <section className="dc-askdoc">
      <h2 className="dc-eyebrow">{L('ui.docs.docAsk.askThisDocument')}</h2>
      <AskAnswer asking={asking} withFiles={false} />
      <SearchBox
        value={q}
        onChange={(v) => (setQ(v), asking.clear())}
        asking={asking}
        placeholder={L('ui.docs.docAsk.eGWhatIsTheDeadlineHowMuch')}
        label={L('ui.docs.docAsk.askThisDocument')}
        always
      />
    </section>
  )
}
