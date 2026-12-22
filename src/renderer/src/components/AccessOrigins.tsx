// What one person sees and where each agent and open channel comes from (`effectiveAccess`), read again when the people
// change. Read-only: the selection made for them is edited in MemberAccess.tsx, which shows what teams add beside it.
import { useEffect, useState, type ReactNode } from 'react'
import { L } from '../../../shared/lang'
import type { AccessGrant, AccessOrigin, EffectiveAccess } from '../../../shared/teams'
import type { Agent, Conversation } from '../../../shared/types'
import { call } from '../rpc'
import { serves } from '../served'
import { useStore } from '../store'
import { Modal } from './Modal'
import { found } from './teams-data'

// Lists longer than this get a search field.
export const LONG_LIST = 8

export const agentNames = (agents: Pick<Agent, 'id' | 'name'>[]): Map<string, string> => new Map(agents.map((a) => [a.id, a.name]))
export const channelNames = (list: Pick<Conversation, 'id' | 'name' | 'kind' | 'label'>[]): Map<string, string> =>
  new Map(list.filter((c) => c.kind === 'channel').map((c) => [c.id, `#${c.label || c.name}`]))

function useEffectiveAccess(personId: string, on = true) {
  const people = useStore((s) => s.people)
  const [read, setRead] = useState<EffectiveAccess | null>(null)
  const [failed, setFailed] = useState(false)
  const [tries, setTries] = useState(0)
  useEffect(() => {
    if (!on) return
    let live = true
    void call('effectiveAccess', { personId }).then(
      (a) => live && (setRead(a), setFailed(false)),
      () => live && (setRead(null), setFailed(true))
    )
    return () => {
      live = false
    }
  }, [personId, people, tries, on])
  return { read, failed, retry: () => setTries((n) => n + 1) }
}

export function LoadFailed({ retry }: { retry: () => void }): ReactNode {
  return (
    <p role="alert" className="note note--error">
      {L('ui.peopleRoles.couldntLoad')}{' '}
      <button className="text-btn" onClick={retry}>
        {L('ui.peopleRoles.tryAgain')}
      </button>
    </p>
  )
}

export function SearchField({ label, value, onChange, autoFocus }: { label: string; value: string; onChange: (q: string) => void; autoFocus?: boolean }): ReactNode {
  return <input type="search" className="teams__search" autoFocus={autoFocus} aria-label={label} placeholder={label} value={value} onChange={(e) => onChange(e.target.value)} />
}

const originText = (o: AccessOrigin): string => (o.from === 'team' ? o.name : o.from === 'direct' ? L('ui.teams.direct') : '')

// One agent or channel a line, with what gives it. An id this reader has no name for is only counted.
function Grants({ title, grants, names, q }: { title: string; grants: AccessGrant[]; names: Map<string, string>; q: string }): ReactNode {
  const known = grants.filter((g) => names.has(g.id))
  const shown = known.filter((g) => found(names.get(g.id)!, q) || g.origins.some((o) => o.from === 'team' && found(o.name, q)))
  const hidden = grants.length - known.length
  return (
    <section className="teams__group">
      <h3>{L('ui.teams.titleCount', { title, n: grants.length })}</h3>
      {shown.length > 0 && (
        <ul className="table teams__grants" aria-label={title}>
          {shown.map((g) => (
            <li key={g.id} className="table__row">
              <span className="grow teams__name">{names.get(g.id)}</span>
              <span className="teams__origins">
                {g.origins.map(originText).filter(Boolean).map((text, i) => (
                  <span key={i} className="tag teams__tag">{text}</span>
                ))}
              </span>
            </li>
          ))}
        </ul>
      )}
      {!shown.length && (known.length > 0 || !hidden) && <p className="muted small">{known.length ? L('ui.teams.nothingFound') : L('ui.teams.none')}</p>}
      {hidden > 0 && <p className="muted small">{L('ui.teams.hiddenFromYou', { n: hidden })}</p>}
    </section>
  )
}

// `partial`: a manager reads only what the teams they manage give, and the window says so.
function AccessOriginsDialog({ id, name, self, partial, onClose }: { id: string; name: string; self: boolean; partial: boolean; onClose: () => void }): ReactNode {
  const { read, failed, retry } = useEffectiveAccess(id)
  const agents = useStore((s) => s.agents)
  const conversations = useStore((s) => s.conversations)
  const [q, setQ] = useState('')
  const all = [...(read?.agents ?? []), ...(read?.channels ?? [])]
  const why = all.flatMap((g) => g.origins).find((o) => o.from === 'role' || o.from === 'all')?.from
  const lead = partial ? L('ui.teams.partialAccess') : why === 'role' ? L('ui.teams.seesAllByRole') : why === 'all' ? L('ui.teams.seesAllUnlimited') : L('ui.teams.seesByOrigin')
  return (
    <Modal title={self ? L('ui.teams.whatYouSee') : L('ui.personAccess.whatNameSees', { name })} className="access-dialog" onClose={onClose}>
      {failed ? (
        <LoadFailed retry={retry} />
      ) : !read ? (
        <p role="status" className="muted small">{L('ui.account.loading')}</p>
      ) : (
        <>
          <p className="small modal__lead">{lead}</p>
          {all.length > LONG_LIST && <SearchField label={L('ui.teams.searchAccess')} value={q} onChange={setQ} />}
          <Grants title={L('ui.people.agents')} grants={read.agents} names={agentNames(agents)} q={q} />
          <Grants title={L('ui.teams.openChannels')} grants={read.channels} names={channelNames(conversations)} q={q} />
          {!partial && <p className="muted small teams__after">{L('ui.teams.closedApart')}</p>}
        </>
      )}
    </Modal>
  )
}

export function AccessOriginsButton({ person, self = false, partial = false, children, className = 'text-btn teams__link' }: { person: { id: string; name: string }; self?: boolean; partial?: boolean; children?: ReactNode; className?: string }): ReactNode {
  const [open, setOpen] = useState(false)
  if (!serves('effectiveAccess')) return null
  return (
    <>
      <button type="button" className={className} title={L('ui.teams.whereItComesFrom')} onClick={() => setOpen(true)}>
        {children ?? L('ui.teams.seeAccess')}
        <span className="sr-only"> {self ? L('ui.people.you') : person.name}</span>
      </button>
      {open && <AccessOriginsDialog id={person.id} name={person.name} self={self} partial={partial} onClose={() => setOpen(false)} />}
    </>
  )
}

// Beside the selection being edited: what the person's teams give, which saving that selection doesn't touch.
export function TeamAdds({ personId }: { personId: string }): ReactNode {
  const on = serves('effectiveAccess')
  const { read, failed, retry } = useEffectiveAccess(personId, on)
  const agents = useStore((s) => s.agents)
  const conversations = useStore((s) => s.conversations)
  if (!on) return null
  if (failed) return <LoadFailed retry={retry} />
  const byTeam = (grants: AccessGrant[] = []): AccessGrant[] =>
    grants.map((g) => ({ ...g, origins: g.origins.filter((o) => o.from === 'team') })).filter((g) => g.origins.length)
  const [given, rooms] = [byTeam(read?.agents), byTeam(read?.channels)]
  if (!given.length && !rooms.length) return null
  return (
    <div className="teams__adds" role="group" aria-label={L('ui.teams.teamsAlsoGive')}>
      <span className="field__label">{L('ui.teams.teamsAlsoGive')}</span>
      <span className="hint">{L('ui.teams.savingKeepsTeams')}</span>
      {rooms.length > 0 && <Grants title={L('ui.personAccess.channels')} grants={rooms} names={channelNames(conversations)} q="" />}
      {given.length > 0 && <Grants title={L('ui.people.agents')} grants={given} names={agentNames(agents)} q="" />}
    </div>
  )
}
