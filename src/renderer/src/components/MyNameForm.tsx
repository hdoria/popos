// My own name (what the agents call me) and what I do, saved together with setMyName: the profile's form, the same
// on the SQLite core's people page (People.tsx) and on PostgreSQL's (PeopleRoles.tsx). The fields start over from what
// the server says of me whenever it changes (a save here, or one from another of my pages).
import { useEffect, useState, type ReactNode } from 'react'
import { L } from '../../../shared/lang'
import type { Person } from '../../../shared/types'
import { setMyName } from '../store'
import { message } from './Invite'
import { Field } from './Pages'

export function MyNameForm({ me }: { me: Pick<Person, 'name' | 'about'> }): ReactNode {
  const [name, setName] = useState(me.name)
  const [about, setAbout] = useState(me.about)
  const [saved, setSaved] = useState(false)
  const [error, setError] = useState('')
  useEffect(() => {
    setName(me.name)
    setAbout(me.about)
  }, [me.name, me.about])
  const dirty = name.trim() !== me.name || about.trim() !== me.about
  const save = (): void =>
    void setMyName(name.trim(), about.trim()).then(
      () => (setSaved(true), setError(''), setTimeout(() => setSaved(false), 1600)),
      (e: unknown) => setError(message(e))
    )
  return (
    <>
      <div className="grid2">
        <Field label={L('ui.people.whatTheAgentsCallYou')}>
          <input value={name} maxLength={60} onChange={(e) => setName(e.target.value)} />
        </Field>
        <Field label={L('ui.people.whatYouDo')} hint={L('ui.people.agentsReadThisToKnowWhoThey')}>
          <input value={about} maxLength={200} placeholder={L('ui.people.eGHandlesFinance')} onChange={(e) => setAbout(e.target.value)} />
        </Field>
      </div>
      <div className="row row--end">
        {error && <span className="note note--error">{error}</span>}
        {saved && <span className="note note--ok">{L('ui.people.saved')}</span>}
        <button className="btn btn--sm" disabled={!dirty || !name.trim()} onClick={save}>
          {L('ui.people.save')}
        </button>
      </div>
    </>
  )
}
