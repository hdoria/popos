// My own picture in the profile: shown where my initials were, with picking another and taking it off. The same row on
// the SQLite core's people page (People.tsx) and on PostgreSQL's (PeopleRoles.tsx); the picking and the shrink are
// useMyPicture's (PersonPicture.tsx). Only my own: no one sets someone else's.
import type { ReactNode } from 'react'
import { L } from '../../../shared/lang'
import { initials } from '../store'
import { useMyPicture } from './PersonPicture'
import { MeAvatar } from './ui'

export function MyPictureRow({ name }: { name: string }): ReactNode {
  const photo = useMyPicture()
  return (
    <div className="row row--center me-photo">
      <MeAvatar initials={initials(name)} picture={photo.picture} size={52} />
      <div className="grow">
        <strong>{L('ui.people.yourPicture')}</strong>
        <p className="muted small">{L('ui.people.showsInPlaceOfYourInitials')}</p>
      </div>
      <button className="btn btn--sm" onClick={photo.pick}>
        {photo.picture ? L('ui.people.change') : L('ui.people.pickAPicture')}
      </button>
      {photo.picture && (
        <button className="btn btn--sm btn--ghost" onClick={photo.clear}>
          {L('ui.people.remove2')}
        </button>
      )}
      {photo.field}
    </div>
  )
}
