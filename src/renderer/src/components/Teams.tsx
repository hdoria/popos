// Teams on PostgreSQL (docs/postgres-teams.md), in People and roles. The owner and admins make them and choose who is
// in, who manages and what each gives; a manager puts people in and takes them out; whoever manages members reads. What
// is offered follows the `right` the server sends with each team, and the server decides again on every change.
//
// The list is read again on every 'people' event, also under an open window, so each change is sent as what was added
// and taken away against the list as it is now. A read that fails keeps the last list, and any window open over it with
// what was ticked there. Who loses what is asked of the server before each change that takes something away.
import { useEffect, useRef, useState, type KeyboardEvent, type ReactNode } from 'react'
import { restricted } from '../../../shared/access'
import type { AccessView } from '../../../shared/administration'
import { L } from '../../../shared/lang'
import type { PersonView } from '../../../shared/people-view'
import { MAX_TEAM_NAME, MAX_TEAMS, teamPersonRefusal, type TeamLosses, type TeamView } from '../../../shared/teams'
import { isReleased } from '../../../shared/types'
import { readAgain } from '../read-again'
import { NoAnswer, Refused } from '../rpc-errors'
import { call } from '../rpc'
import { serves } from '../served'
import { initials, roleLabel, toast, useStore } from '../store'
import { AccessOriginsButton, agentNames, channelNames, LoadFailed, LONG_LIST, SearchField } from './AccessOrigins'
import { confirmDialog } from './Dialogs'
import { message } from './Invite'
import { openGroups } from './leve/team/people-data'
import { Modal } from './Modal'
import { Card } from './Pages'
import { PersonAvatar } from './PersonPicture'
import { changes, type Delta, flip, found, keptName, NO_CHANGE, onlyFrom, rebase, ticked } from './teams-data'
import { Icon } from './ui'

const byName = (a: { name: string }, b: { name: string }): number => a.name.localeCompare(b.name)
// A manager isn't told who holds what, so only the server knows whom they may not move.
const beyondManager = (e: unknown): boolean => e instanceof Refused && (e.code === 'not-allowed' || e.code === 'owner-only')
const said = (e: unknown): string => (e instanceof NoAnswer ? L('ui.teams.noAnswer') : message(e))

// The names this page has, and how many more there are.
const NAMED = 5
const some = (names: (string | undefined)[]): { text: string; more: number } => {
  const known = names.filter((n): n is string => !!n).slice(0, NAMED)
  return { text: known.join(', '), more: names.length - known.length }
}

// Nothing has the focus: what had it is gone, or was just disabled.
const focusLost = (): boolean => {
  const at = document.activeElement as (HTMLElement & { disabled?: boolean }) | null
  return !at || at === document.body || !!at.disabled
}

export function TeamsCard({ access, people }: { access: AccessView; people: PersonView[] }): ReactNode {
  const roster = useStore((s) => s.people)
  const down = useStore((s) => s.coreDown)
  const [teams, setTeams] = useState<TeamView[] | null>(null)
  const [failed, setFailed] = useState(false)
  const [tries, setTries] = useState(0)
  const [open, setOpen] = useState<string | null>(null)
  const [making, setMaking] = useState(false)
  const [q, setQ] = useState('')
  // The team this page deleted or left: gone from the next list with nothing to announce.
  const expected = useRef<string | null>(null)
  // The number of the latest read asked for: an answer to an earlier one is dropped.
  const latest = useRef(0)
  const newTeam = useRef<HTMLButtonElement>(null)
  const rows = useRef<HTMLDivElement>(null)
  const reread = (): void => {
    latest.current++
    setTries((n) => n + 1)
  }
  useEffect(() => {
    const mine = ++latest.current
    const stop = readAgain(async () => await call('teams'), (list) => {
      if (mine === latest.current) {
        setTeams(list)
        setFailed(false)
      }
    }, () => {
      if (mine === latest.current) {
        setFailed(true)
      }
    })
    return () => {
      latest.current++
      stop()
    }
  }, [roster, tries])

  const team = teams?.find((t) => t.id === open)
  const gone = !!open && !!teams && !team
  useEffect(() => {
    if (!gone) return
    if (expected.current !== open) toast(L('ui.teams.teamIsGone'))
    expected.current = open
    setOpen(null)
  }, [gone])
  // The button that opened a team goes with it: the focus stays in this card.
  useEffect(() => {
    if (open || !teams || !expected.current || teams.some((t) => t.id === expected.current)) return
    expected.current = null
    if (focusLost()) (newTeam.current ?? rows.current?.querySelector('button'))?.focus()
  }, [open, teams])

  const admin = access.role !== 'member'
  const reads = admin || access.permissions.includes('manage_members')
  if (teams ? !teams.length && !admin : !failed && !reads) return null
  const full = !!teams && teams.length >= MAX_TEAMS
  const shown = (teams ?? []).filter((t) => found(t.name, q))
  const names = new Map(people.map((p) => [p.id, p.name]))
  const line = (t: TeamView): string => {
    const managers = t.people.filter((p) => p.manager).map((p) => names.get(p.id)).filter((n): n is string => !!n)
    return managers.length ? L('ui.teams.managedBy', { names: managers.slice(0, 3).join(', '), more: Math.max(0, managers.length - 3) }) : L('ui.teams.noManager')
  }
  return (
    <Card
      title={L('ui.teams.title')}
      lead={L('ui.teams.lead')}
      action={
        admin && teams ? (
          <button ref={newTeam} className="btn btn--primary btn--sm" disabled={full || down} onClick={() => setMaking(true)}>
            <Icon name="plus" size={14} /> {L('ui.teams.newTeam')}
          </button>
        ) : undefined
      }
    >
      {failed && <LoadFailed retry={reread} />}
      {!teams ? (
        !failed && <p role="status" className="muted small">{L('ui.account.loading')}</p>
      ) : !teams.length ? (
        <p className="muted small teams__empty">{L('ui.teams.empty')}</p>
      ) : (
        <>
          {full && admin && <p className="muted small">{L('ui.teams.full', { n: MAX_TEAMS })}</p>}
          {teams.length > LONG_LIST && <SearchField label={L('ui.teams.searchTeams')} value={q} onChange={setQ} />}
          {!shown.length && <p role="status" className="muted small">{L('ui.teams.nothingFound')}</p>}
          {shown.length > 0 && (
            <div className="table" ref={rows}>
              {shown.map((t) => (
                <div key={t.id} className="table__row people-roles__role-row" data-team={t.name}>
                  <div className="grow person-row__who">
                    <strong>{t.name}</strong>
                    <span className="muted small">{L('ui.teams.counts', { people: t.people.length, agents: t.agents.length, channels: t.channels.length })}</span>
                    <span className="muted small">{line(t)}</span>
                  </div>
                  <div className="people-roles__actions">
                    <button className="btn btn--sm" onClick={() => ((expected.current = null), setOpen(t.id))}>
                      {t.right === 'read' ? L('ui.teams.view') : L('ui.teams.manage')}
                      <span className="sr-only"> {t.name}</span>
                    </button>
                  </div>
                </div>
              ))}
            </div>
          )}
        </>
      )}
      {making && (
        <TeamNameDialog
          onClose={() => setMaking(false)}
          onFailed={reread}
          onSaved={(made) => {
            // A read asked for before the team existed would say it is gone.
            reread()
            setMaking(false)
            setTeams((now) => now && [...now.filter((t) => t.id !== made.id), made].sort(byName))
            setOpen(made.id)
          }}
        />
      )}
      {team && teams && (
        <TeamDialog
          key={team.id}
          team={team}
          access={access}
          people={people}
          stale={failed}
          reread={reread}
          onLeaving={(id) => (expected.current = id)}
          onClose={() => setOpen(null)}
        />
      )}
    </Card>
  )
}

// A new team, or another name for one. The name goes with the one this window opened on: renamed elsewhere meanwhile,
// the server refuses and says so. A name this window sent without hearing back is its own change, not someone else's.
function TeamNameDialog({ team, onSaved, onFailed, onClose }: { team?: TeamView; onSaved: (t: TeamView) => void; onFailed: () => void; onClose: () => void }): ReactNode {
  const [was] = useState(team?.name)
  const [name, setName] = useState(was ?? '')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const down = useStore((s) => s.coreDown)
  const sent = useRef<string[]>([])
  const mine = !!team && sent.current.includes(team.name)
  const base = mine ? team.name : was
  const blocked = busy || down || !name.trim() || name.trim() === base
  // The answer was lost and the name was saved after all.
  const saved = mine && !busy && keptName(name) === team.name
  useEffect(() => {
    if (saved) onSaved(team!)
  }, [saved])
  const save = (): void => {
    if (blocked) return
    setBusy(true)
    setError('')
    void call('saveTeam', { ...(team ? { id: team.id, wasName: base } : {}), name: name.trim() }).then(onSaved, (e: unknown) => {
      if (e instanceof NoAnswer) sent.current.push(keptName(name))
      setError(said(e))
      setBusy(false)
      onFailed()
    })
  }
  return (
    <Modal title={team ? L('ui.teams.renameTeam', { name: was! }) : L('ui.teams.newTeam')} onClose={onClose}>
      <label className={`field ${error ? 'has-error' : ''}`}>
        <span className="field__label">{L('ui.teams.teamName')}</span>
        <input autoFocus value={name} maxLength={MAX_TEAM_NAME} placeholder={L('ui.teams.eGSales')} aria-invalid={!!error} onChange={(e) => (setName(e.target.value), setError(''))} onKeyDown={(e) => e.key === 'Enter' && save()} />
        {!team && <span className="hint">{L('ui.teams.newTeamHint')}</span>}
      </label>
      {error && <p role="alert" className="note note--error">{error}</p>}
      <footer className="modal__foot">
        <span className="grow" />
        <button className="btn btn--ghost btn--sm" onClick={onClose}>{L('ui.invite.cancel')}</button>
        <button className="btn btn--primary btn--sm" disabled={blocked} onClick={save}>{team ? L('ui.people.save') : L('ui.teams.create')}</button>
      </footer>
    </Modal>
  )
}

// A button of the team's window, or the one in someone's row.
const act = (name: string, personId?: string): string => `${personId ? `[data-team-person-id=${JSON.stringify(personId)}] ` : ''}[data-act="${name}"]`

type Tab = 'people' | 'grants'
const TABS: readonly Tab[] = ['people', 'grants']

function TeamDialog({ team, access, people, stale, reread, onLeaving, onClose }: {
  team: TeamView
  access: AccessView
  people: PersonView[]
  stale: boolean // the last read failed: this team is as it was before
  reread: () => void
  onLeaving: (id: string | null) => void
  onClose: () => void
}): ReactNode {
  const roster = useStore((s) => s.people)
  const allAgents = useStore((s) => s.agents)
  const conversations = useStore((s) => s.conversations)
  const down = useStore((s) => s.coreDown)
  const [tab, setTab] = useState<Tab>('people')
  const [adding, setAdding] = useState<string[] | null>(null)
  const [agentDraft, setAgentDraft] = useState<Delta>(NO_CHANGE)
  const [channelDraft, setChannelDraft] = useState<Delta>(NO_CHANGE)
  const [asking, setAsking] = useState<'rename' | 'delete' | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const panel = useRef<HTMLDivElement>(null)
  const alive = useRef(true)
  useEffect(() => {
    alive.current = true
    return () => void (alive.current = false)
  }, [])
  // Where the focus goes once nothing is in progress: the button that started it, or the list when that one is gone.
  const next = useRef<string | null>(null)
  const [, redraw] = useState(0)
  const focusOn = (target: string): void => {
    next.current = target
    redraw((n) => n + 1)
  }
  useEffect(() => {
    if (!next.current || busy) return
    const target = panel.current?.closest('[role=dialog]')?.querySelector<HTMLButtonElement>(next.current)
    next.current = null
    ;(target && !target.disabled ? target : panel.current)?.focus()
  })
  useEffect(() => {
    if (focusLost()) focusOn(act('retry'))
  }, [stale])

  const edits = team.right === 'edit'
  const moves = (edits || team.right === 'people') && serves('setTeamPeople')
  const grants = edits && serves('setTeamGrants')
  const off = busy || down || stale
  const agents = allAgents.filter(isReleased)
  const channels = openGroups(conversations)
  const agentChange = rebase(agentDraft, team.agents, agents.map((a) => a.id))
  const channelChange = rebase(channelDraft, team.channels, channels.map((c) => c.id))
  const pending = changes(agentChange) + changes(channelChange)

  const inside = new Map(team.people.map((p) => [p.id, p.manager]))
  const refused = (p: PersonView, action: 'add' | 'remove'): boolean =>
    !!teamPersonRefusal(access, team.right, { id: p.id, role: p.role, permissions: p.permissions ?? [], managing: inside.get(p.id) ?? false }, action)
  // Only the owner and admins are told what each member may see; to anyone else, a member's is unknown.
  const seesAll = (p: PersonView): boolean => p.role !== 'member' || (edits && !restricted(roster.find((x) => x.id === p.id)))
  const candidates = people.filter((p) => !inside.has(p.id) && !refused(p, 'add')).sort(byName)
  const picked = (adding ?? []).filter((id) => candidates.some((p) => p.id === id))

  // `from`: the button that asked, which has the focus again if the change fails; `to`, if it works.
  const run = (work: Promise<unknown>, done: () => void, from: string, to = 'none'): void => {
    setBusy(true)
    setError('')
    void work
      .then(
        () => (focusOn(to), done()),
        (e: unknown) => (focusOn(from), setError(team.right === 'people' && beyondManager(e) ? `${said(e)} ${L('ui.teams.managerLimits')}` : said(e)))
      )
      .finally(() => (setBusy(false), reread()))
  }
  // Asked of the server now, not of the lists here, which may be behind. Without an answer nothing is confirmed.
  const losing = async <T,>(read: Promise<T>, from: string): Promise<T | undefined> => {
    setBusy(true)
    setError('')
    try {
      return await read
    } catch {
      setError(L('ui.teams.lossUnknown'))
      focusOn(from)
      reread()
      return undefined
    } finally {
      setBusy(false)
    }
  }
  const nameOf = { agents: agentNames(allAgents), channels: channelNames(conversations) }
  const add = (): void =>
    run(call('setTeamPeople', { id: team.id, add: picked, remove: [] }), () => {
      setAdding(null)
      toast(L('ui.teams.peopleAdded', { n: picked.length }))
    }, act('confirm-add'), act('add'))
  const setManager = (p: PersonView, on: boolean): void => {
    const button = act('manage', p.id)
    run(call('setTeamManagers', { id: team.id, add: on ? [p.id] : [], remove: on ? [] : [p.id] }), () => toast(on ? L('ui.teams.nowManages', { name: p.name }) : L('ui.teams.noLongerManages', { name: p.name })), button, button)
  }
  // What someone loses by leaving, in words, or undefined when it couldn't be read.
  const leaving = async (p: PersonView, from: string): Promise<{ body: string; loses: boolean } | undefined> => {
    const self = p.id === access.id
    if (!edits && !self) return { body: L('ui.teams.removeBody', { name: p.name, team: team.name }), loses: true }
    const lost = edits
      ? await losing(call('teamLosses', { id: team.id, people: [p.id] }).then((l) => ({ agents: l.agents.map((x) => x.id), channels: l.channels.map((x) => x.id) })), from)
      : await losing(call('effectiveAccess', { personId: p.id }).then((read) => onlyFrom(read, team.id)), from)
    if (!lost) return undefined
    const { text: items, more } = some([...lost.channels.map((id) => nameOf.channels.get(id)), ...lost.agents.map((id) => nameOf.agents.get(id))])
    const loses = lost.agents.length + lost.channels.length > 0
    if (!edits) return { body: !loses ? L('ui.teams.leaveLosesNothing') : items ? L('ui.teams.leaveLoses', { items, more }) : L('ui.teams.leaveBody'), loses }
    const what = loses
      ? items
        ? L('ui.teams.removeLoses', { name: p.name, items, more })
        : L('ui.teams.removeBody', { name: p.name, team: team.name })
      : p.role === 'member'
        ? L('ui.teams.removeLosesNothing', { name: p.name })
        : L('ui.teams.removeKeepsAll', { name: p.name })
    return { body: inside.get(p.id) ? `${what}\n\n${L('ui.teams.removeEndsManaging', { name: p.name })}` : what, loses }
  }
  const remove = async (p: PersonView): Promise<void> => {
    const self = p.id === access.id
    const button = act('remove', p.id)
    const told = await leaving(p, button)
    if (!told || !alive.current) return
    const ok = await confirmDialog({
      title: self ? L('ui.teams.leaveTeam', { team: team.name }) : L('ui.teams.removeFrom', { name: p.name, team: team.name }),
      body: told.body,
      confirm: self ? L('ui.teams.leave') : L('ui.teams.takeOut'),
      danger: told.loses
    })
    if (!alive.current) return
    if (!ok) return focusOn(button)
    const leaves = self && !edits
    if (leaves) onLeaving(team.id)
    run(
      call('setTeamPeople', { id: team.id, add: [], remove: [p.id] }).catch((e: unknown) => {
        onLeaving(null)
        throw e
      }),
      () => {
        toast(self ? L('ui.teams.youLeft', { team: team.name }) : L('ui.teams.personLeft', { name: p.name, team: team.name }))
        if (leaves) onClose()
      },
      button
    )
  }
  // Adding asks nothing. Taking away says first who loses what, when someone does.
  const saveGrants = async (): Promise<void> => {
    const [a, c] = [agentChange, channelChange]
    if (a.remove.length + c.remove.length) {
      const lost = await losing(call('teamLosses', { id: team.id, agents: a.remove, channels: c.remove }), act('save'))
      if (!lost || !alive.current) return
      if (lost.people.length) {
        const who = some(people.filter((p) => lost.people.includes(p.id)).sort(byName).map((p) => p.name))
        const what = some([...lost.channels.map((x) => [nameOf.channels.get(x.id), x.people] as const), ...lost.agents.map((x) => [nameOf.agents.get(x.id), x.people] as const)]
          .map(([name, n]) => name && L('ui.teams.titleCount', { title: name, n: L('ui.peopleRoles.holders', { n }) })))
        const ok = await confirmDialog({
          title: L('ui.teams.takeAccess', { team: team.name }),
          body: `${L('ui.teams.grantsLose', { n: lost.people.length, names: who.text, more: lost.people.length - Math.min(NAMED, lost.people.length) })}\n\n${L('ui.teams.grantsLost', { items: what.text, more: what.more })}`,
          confirm: L('ui.teams.saveAnyway'),
          danger: true
        })
        if (!alive.current) return
        if (!ok) return focusOn(act('save'))
      }
    }
    run(
      call('setTeamGrants', { id: team.id, addAgents: a.add, removeAgents: a.remove, addChannels: c.add, removeChannels: c.remove }),
      () => {
        setAgentDraft(NO_CHANGE)
        setChannelDraft(NO_CHANGE)
        toast(L('ui.teams.grantsSaved', { team: team.name }))
      },
      act('save')
    )
  }

  const go = (to: Tab): void => {
    setTab(to)
    setError('')
  }
  const arrows = (e: KeyboardEvent<HTMLDivElement>): void => {
    if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return
    e.preventDefault()
    const to = tab === 'people' ? 'grants' : 'people'
    go(to)
    e.currentTarget.querySelector<HTMLElement>(`[data-tab="${to}"]`)?.focus()
  }
  const count = tab === 'people' && adding ? picked.length : 0
  return (
    <Modal title={team.name} className="team-dialog" onClose={onClose}>
      <div className="segmented teams__tabs" role="tablist" aria-label={team.name} onKeyDown={arrows}>
        {TABS.map((t) => (
          <button key={t} type="button" role="tab" id={`team-tab-${t}`} data-tab={t} aria-controls="team-panel" aria-selected={tab === t} tabIndex={tab === t ? 0 : -1} className={tab === t ? 'is-active' : ''} onClick={() => go(t)}>
            {t === 'people' ? L('ui.teams.titleCount', { title: L('ui.peopleRoles.people'), n: team.people.length }) : L('ui.teams.titleCount', { title: L('ui.teams.gives'), n: team.agents.length + team.channels.length })}
          </button>
        ))}
      </div>
      <div className="teams__panel" role="tabpanel" id="team-panel" aria-labelledby={`team-tab-${tab}`} tabIndex={-1} ref={panel}>
        {tab === 'grants' ? (
          grants ? (
            <GrantsEditor
              agents={agents.map(({ id, name }) => ({ id, name }))}
              channels={channels.map((c) => ({ id: c.id, name: `#${c.label || c.name}` }))}
              ticked={(kind, id) => (kind === 'agents' ? ticked(agentChange, team.agents, id) : ticked(channelChange, team.channels, id))}
              toggle={(kind, id) => (kind === 'agents' ? setAgentDraft(flip(agentChange, team.agents, id)) : setChannelDraft(flip(channelChange, team.channels, id)))}
              disabled={off}
            />
          ) : (
            <GrantsList team={team} agents={agentNames(allAgents)} channels={channelNames(conversations)} />
          )
        ) : adding ? (
          <PeoplePicker people={candidates} picked={picked} seesAll={seesAll} mayEditAccess={edits} disabled={off} onToggle={(id) => setAdding(picked.includes(id) ? picked.filter((x) => x !== id) : [...picked, id])} />
        ) : (
          <TeamPeople
            people={people.filter((p) => inside.has(p.id)).sort((a, b) => Number(inside.get(b.id)) - Number(inside.get(a.id)) || byName(a, b))}
            row={(p) => {
              const manager = inside.get(p.id) ?? false
              const self = p.id === access.id
              const reads = access.permissions.includes('manage_members')
              return (
                <>
                  <PersonAvatar id={p.id} initials={initials(p.name)} size={30} />
                  <div className="grow person-row__who">
                    <span>
                      <strong>{p.name}</strong>
                      {self && <span className="muted"> {L('ui.people.you')}</span>}
                    </span>
                    {(manager || p.role !== 'member' || seesAll(p)) && (
                      <span className="teams__marks">
                        {manager && <span className="tag">{L('ui.teams.manager')}</span>}
                        {p.role !== 'member' && <span className="tag">{roleLabel(p.role)}</span>}
                        {seesAll(p) && <span className="muted small">{L('ui.teams.alreadySeesAll')}</span>}
                      </span>
                    )}
                    {(self || reads || team.right === 'people') && <AccessOriginsButton person={p} self={self} partial={!self && !reads} />}
                  </div>
                  <div className="people-roles__actions">
                    {edits && serves('setTeamManagers') && p.role === 'member' && !refused(p, 'add') && (
                      <button data-act="manage" className="btn btn--sm" disabled={off} onClick={() => setManager(p, !manager)}>
                        {manager ? L('ui.teams.stopManaging') : L('ui.teams.makeManager')}
                        <span className="sr-only"> {p.name}</span>
                      </button>
                    )}
                    {moves && !refused(p, 'remove') && (
                      <button data-act="remove" className="btn btn--ghost btn--sm" disabled={off} onClick={() => void remove(p)}>
                        {self ? L('ui.teams.leave') : L('ui.teams.takeOut')}
                        {!self && <span className="sr-only"> {p.name}</span>}
                      </button>
                    )}
                  </div>
                </>
              )
            }}
          />
        )}
      </div>
      {error && <p role="alert" className="note note--error">{error}</p>}
      {down ? (
        <p role="status" className="note note--error">{L('ui.teams.offline')}</p>
      ) : (
        stale && (
          <p role="status" className="note note--error">
            {L('ui.teams.stale')}{' '}
            <button data-act="retry" className="text-btn" onClick={reread}>{L('ui.peopleRoles.tryAgain')}</button>
          </p>
        )
      )}
      <footer className="modal__foot teams__foot">
        {tab === 'people' && adding ? (
          <>
            <span className="grow" />
            <button className="btn btn--ghost btn--sm" disabled={busy} onClick={() => (setAdding(null), setError(''), focusOn(act('add')))}>{L('ui.invite.cancel')}</button>
            <button data-act="confirm-add" className="btn btn--primary btn--sm" disabled={off || !count} onClick={add}>{L('ui.teams.addN', { n: count })}</button>
          </>
        ) : tab === 'grants' && pending > 0 ? (
          <>
            <span role="status" className="muted small grow">{L('ui.teams.pending', { add: agentChange.add.length + channelChange.add.length, remove: agentChange.remove.length + channelChange.remove.length })}</span>
            <button className="btn btn--ghost btn--sm" disabled={busy} onClick={() => (setAgentDraft(NO_CHANGE), setChannelDraft(NO_CHANGE), setError(''), focusOn('none'))}>{L('ui.teams.discard')}</button>
            <button data-act="save" className="btn btn--primary btn--sm" disabled={off} onClick={() => void saveGrants()}>{L('ui.people.save')}</button>
          </>
        ) : (
          <>
            {edits && serves('saveTeam') && <button data-act="rename" className="btn btn--ghost btn--sm" disabled={off} onClick={() => setAsking('rename')}>{L('ui.teams.rename')}</button>}
            {edits && serves('deleteTeam') && <button data-act="delete" className="btn btn--ghost btn--sm" disabled={off} onClick={() => setAsking('delete')}>{L('ui.teams.deleteTeam')}</button>}
            <span className="grow" />
            {tab === 'people' && moves && (
              <button data-act="add" className="btn btn--primary btn--sm" disabled={off} onClick={() => (setAdding([]), setError(''), candidates.length || focusOn('none'))}>
                <Icon name="plus" size={14} /> {L('ui.teams.addPeople')}
              </button>
            )}
          </>
        )}
      </footer>
      {asking === 'rename' && <TeamNameDialog team={team} onFailed={reread} onClose={() => (setAsking(null), focusOn(act('rename')), reread())} onSaved={() => (setAsking(null), focusOn(act('rename')), reread())} />}
      {asking === 'delete' && (
        <DeleteTeamDialog
          team={team}
          onClose={() => (setAsking(null), focusOn(act('delete')))}
          onDelete={() => {
            onLeaving(team.id)
            return call('deleteTeam', { id: team.id }).then(
              () => {
                toast(L('ui.teams.teamDeleted', { team: team.name }))
                onClose()
                reread()
              },
              (e: unknown) => {
                onLeaving(null)
                reread()
                throw e
              }
            )
          }}
        />
      )}
    </Modal>
  )
}

function TeamPeople({ people, row }: { people: PersonView[]; row: (p: PersonView) => ReactNode }): ReactNode {
  const [q, setQ] = useState('')
  if (!people.length) return <p className="muted small teams__empty">{L('ui.teams.noPeople')}</p>
  const shown = people.filter((p) => found(p.name, q))
  return (
    <>
      {people.length > LONG_LIST && <SearchField label={L('ui.teams.searchPeople')} value={q} onChange={setQ} />}
      {shown.length ? (
        <div className="table" role="list" aria-label={L('ui.peopleRoles.people')}>
          {shown.map((p) => (
            <div key={p.id} role="listitem" className="table__row people-roles__person" data-team-person={p.name} data-team-person-id={p.id}>
              {row(p)}
            </div>
          ))}
        </div>
      ) : (
        <p role="status" className="muted small">{L('ui.teams.nothingFound')}</p>
      )}
    </>
  )
}

function PeoplePicker({ people, picked, seesAll, mayEditAccess, disabled, onToggle }: { people: PersonView[]; picked: string[]; seesAll: (p: PersonView) => boolean; mayEditAccess: boolean; disabled: boolean; onToggle: (id: string) => void }): ReactNode {
  const [q, setQ] = useState('')
  if (!people.length) return <p className="muted small teams__empty">{L('ui.teams.everyoneIsIn')}</p>
  const shown = people.filter((p) => found(p.name, q))
  return (
    <>
      <SearchField autoFocus label={L('ui.teams.searchPeople')} value={q} onChange={setQ} />
      {mayEditAccess && people.some(seesAll) && <p className="muted small teams__hint">{L('ui.teams.pickedOnly')}</p>}
      {shown.length ? (
        <div className="table" role="group" aria-label={L('ui.teams.addPeople')}>
          {shown.map((p) => (
            <label key={p.id} className="table__row teams__pick">
              <input type="checkbox" checked={picked.includes(p.id)} disabled={disabled} onChange={() => onToggle(p.id)} />
              <PersonAvatar id={p.id} initials={initials(p.name)} size={26} />
              <span className="grow teams__name">{p.name}</span>
              {p.role !== 'member' && <span className="tag">{roleLabel(p.role)}</span>}
              {seesAll(p) && <span className="muted small">{L('ui.teams.alreadySeesAll')}</span>}
            </label>
          ))}
        </div>
      ) : (
        <p role="status" className="muted small">{L('ui.teams.nothingFound')}</p>
      )}
    </>
  )
}

type Kind = 'agents' | 'channels'
interface Option {
  id: string
  name: string
}

function GrantsEditor({ agents, channels, ticked, toggle, disabled }: { agents: Option[]; channels: Option[]; ticked: (kind: Kind, id: string) => boolean; toggle: (kind: Kind, id: string) => void; disabled: boolean }): ReactNode {
  const [q, setQ] = useState('')
  const group = (kind: Kind, title: string, options: Option[], empty: string): ReactNode => {
    const shown = options.filter((o) => found(o.name, q))
    return (
      <div className="field" role="group" aria-label={title}>
        <span className="field__label">{title}</span>
        {!shown.length ? (
          <span className="hint">{options.length ? L('ui.teams.nothingFound') : empty}</span>
        ) : (
          <div className="people-roles__picks">
            {shown.map((o) => (
              <label className="check teams__check" key={o.id}>
                <input type="checkbox" checked={ticked(kind, o.id)} disabled={disabled} onChange={() => toggle(kind, o.id)} />
                <span className="teams__name">{o.name}</span>
              </label>
            ))}
          </div>
        )}
      </div>
    )
  }
  return (
    <>
      <p className="muted small teams__hint">{L('ui.teams.grantsLead')}</p>
      {agents.length + channels.length > LONG_LIST && <SearchField label={L('ui.teams.searchAccess')} value={q} onChange={setQ} />}
      {group('channels', L('ui.teams.openChannels'), channels, L('ui.personAccess.thereAreNoChannelsYet'))}
      {group('agents', L('ui.people.agents'), agents, L('ui.personAccess.noAgentsYetBuildTheTeamTo'))}
    </>
  )
}

// To whoever may not change it. A name this reader doesn't have is only counted.
function GrantsList({ team, agents, channels }: { team: TeamView; agents: Map<string, string>; channels: Map<string, string> }): ReactNode {
  if (!team.agents.length && !team.channels.length) return <p className="muted small teams__empty">{L('ui.teams.givesNothing')}</p>
  const group = (title: string, ids: string[], names: Map<string, string>): ReactNode => {
    const known = ids.map((id) => names.get(id)).filter((n): n is string => !!n)
    return (
      <section className="teams__group">
        <h3>{L('ui.teams.titleCount', { title, n: ids.length })}</h3>
        {known.length > 0 && <ul className="people-roles__perms">{known.map((n, i) => <li key={i} className="teams__name">{n}</li>)}</ul>}
        {!ids.length && <p className="muted small">{L('ui.teams.none')}</p>}
        {known.length < ids.length && <p className="muted small">{L('ui.teams.hiddenFromYou', { n: ids.length - known.length })}</p>}
      </section>
    )
  }
  return (
    <>
      <p className="muted small teams__hint">{L('ui.teams.adminsChooseGrants')}</p>
      {group(L('ui.teams.openChannels'), team.channels, channels)}
      {group(L('ui.people.agents'), team.agents, agents)}
    </>
  )
}

// Who loses what is read from the server, again whenever the people change, and nothing is deleted before it is said.
function DeleteTeamDialog({ team, onDelete, onClose }: { team: TeamView; onDelete: () => Promise<void>; onClose: () => void }): ReactNode {
  const people = useStore((s) => s.people)
  const agents = useStore((s) => s.agents)
  const conversations = useStore((s) => s.conversations)
  const down = useStore((s) => s.coreDown)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [lost, setLost] = useState<TeamLosses | 'failed' | null>(null)
  const [tries, setTries] = useState(0)
  const cancel = useRef<HTMLButtonElement>(null)
  useEffect(() => {
    // Its own deletion is news too, and there is nothing left to read.
    if (busy) return
    let live = true
    setLost(null)
    void call('teamLosses', { id: team.id }).then(
      (l) => live && setLost(l),
      () => live && setLost('failed')
    )
    return () => void (live = false)
  }, [team.id, people, tries])
  useEffect(() => {
    if (!busy && focusLost()) cancel.current?.focus()
  }, [busy, lost])
  const known = lost && lost !== 'failed' ? lost : null
  const rows = known && [
    ...known.channels.map((x) => ({ ...x, name: channelNames(conversations).get(x.id) })),
    ...known.agents.map((x) => ({ ...x, name: agentNames(agents).get(x.id) }))
  ].filter((r) => r.name)
  const go = (): void => {
    setBusy(true)
    setError('')
    // What it takes may have changed while this was on its way: read again before another try.
    void onDelete().catch((e: unknown) => (setError(said(e)), setBusy(false), setTries((n) => n + 1)))
  }
  return (
    <Modal title={L('ui.teams.deleteNamed', { team: team.name })} className="team-delete" onClose={onClose}>
      {lost === 'failed' ? (
        <p role="alert" className="note note--error">
          {L('ui.teams.lossUnknown')}{' '}
          <button className="text-btn" onClick={() => setTries((n) => n + 1)}>{L('ui.peopleRoles.tryAgain')}</button>
        </p>
      ) : (
        <p role="status" className="small modal__lead">{known ? L('ui.teams.deleteImpact', { n: known.people.length }) : L('ui.teams.readingLosses')}</p>
      )}
      {!!rows?.length && (
        <ul className="table teams__grants teams__losses" aria-label={L('ui.teams.whatIsLost')}>
          {rows.map((r) => (
            <li key={r.id} className="table__row">
              <span className="grow teams__name">{r.name}</span>
              <span className="muted small">{L('ui.peopleRoles.holders', { n: r.people })}</span>
            </li>
          ))}
        </ul>
      )}
      <p className="small modal__lead">{L('ui.teams.deleteKeeps')}</p>
      {error && <p role="alert" className="note note--error">{error}</p>}
      <footer className="modal__foot">
        <span className="grow" />
        <button ref={cancel} className="btn btn--ghost btn--sm" autoFocus onClick={onClose}>{L('ui.invite.cancel')}</button>
        <button className="btn btn--danger btn--sm" disabled={busy || down || !known} onClick={go}>{L('ui.teams.deleteTeam')}</button>
      </footer>
    </Modal>
  )
}
