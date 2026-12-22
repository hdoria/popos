// Suspended accounts in People and roles (docs/postgres-suspension.md): the confirmation that says what a suspension
// stops and what it keeps, the accounts suspended now and the link that lets a reactivated person in again.
import { useState, type ReactNode } from 'react'
import { L, locale } from '../../../shared/lang'
import type { AccessView, PersonAdmin } from '../../../shared/administration'
import { mayAct, mayReactivate, type PersonView } from '../../../shared/people-view'
import type { PairingLink } from '../../../shared/servers'
import { call } from '../rpc'
import { onPostgres, serves } from '../served'
import { initials, roleLabel, toast } from '../store'
import { confirmDialog } from './Dialogs'
import { message } from './Invite'
import { Modal } from './Modal'
import { Card } from './Pages'
import { PersonAvatar } from './PersonPicture'
import { Icon } from './ui'

export const suspends = (): boolean => onPostgres() && serves('suspendPerson', 'reactivatePerson')

// Asked, then done. Whether the account is suspended now.
export async function suspend(access: AccessView, p: PersonView): Promise<boolean> {
  const { name } = p
  const ok = await confirmDialog({
    title: L('ui.suspension.confirmTitle', { name }),
    body: [L('ui.suspension.accessEnds', { name }), L('ui.suspension.workStops'), L('ui.suspension.kept'), ...(mayReactivate(access, p) ? [] : [L('ui.suspension.whoReactivates')])].join('\n\n'),
    confirm: L('ui.suspension.confirm'),
    danger: true
  })
  if (!ok) return false
  return call('suspendPerson', { id: p.id }).then(
    () => (toast(L('ui.suspension.done', { name })), true),
    (e: unknown) => (toast(message(e)), false)
  )
}

// `onOpen`: called once the link's window closes, with whose account opened again.
export function SuspendedCard({ access, people, remove, onOpen }: { access: AccessView; people: PersonAdmin[]; remove: (p: PersonAdmin) => void; onOpen: (id: string) => void }): ReactNode {
  const [busy, setBusy] = useState<string | null>(null)
  // Kept here, not in the row: the account leaves this list as soon as it opens.
  const [link, setLink] = useState<{ id: string; name: string; to: PairingLink } | null>(null)
  const reactivate = (p: PersonAdmin): void => {
    setBusy(p.id)
    void call('reactivatePerson', { id: p.id })
      .then((to) => setLink({ id: p.id, name: p.name, to }), (e: unknown) => toast(message(e)))
      .finally(() => setBusy(null))
  }
  return (
    <>
      {people.length > 0 && (
        <Card title={L('ui.suspension.accounts')} lead={L('ui.suspension.accountsLead')}>
          {people.some((p) => !mayReactivate(access, p)) && <p className="muted small">{L('ui.suspension.whoReactivates')}</p>}
          <div className="table people-roles__suspended">
            {people.map((p) => (
              <div key={p.id} className="table__row people-roles__person" data-suspended={p.name} data-person-id={p.id} role="group" aria-label={`${p.name}, ${L('ui.suspension.suspended')}`} tabIndex={-1}>
                <PersonAvatar id={p.id} initials={initials(p.name)} size={30} />
                <div className="grow person-row__who">
                  <strong>{p.name}</strong>
                  <span className="muted small">{L('ui.suspension.noAccess')}</span>
                </div>
                <div className="people-roles__actions">
                  <span className="tag tag--warn">{L('ui.suspension.suspended')}</span>
                  <span className="tag">{roleLabel(p.role)}</span>
                  {mayReactivate(access, p) && (
                    <button className="btn btn--sm" disabled={busy === p.id} aria-label={L('ui.suspension.reactivateName', { name: p.name })} onClick={() => reactivate(p)}>
                      {L('ui.dialogs.reactivate')}
                    </button>
                  )}
                  {mayAct(access, p, 'manage_members') && (
                    <button className="btn btn--ghost btn--sm" disabled={busy === p.id} aria-label={L('ui.people.removeName2', { name: p.name })} onClick={() => remove(p)}>
                      {L('ui.people.remove')}
                    </button>
                  )}
                </div>
              </div>
            ))}
          </div>
        </Card>
      )}
      {link && <NewLinkDialog name={link.name} to={link.to} onClose={() => (setLink(null), onOpen(link.id))} />}
    </>
  )
}

// The server keeps only what proves the link, so it is shown this once.
function NewLinkDialog({ name, to, onClose }: { name: string; to: PairingLink; onClose: () => void }): ReactNode {
  const [copied, setCopied] = useState(false)
  const copy = (): void =>
    void navigator.clipboard.writeText(to.browser).then(() => (setCopied(true), setTimeout(() => setCopied(false), 1600)), () => toast(L('ui.invite.iCouldntCopySelectTheLink')))
  const until = new Date(to.expiresAt).toLocaleString(locale(), { dateStyle: 'medium', timeStyle: 'short' })
  return (
    <Modal title={L('ui.suspension.linkTitle', { name })} onClose={onClose}>
      <p className="small modal__lead">{L('ui.suspension.sendLink', { name, until })}</p>
      <div className="people-roles__link">
        <input readOnly autoFocus aria-label={L('ui.suspension.linkLabel', { name })} value={to.browser} onFocus={(e) => e.target.select()} />
        <button className="btn btn--primary" onClick={copy}>
          <Icon name={copied ? 'check' : 'copy'} size={15} /> <span aria-live="polite">{copied ? L('ui.invite.copied') : L('ui.invite.copy')}</span>
        </button>
      </div>
      <p className="small modal__lead">{L('ui.suspension.anyoneWithLink', { name })}</p>
      <p className="small modal__lead">{L('ui.suspension.routinesPaused', { name })}</p>
      <footer className="modal__foot">
        <span className="grow" />
        <button className="btn btn--sm" onClick={onClose}>
          {L('ui.invite.done')}
        </button>
      </footer>
    </Modal>
  )
}
