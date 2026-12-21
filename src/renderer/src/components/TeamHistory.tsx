// The read-only part of People and roles. Names come only from the people this reader sees now and
// the last 30 days of departures. Neither old ids nor raw audit details stand in for a missing name.
import { useEffect, useRef, useState, type ReactNode } from 'react'
import { ACTIVITY_PAGE_SIZE } from '../../../shared/administration'
import { L, locale } from '../../../shared/lang'
import type { PersonView } from '../../../shared/people-view'
import type { Result } from '../../../shared/rpc'
import type { ActivityEntry } from '../../../shared/types'
import { productName } from '../brand'
import { call } from '../rpc'
import { serves } from '../served'
import { roleLabel, useStore } from '../store'
import { Card } from './Pages'

function When({ at }: { at: number }): ReactNode {
  const date = new Date(at)
  return (
    <time className="muted small" dateTime={date.toISOString()}>
      {date.toLocaleString(locale(), { dateStyle: 'medium', timeStyle: 'short' })}
    </time>
  )
}

function Status({ busy }: { busy: boolean }): ReactNode {
  return <p role="status" className="muted small">{busy ? L('ui.account.loading') : L('ui.people.nothingHereYet')}</p>
}

function change(e: ActivityEntry, names: Map<string, string>): string {
  const who = (e.target && names.get(e.target)) || L('ui.people.someone')
  const base = e.kind === 'person.role' ? e.detail?.to : e.detail?.role
  const role = base === 'admin' || base === 'member' ? roleLabel(base).toLowerCase() : undefined
  switch (e.kind) {
    case 'person.joined':
      return role ? L('ui.people.joinedAsRole', { role }) : L('ui.leve.team.sharedData.joinedTucano')
    case 'person.removed':
      return L('ui.people.removedNamed', { named: who })
    case 'person.renamed':
      return L('ui.teamHistory.renamed', { who })
    case 'person.role':
      return role ? L('ui.people.changedWhoSRoleToRole', { who, role }) : L('ui.teamHistory.updated')
    case 'person.roles':
      return L('ui.teamHistory.changedRoles', { who })
    case 'role.created':
      return L('ui.teamHistory.createdRole')
    case 'role.updated':
      return L('ui.teamHistory.changedRole')
    case 'role.deleted':
      return L('ui.teamHistory.deletedRole')
    case 'members.permissions':
      return L('ui.teamHistory.defaults')
    case 'invite.created':
      return role ? L('ui.people.createdARoleInvite', { role }) : L('ui.teamHistory.updated')
    case 'invite.revoked':
      return L('ui.people.revokedAnInvite')
    case 'invite.renewed':
      return L('ui.teamHistory.renewed')
    case 'agent.created':
      return `${L('ui.people.created')} ${L('ui.people.agent')}`
    case 'agent.updated':
      return `${L('ui.people.changed')} ${L('ui.people.agent')}`
    default:
      return L('ui.teamHistory.updated')
  }
}

export function TeamHistory({ people }: { people: PersonView[] }): ReactNode {
  const departures = serves('removedPeople')
  const [removed, setRemoved] = useState<Result<'removedPeople'> | null>(null)
  const [failed, setFailed] = useState(false)
  useEffect(() => {
    if (!departures || failed) return
    let live = true
    void call('removedPeople').then(
      (list) => live && setRemoved(list),
      () => live && setFailed(true)
    )
    return () => {
      live = false
    }
  }, [departures, failed])

  // Either refusal can mean the reader lost access. Clear both cards, including already loaded pages.
  if (failed)
    return (
      <p role="alert" className="note note--error">
        {L('ui.peopleRoles.couldntLoad')}{' '}
        <button className="text-btn" onClick={() => (setRemoved(null), setFailed(false))}>
          {L('ui.peopleRoles.tryAgain')}
        </button>
      </p>
    )
  const names = new Map(people.map((p) => [p.id, p.name]))
  if (departures) for (const p of removed ?? []) names.set(p.id, p.name)
  const title = L('ui.leve.team.people.whoLeft')
  return (
    <>
      {departures && (
        <Card title={title} lead={L('ui.teamHistory.recent')}>
          {!removed?.length ? (
            <Status busy={!removed} />
          ) : (
            <div role="list" aria-label={title} className="table">
              {removed.map((p) => (
                <div role="listitem" key={p.id} className="table__row people-roles__person">
                  <div className="grow person-row__who">
                    <strong>{p.name}</strong>
                    <When at={p.removedAt} />
                  </div>
                  <span className="tag">{roleLabel(p.role)}</span>
                </div>
              ))}
            </div>
          )}
        </Card>
      )}
      {serves('activity') && <Activity names={names} onFailure={() => setFailed(true)} />}
    </>
  )
}

function Activity({ names, onFailure }: { names: Map<string, string>; onFailure: () => void }): ReactNode {
  const invites = useStore((s) => s.invitesRev)
  const agents = useStore((s) => s.agents)
  const [personId, setPersonId] = useState('')
  const [kind, setKind] = useState('')
  const [entries, setEntries] = useState<ActivityEntry[]>([])
  const [more, setMore] = useState(false)
  const [busy, setBusy] = useState(true)
  const request = useRef(0)

  const load = (last?: ActivityEntry): void => {
    const current = ++request.current
    setBusy(true)
    if (!last) setEntries([])
    void call('activity', {
      ...(personId ? { personId } : {}),
      ...(kind ? { kind } : {}),
      ...(last ? { before: last.at, beforeId: last.id } : {})
    }).then(
      (page) => {
        if (request.current !== current) return
        setEntries((items) => (last ? [...items, ...page] : page))
        setMore(page.length === ACTIVITY_PAGE_SIZE)
        setBusy(false)
      },
      () => request.current === current && onFailure()
    )
  }
  useEffect(() => {
    load()
    return () => {
      // Ignore a late page after a filter change, refresh or demotion.
      request.current++
    }
  }, [personId, kind, invites, agents])

  const title = L('ui.people.activity')
  return (
    <Card title={title} lead={L('ui.people.whoDidWhatInThisTucanoWhats')}>
      <div className="row row--wrap activity-filters">
        <select className="truncate" style={{ maxWidth: '100%' }} aria-label={L('ui.people.person')} value={personId} onChange={(e) => setPersonId(e.target.value)}>
          <option value="">{L('ui.people.everyone')}</option>
          {[...names].map(([id, name]) => <option key={id} value={id}>{name}</option>)}
        </select>
        <select className="truncate" style={{ maxWidth: '100%' }} aria-label={L('ui.people.kind')} value={kind} onChange={(e) => setKind(e.target.value)}>
          <option value="">{L('ui.people.everything')}</option>
          <option value="person">{L('ui.people.people')}</option>
          <option value="invite">{L('ui.people.invites')}</option>
          <option value="role">{L('ui.peopleRoles.customRoles')}</option>
          <option value="members">{L('ui.peopleRoles.memberDefaults')}</option>
          <option value="agent">{L('ui.people.agents')}</option>
        </select>
      </div>
      {entries.length === 0 ? (
        <Status busy={busy} />
      ) : (
        <div className="table activity-list" role="list" aria-label={title} aria-busy={busy} aria-live="polite">
          {entries.map((e) => (
            <div key={e.id} className="table__row" role="listitem">
              <div className="grow person-row__who">
                <span><strong>{e.personId ? names.get(e.personId) ?? L('ui.people.someone2') : productName()}</strong> {change(e, names)}</span>
                <When at={e.at} />
              </div>
            </div>
          ))}
        </div>
      )}
      {more && entries.length > 0 && (
        <button className="btn btn--ghost btn--sm" disabled={busy} onClick={() => load(entries.at(-1))}>
          {busy ? L('ui.account.loading') : L('ui.people.older')}
        </button>
      )}
    </Card>
  )
}
