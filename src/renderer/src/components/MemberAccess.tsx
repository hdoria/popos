// PostgreSQL scopes use individual grants. A closed channel has its own membership list.
import { useState, type ReactNode } from 'react'
import { cleanAccess, EVERYTHING } from '../../../shared/access'
import { L } from '../../../shared/lang'
import { isReleased, type Person, type PersonAccess } from '../../../shared/types'
import { call } from '../rpc'
import { toast, useStore } from '../store'
import { TeamAdds } from './AccessOrigins'
import { message } from './Invite'
import { flipColleague, flipGroup, openGroups, sameAccess, tidyAccess } from './leve/team/people-data'
import { Modal } from './Modal'

const NONE: PersonAccess = { mode: 'picked', agents: [], channels: [], sectors: [] }

// Both the new selection and the version the editor saw cover only editable grants. The server preserves
// unavailable grants under its lock. Never silently drop a choice which disappeared while editing.
export function useMemberAccess(initial: PersonAccess = NONE) {
  const agents = useStore((s) => s.agents.filter(isReleased))
  const channels = useStore((s) => openGroups(s.conversations))
  const visible = (a: PersonAccess): PersonAccess =>
    a.mode === 'all' ? EVERYTHING : cleanAccess({ ...a, mode: 'picked', sectors: [] }, agents.map((x) => x.id), channels.map((x) => x.id))
  const [wasAccess] = useState(() => visible(initial))
  const [draft, setDraft] = useState(wasAccess)
  const access = tidyAccess(draft)
  const stale = !sameAccess(wasAccess, visible(initial)) || !sameAccess(access, visible(access))
  return { agents, channels, wasAccess, access, draft, setDraft, stale }
}

// `teamed`: teams will give something besides this selection.
export function MemberAccessFields({ scope, busy, teamed = false }: { scope: ReturnType<typeof useMemberAccess>; busy: boolean; teamed?: boolean }): ReactNode {
  const { agents, channels, draft, setDraft, stale } = scope
  const choices = (kind: 'agents' | 'channels', title: string, empty: string): ReactNode => {
    const list = kind === 'agents' ? agents : channels
    const toggle = kind === 'agents' ? flipColleague : flipGroup
    return (
      <div className="field" role="group" aria-label={title}>
        <span className="field__label">{title}</span>
        {list.length === 0 ? <span className="hint">{empty}</span> : (
          <div className="people-roles__picks">
            {list.map(({ id, name }) => (
              <label className="check" key={id}>
                <input type="checkbox" checked={draft[kind].includes(id)} disabled={busy} onChange={() => setDraft(toggle(draft, id))} />
                <span style={{ overflowWrap: 'anywhere' }}>{kind === 'channels' ? '#' : ''}{name}</span>
              </label>
            ))}
          </div>
        )}
      </div>
    )
  }
  return (
    <>
      <label className="field">
        <span className="field__label">{L('ui.personAccess.whatTheySee')}</span>
        <select disabled={busy} value={draft.mode} onChange={(e) => setDraft({ ...draft, mode: e.target.value === 'all' ? 'all' : 'picked' })}>
          <option value="picked">{L('ui.personAccess.onlyWhatIPick')}</option>
          <option value="all">{L('ui.peopleRoles.allOpen')}</option>
        </select>
        <span className="hint">{L('ui.peopleRoles.closedChannels')}</span>
      </label>
      {draft.mode === 'picked' && (
        <>
          {choices('channels', L('ui.personAccess.channels'), L('ui.personAccess.thereAreNoChannelsYet'))}
          {choices('agents', L('ui.people.agents'), L('ui.personAccess.noAgentsYetBuildTheTeamTo'))}
          {!draft.agents.length && !draft.channels.length && !teamed && <p className="small modal__lead">{L('ui.peopleRoles.noGrants')}</p>}
        </>
      )}
      {stale && <p className="note note--error" role="alert">{L('ui.peopleRoles.scopeChanged')}</p>}
    </>
  )
}

// Keep the dialog inside the action so it disappears with the permission, including while it is rechecked.
export function MemberAccessButton({ person }: { person: Person }): ReactNode {
  const [editing, setEditing] = useState(false)
  return (
    <>
      <button className="btn btn--sm" onClick={() => setEditing(true)}>{L('ui.people.editAccess')}</button>
      {editing && <MemberAccessDialog person={person} onClose={() => setEditing(false)} />}
    </>
  )
}

export function MemberAccessDialog({ person, onClose }: { person: Person; onClose: () => void }): ReactNode {
  const scope = useMemberAccess(person.access ?? EVERYTHING)
  const { access, wasAccess, stale } = scope
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const disabled = busy || stale || sameAccess(access, wasAccess)
  const save = (): void => {
    if (disabled) return
    setBusy(true)
    setError('')
    void call('setPersonAccess', { id: person.id, wasAccess, access }).then(
      () => (toast(L('ui.personAccess.nameSAccessSaved', { name: person.name })), onClose()),
      (e: unknown) => (setError(message(e)), setBusy(false))
    )
  }
  return (
    <Modal title={L('ui.personAccess.whatNameSees', { name: person.name })} className="access-dialog" onClose={onClose}>
      <MemberAccessFields scope={scope} busy={busy} />
      {scope.draft.mode === 'picked' && <TeamAdds personId={person.id} />}
      {error && <p role="alert" className="note note--error">{error}</p>}
      <footer className="modal__foot">
        <span className="grow" />
        <button className="btn btn--ghost btn--sm" onClick={onClose}>{L('ui.invite.cancel')}</button>
        <button className="btn btn--primary btn--sm" disabled={disabled} onClick={save}>{L('ui.people.save')}</button>
      </footer>
    </Modal>
  )
}
