// Skills (spec §18): recipes the agents follow, kept like pages to read. Agents
// propose; I approve, edit, and undo any change from the history.
import { L } from '../../../shared/lang'
import { MAX_SERVER_SKILL_BYTES } from '../../../shared/skills'
import { useEffect, useRef, useState, type ReactNode } from 'react'
import {
  archiveSkill,
  getState,
  importSkill,
  toast,
  loadReport,
  removeSkill,
  useStore,
  type Skill,
  type SkillInput,
  type SkillReport,
  reportAdmin
} from '../store'
import { onPostgres, serves } from '../served'
import { message } from './Invite'
import { Sheet } from './Pages'
import { AdminOnly } from './People'
import { confirmDialog } from './Dialogs'
import { Icon } from './ui'
import { Modal } from './Modal'
import { result, from, SkillPage } from './skills/SkillPage'
import { Who } from './skills/SkillPeople'
import { AddFromTerminal } from './skills/SkillImport'
import { Proposal } from './skills/SkillProposal'
import { SkillForm } from './skills/SkillForm'

type Place = { kind: 'list' } | { kind: 'skill'; id: string } | { kind: 'review' }
// A live update must not move the revision underneath an open editor.
type Draft = { input: SkillInput; expectedAt?: number }

// Skills are the admins': a member reads them (what the agents follow), changes nothing.
export function SkillsPage({ id }: { id?: string }): ReactNode {
  const admin = useStore(reportAdmin)
  if (!serves('saveSkill')) return null
  // Discard any draft, archived list and version history on loss of access.
  return <Skills key={admin ? 'manage' : 'read'} admin={admin} at={id} />
}

function Skills({ admin, at }: { admin: boolean; at: string | undefined }): ReactNode {
  const pg = onPostgres()
  const skills = useStore((s) => s.skills)
  const [place, setPlace] = useState<Place>(at === undefined ? { kind: 'list' } : { kind: 'skill', id: at })
  const [draft, setDraft] = useState<Draft | null>(null)
  const [adding, setAdding] = useState(false)
  const [showArchived, setShowArchived] = useState(false)
  const [stats, setStats] = useState<SkillReport[]>([])
  useEffect(() => {
    if (admin && !pg) void loadReport().then((r) => setStats(r.skills), () => {})
  }, [skills.length, admin, pg])

  const pending = admin && serves('decideSkill') ? skills.filter((k) => k.state === 'pending') : []
  const active = skills.filter((k) => k.state === 'active')
  const archived = skills.filter((k) => k.state === 'archived')
  const open = place.kind === 'skill' ? active.find((k) => k.id === place.id) : undefined
  const edit = (k: Skill): void => setDraft({
    input: { id: k.id, name: k.name, description: k.description, body: k.body, agents: k.agents, ...(!pg && k.source ? { source: k.source } : {}) },
    expectedAt: pg ? k.updatedAt : undefined
  })
  const toList = (): void => setPlace({ kind: 'list' })
  const picker = useRef<HTMLInputElement>(null)
  // A server import activates the recipe for everyone before its editor opens.
  const importFile = async (f: File): Promise<void> => {
    if (pg) {
      if (f.name !== 'SKILL.md' || !f.size || f.size > MAX_SERVER_SKILL_BYTES) return toast(L('shared.skills.markdownOnly'))
      const label = L('ui.skills.importMarkdown')
      const ok = await confirmDialog({ title: label, body: L('ui.skills.importEveryone') + '\n\n' + L('ui.skills.teamSharing'), confirm: label })
      if (!ok) return
    }
    const r = new FileReader()
    r.onerror = () => toast(L('ui.fileViewer.iCouldntOpenThisFile'))
    r.onload = () => {
      if (!reportAdmin(getState()) || !serves('importSkill')) return
      void importSkill(f.name, String(r.result).split(',')[1] ?? '').then(edit, (e: unknown) => toast(message(e)))
    }
    r.readAsDataURL(f)
  }
  const remove = async (k: Skill): Promise<void> => {
    const ok = await confirmDialog({
      title: L('ui.skills.deleteTheSkillName', { name: k.name }),
      body: L('ui.skills.itLeavesTheListAndNoAgent'),
      confirm: L('ui.skills.deleteName', { name: k.name }),
      danger: true
    })
    if (ok && reportAdmin(getState()) && serves('removeSkill')) removeSkill(k.id, pg ? k.updatedAt : undefined)
  }

  const form = draft && (
    <Modal usage="skill" title={draft.input.id ? L('ui.skills.editSkill') : L('ui.skills.newSkill')} variant="form" onClose={() => setDraft(null)}>
      <SkillForm
        key={draft.input.id ?? 'new'}
        draft={draft.input}
        expectedAt={draft.expectedAt}
        onChange={(input) => setDraft({ ...draft, input })}
        onClose={() => setDraft(null)}
      />
    </Modal>
  )

  if (open)
    return (
      <>
        <SkillPage skill={open} admin={admin} stat={stats.find((x) => x.skillId === open.id)} onBack={toList} onEdit={() => edit(open)} />
        {form}
      </>
    )

  if (place.kind === 'review' && pending.length > 0)
    return (
      <Sheet back={{ label: 'Skills', onClick: toList }} title={L('ui.skills.proposals')} lede={L('ui.skills.proposedByTheAgentsTheyre')}>
        {pending.map((k) => (
          <Proposal key={k.id} proposal={k} />
        ))}
      </Sheet>
    )

  return (
    <Sheet
      title="Skills"
      lede={L('ui.skills.reusableInstructionsForSpecific')}
      actions={
        admin && (
          <>
            {serves('importSkill') && (
              <>
                <input
                  ref={picker}
                  type="file"
                  accept={pg ? '.md' : '.skill,.zip,.md'}
                  hidden
                  onChange={(e) => {
                    const f = e.target.files?.[0]
                    e.target.value = ''
                    if (f) void importFile(f)
                  }}
                />
                <button className="text-btn" onClick={() => picker.current?.click()}>
                  {pg ? L('ui.skills.importMarkdown') : L('ui.skills.importSkill')}
                </button>
              </>
            )}
            {!pg && (
              <button className="text-btn" onClick={() => setAdding(true)}>
                {L('ui.skills.findExistingSkills')}
              </button>
            )}
            <button className="btn btn--primary btn--sm" onClick={() => setDraft({ input: { name: '', description: '', body: '', agents: [] } })}>
              <Icon name="plus" size={14} /> {L('ui.skills.newSkill')}
            </button>
          </>
        )
      }
    >
      {pg && <p className="hint">{L('ui.skills.teamSharing')}</p>}
      {!admin && !pg && <AdminOnly>{L('ui.skills.onlyAnAdminCreatesApproves')}</AdminOnly>}
      {admin && pending.length > 0 && (
        <div className="notice-line">
          <span>
            <b>{pending.length}</b> {pending.length === 1 ? L('ui.skills.proposalFromTheAgentsWaiting') : L('ui.skills.proposalsFromTheAgentsWaiting')}
          </span>
          <button onClick={() => setPlace({ kind: 'review' })}>{L('ui.skills.review')}</button>
        </div>
      )}

      {active.length === 0 ? (
        <div className="read-empty">
          <p>{L('ui.skills.noSkillsInUseYet')}</p>
          {!pg && <p>{L('ui.skills.createASkillImportOneFrom')}</p>}
        </div>
      ) : (
        <section className="read-group">
          <h2>{L('ui.skills.inUse')}</h2>
          {active.map((k) => (
            <button key={k.id} className="skill-line" onClick={() => setPlace({ kind: 'skill', id: k.id })}>
              <span className="skill-line__body">
                <strong>{k.name}</strong>
                <span className="skill-line__desc">{k.description}</span>
                <span className="skill-line__meta">
                  <Who ids={k.agents} />
                  {!pg && <> · {result(stats.find((x) => x.skillId === k.id))}</>} · {from(k)}
                </span>
              </span>
              <Icon name="chevron" size={14} />
            </button>
          ))}
        </section>
      )}

      {admin && archived.length > 0 && (
        <section className="read-group">
          <h2>
            <button onClick={() => setShowArchived(!showArchived)}>
              {L('ui.skills.archived')} ({archived.length}) {showArchived ? '▾' : '▸'}
            </button>
          </h2>
          {showArchived &&
            archived.map((k) => (
              <div key={k.id} className="skill-line skill-line--off">
                <span className="skill-line__body">
                  <strong>{k.name}</strong>
                  <span className="skill-line__desc">{k.description}</span>
                </span>
                {serves('archiveSkill') && (
                  <button className="text-btn" onClick={() => archiveSkill(k.id, false, pg ? k.updatedAt : undefined)}>
                    {L('ui.skills.reactivate')}
                  </button>
                )}
                {serves('removeSkill') && (
                  <button className="text-btn" onClick={() => void remove(k)}>
                    {L('ui.skills.delete')}
                  </button>
                )}
              </div>
            ))}
        </section>
      )}

      {adding && !pg && <AddFromTerminal onClose={() => setAdding(false)} />}
      {form}
    </Sheet>
  )
}
