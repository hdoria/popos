// "Seus aparelhos": where I am signed in to this Tucano (this computer, a phone, a browser), and "Tirar"
// for each one that isn't the one I am on: it signs out right then.
import { useState, type ReactNode } from 'react'
import { L } from '../../../../../shared/lang'
import type { Device } from '../../../../../shared/types'
import { toast } from '../../../store'
import type { DeviceList } from '../../../use-my-devices'
import { message as errorText } from '../../Invite'
import { Icon } from '../../ui'
import { useNow } from '../hooks'
import { ago } from '../leve-data'
import { Sheet } from './bits'

// A device by the name it was given; the one an invite's link made has none of its own.
export const deviceName = (d: Pick<Device, 'label'>): string => (d.label === 'convite' ? L('ui.leve.team.sharedDevices.browserFromTheInvite') : d.label)

export function SharedDevicesSheet({ devices, retry, disconnect, onClose }: DeviceList & { onClose: () => void }): ReactNode {
  const now = useNow()
  const [busy, setBusy] = useState<string | null>(null)
  const take = (d: Device): void => {
    setBusy(d.id)
    void disconnect(d.id).then(
      () => {
        toast(L('ui.leve.team.sharedDevices.devicenameIsSignedOutOfYour', { deviceName: deviceName(d) }))
        setBusy(null)
      },
      (e: unknown) => {
        toast(errorText(e))
        setBusy(null)
      }
    )
  }
  return (
    <Sheet id="lvt-devices" title={L('ui.leve.team.sharedDevices.yourDevices')} lead={L('ui.leve.team.sharedDevices.whereYouAreSignedInADevice')} onClose={onClose}>
      {retry && (
        <p role="alert" className="lvt-sheet__hint">
          {L('ui.peopleRoles.couldntLoad')}{' '}
          <button type="button" className="lv-link" onClick={retry}>
            {L('ui.peopleRoles.tryAgain')}
          </button>
        </p>
      )}
      {!devices && !retry && <p role="status" className="lvt-sheet__hint">{L('ui.account.loading')}</p>}
      {devices?.length === 0 && !retry && <p className="lvt-sheet__hint">{L('ui.leve.team.sharedDevices.youAreOnlyOnThisDevice')}</p>}
      {devices && devices.length > 0 && (
        <div className="lvt-acc__list">
          {devices.map((d) => (
            <div key={d.id} className="lvt-acc__row">
              <span className="lvt-dev__icon" aria-hidden>
                <Icon name="laptop" size={16} />
              </span>
              <span className="lvt-acc__who">
                <strong>
                  {deviceName(d)}
                  {d.current && <span className="lvt-dev__this">{L('ui.leve.team.sharedDevices.thisOne')}</span>}
                </strong>
                <span>{d.seenAt ? L('ui.leve.team.sharedDevices.lastUsedAgo', { ago: ago(d.seenAt, now) }) : L('ui.leve.team.sharedDevices.neverUsed')}</span>
              </span>
              {!d.current && (
                <button type="button" className="lv-btn lv-btn--small" disabled={busy !== null} onClick={() => take(d)}>
                  {busy === d.id ? L('ui.leve.team.sharedDevices.takingOut') : L('ui.leve.team.sharedDevices.takeOut')}
                </button>
              )}
            </div>
          ))}
        </div>
      )}
      <div className="lv-sheet__actions">
        <button type="button" className="lv-btn lv-btn--go lv-btn--tall" onClick={onClose}>
          {L('ui.leve.team.sharedDevices.done')}
        </button>
      </div>
    </Sheet>
  )
}
