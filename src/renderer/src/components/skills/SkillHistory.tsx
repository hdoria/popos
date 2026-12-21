import { L } from '../../../../shared/lang'
import { useEffect, useState, type ReactNode } from 'react'
import { agentById, personName, restoreSkill, skillVersions, useStore, type Skill, type SkillVersion } from '../../store'
import { onPostgres, serves } from '../../served'
import { time } from '../ui'
import { Diff } from './SkillDiff'

export function History({ skill }: { skill: Skill }): ReactNode {
  const pg = onPostgres()
  const [versions, setVersions] = useState<SkillVersion[] | 'failed' | null>(null)
  const [showing, setShowing] = useState<number | null>(null)
  const credit = useStore((s) => (by: string) => {
    if (pg || by === 'me') return L('ui.skills.skillHistory.changedByWho', { who: pg ? personName(s, by) : s.me.name })
    return L('ui.skills.skillHistory.changedByAProposalFromWho', { who: agentById(s, by)?.name ?? L('ui.skills.skillHistory.agent') })
  })
  useEffect(() => {
    void skillVersions(skill.id).then(setVersions, () => setVersions('failed'))
  }, [skill.id, skill.updatedAt])
  if (versions === 'failed') return <p className="field__error" role="alert">{L('ui.skills.skillHistory.loadFailed')}</p>
  if (!versions) return <p className="muted small">{L('ui.skills.skillHistory.fetchingTheHistory')}</p>
  if (versions.length === 0) return <p className="muted small">{L('ui.skills.skillHistory.noChangesYetThisIsTheFirst')}</p>
  return (
    <div className="skill__history">
      {versions.map((v) => (
        <div key={v.id}>
          <div className="row row--center small">
            <span className="grow">
              {L('ui.skills.skillHistory.before')} {time(v.at)} <span className="muted">· {credit(v.by)}</span>
            </span>
            <button className="link small" onClick={() => setShowing(showing === v.id ? null : v.id)}>
              {showing === v.id ? L('ui.skills.skillHistory.hide') : L('ui.skills.skillHistory.whatChanged')}
            </button>
            {serves('restoreSkill') && (
              <button className="btn btn--xs" onClick={() => restoreSkill(skill.id, v.id, pg ? skill.updatedAt : undefined)}>
                {L('ui.skills.skillHistory.restoreVersion')}
              </button>
            )}
          </div>
          {showing === v.id && <Diff before={`${v.name}\n${v.description}\n\n${v.body}`} after={`${skill.name}\n${skill.description}\n\n${skill.body}`} />}
        </div>
      ))}
    </div>
  )
}
