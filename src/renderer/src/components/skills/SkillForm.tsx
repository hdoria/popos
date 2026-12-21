import { L } from '../../../../shared/lang'
import { useState, type ReactNode } from 'react'
import { saveSkill, type SkillInput } from '../../store'
import { onPostgres, serves } from '../../served'
import { RECOMMENDED_SKILL_BODY_LENGTH, skillLengthNote } from '../../../../shared/skills'
import { Card, Field } from '../Pages'
import { message } from '../Invite'
import { AgentPicker } from './SkillPeople'

export function SkillForm({ draft, expectedAt, onChange, onClose }: { draft: SkillInput; expectedAt?: number; onChange: (d: SkillInput) => void; onClose: () => void }): ReactNode {
  const pg = onPostgres()
  const [error, setError] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  const set = (patch: Partial<SkillInput>): void => onChange({ ...draft, ...patch })
  const save = (): void => {
    setError(null)
    setSaving(true)
    saveSkill(draft, expectedAt).then(onClose, (e: unknown) => {
      setSaving(false)
      setError(message(e))
    })
  }
  return (
    <div className="agent-form">
      <Card title={draft.id ? L('ui.skills.skillForm.editName', { name: draft.name }) : L('ui.skills.skillForm.newSkill')}>
        <div className="grid2">
          <Field label={L('ui.skills.skillForm.name')} hint={L('ui.skills.skillForm.shortBecomesSomethingLike')}>
            <input autoFocus value={draft.name} placeholder={L('ui.skills.skillForm.coreTests')} onChange={(e) => set({ name: e.target.value })} />
          </Field>
          <Field label={L('ui.skills.skillForm.whenToUse')} hint={pg ? undefined : L('ui.skills.skillForm.oneSentenceItGoesInEvery')}>
            <input value={draft.description} placeholder={L('ui.skills.skillForm.whenRunningOrFixingTheCore')} onChange={(e) => set({ description: e.target.value })} />
          </Field>
        </div>
        {draft.source ? (
          <p className="hint">
            {L('ui.skills.skillForm.linkedTo')} <span className="mono">{draft.source}</span>: {L('ui.skills.skillForm.recipeChangesThereAndAgents')}
          </p>
        ) : (
          <>
            <Field label={L('ui.skills.skillForm.instructions')} hint={L('ui.skills.skillForm.stepsInMarkdownExactCommands')}>
              <textarea rows={10} className="mono" value={draft.body} onChange={(e) => set({ body: e.target.value })} />
            </Field>
            {draft.body.length > RECOMMENDED_SKILL_BODY_LENGTH && <p className="hint hint--warn" role="status">{skillLengthNote(draft.body.length)}</p>}
          </>
        )}
        <Field group label={L('ui.skills.skillForm.assignedAgents')} hint={pg ? L('ui.skills.teamSharing') : undefined}>
          <AgentPicker value={draft.agents} onChange={(agents) => set({ agents })} />
        </Field>
        <div className="row row--between">
          <span className="hint">{draft.id && serves('skillVersions', 'restoreSkill') ? L('ui.skills.skillForm.currentVersionStaysInHistory') : ''}</span>
          <div className="row">
            {error && <span className="field__error" role="alert">{error}</span>}
            <button className="btn btn--sm btn--ghost" onClick={onClose}>
              {L('ui.skills.skillForm.cancel')}
            </button>
            <button className="btn btn--sm btn--primary" disabled={saving || (!draft.source && (!draft.name.trim() || !draft.description.trim() || !draft.body.trim()))} onClick={save}>
              {draft.id ? L('ui.skills.skillForm.save') : L('ui.skills.skillForm.createSkill')}
            </button>
          </div>
        </div>
      </Card>
    </div>
  )
}
