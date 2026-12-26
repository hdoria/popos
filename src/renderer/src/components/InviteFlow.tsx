// Inviting someone, in Completo: one window (the team's name the first time, then whom for, what they do,
// their role and what they see), then the invite ready to send (its message, on WhatsApp, by e-mail or
// copied); an invite not used yet gets another link or is taken back; and the card that says someone came in.
import { useEffect, useState, type ReactNode } from 'react'
import { L, locale } from '../../../shared/lang'
import { EVERYTHING, restricted } from '../../../shared/access'
import { accountEmail } from '../../../shared/account-email'
import type { InviteMail } from '../../../shared/administration'
import {
  accountEnabled,
  amOwner,
  createInvite,
  getState,
  initials,
  inviteFor,
  inviteLink,
  isLeve,
  joinedNoticeSeen,
  openDialog,
  openExternal,
  openPair,
  renewInvite,
  reportAdmin,
  revokeInvite,
  roleLabel,
  toast,
  updateSettings,
  useStore,
  type Invite,
  type PersonAccess
} from '../store'
import { onPostgres, serves } from '../served'
import { inviteSubject, inviteText, mailtoUrl, whatsappUrl } from '../invite-share'
import { radioKeys } from '../radio-keys'
import { confirmDialog } from './Dialogs'
import { Modal } from './Modal'
import { AccessChoice, PersonAccessDialog } from './PersonAccess'
import { MemberAccessDialog } from './MemberAccess'
import { useWorkspacePicture } from './PersonPicture'
import { WorkspaceMark } from './Workspaces'
import { Icon, MeAvatar } from './ui'
import { message } from './Invite'


// The windows of inviting (the store's dialog): the invite, the invite ready to send, and what a member sees
// (from the "entrou no time" card). Apart from Dialogs.tsx, which this file asks to confirm things.
export function InviteDialogs(): ReactNode {
  const dialog = useStore((s) => s.dialog)
  const person = useStore((s) => (s.dialog?.kind === 'person-access' ? s.people.find((p) => p.id === (s.dialog as { personId: string }).personId) : undefined))
  const admin = useStore(reportAdmin)
  const stale = onPostgres() && dialog?.kind === 'person-access' && (!admin || person?.role !== 'member' || !serves('setPersonAccess'))
  useEffect(() => {
    if (stale) openDialog(null)
  }, [stale])
  const close = (): void => openDialog(null)
  if (stale) return null
  if (dialog?.kind === 'invite' && serves('createInvite')) return <InviteDialog onClose={close} />
  if (dialog?.kind === 'invite-ready') return <InviteReadyDialog link={dialog.link} {...(dialog.name ? { name: dialog.name } : {})} {...(dialog.email ? { email: dialog.email } : {})} summary={dialog.summary} onClose={close} />
  if (dialog?.kind === 'person-access' && person) return onPostgres()
    ? <MemberAccessDialog key={person.id} person={person} onClose={() => getState().dialog === dialog && close()} />
    : <PersonAccessDialog key={person.id} person={person} onClose={close} />
  return null
}

// "Membro · cuida do comercial · vê tudo": an invite (or whoever came in with one) in a line.
export const inviteSummary = (role: 'admin' | 'member', about: string, picked: boolean): string =>
  [roleLabel(role), about.trim(), role === 'admin' || !picked ? L('ui.invite.seesEverything') : L('ui.invite.seesWhatYouPicked')].filter(Boolean).join(' · ')

// Another link for an invite no one used yet, shown ready to send (the old one stops working).
export const renewAndShow = (i: Invite): Promise<void> =>
  renewInvite(i.id).then(
    (r) => openDialog({ kind: 'invite-ready', link: inviteLink(r.code), ...(i.name ? { name: i.name } : {}), summary: inviteSummary(i.role, i.about, i.access?.mode === 'picked') }),
    (e: unknown) => toast(message(e))
  )

// Taking an invite back, after asking: its link stops working.
export const cancelInvite = (i: Invite): Promise<void> =>
  confirmDialog({
    title: L('ui.invite.cancelTheInviteFor', { name: inviteFor(i), hasName: !!inviteFor(i) }),
    body: L('ui.invite.theLinkStopsWorking'),
    confirm: L('ui.invite.cancelInvite'),
    danger: true
  }).then((ok) => {
    if (ok) void revokeInvite(i.id).catch((e: unknown) => toast(message(e)))
  })

// "Enviado hoje · vale até 17/12". One this server emails says apart whether it was sent: "Criado hoje".
export function inviteDates(i: Pick<Invite, 'createdAt' | 'expiresAt'> & { mail?: InviteMail }, now = Date.now()): string {
  const day = (t: number): string => new Date(t).toLocaleDateString(locale(), { day: '2-digit', month: '2-digit' })
  const today = new Date(i.createdAt).toDateString() === new Date(now).toDateString()
  const until = day(i.expiresAt)
  return i.mail === undefined ? L('ui.invite.sentValidUntil', { today, sent: day(i.createdAt), until }) : L('ui.invite.madeValidUntil', { made: day(i.createdAt), today, until })
}

// The one window: the team's name first while it has none (it goes on the invite and atop everyone's
// sidebar), then the invite. Made, it becomes the invite ready to send.
export function InviteDialog({ onClose }: { onClose: () => void }): ReactNode {
  const ask = useStore((s) => !s.settings.workspaceLabel?.trim() && !s.settings.onboarding?.teamNameSkipped)
  const [step, setStep] = useState<'team' | 'invite'>(ask ? 'team' : 'invite')
  return step === 'team' ? <TeamNameStep onNext={() => setStep('invite')} onClose={onClose} /> : <InviteForm onClose={onClose} />
}

function TeamNameStep({ onNext, onClose }: { onNext: () => void; onClose: () => void }): ReactNode {
  const [name, setName] = useState('')
  const pic = useWorkspacePicture()
  const next = (): void => {
    if (!name.trim()) return
    updateSettings({ workspaceLabel: name.trim() })
    onNext()
  }
  // Not asked again (it stays in Configurações › Geral).
  const skip = (): void => {
    updateSettings({ onboarding: { ...(getState().settings.onboarding ?? { done: true }), teamNameSkipped: true } })
    onNext()
  }
  return (
    <Modal usage="invite" title={L('ui.invite.whatsTheTeamCalled')} onClose={onClose} className="invite-dialog">
      <p className="invite-dialog__eyebrow">{L('ui.invite.beforeTheFirstInvite')}</p>
      <p className="small modal__lead">{L('ui.invite.itShowsOnTheInviteAndAtTheTop')}</p>
      <div className="invite-team">
        <WorkspaceMark key={pic.picture ?? ''} className="workspace__logo invite-team__mark" name={name.trim() || '?'} picture={pic.picture} />
        <label className="field grow">
          <span className="field__label">{L('ui.invite.companyOrTeamName')}</span>
          <input autoFocus value={name} maxLength={60} placeholder={L('ui.invite.eGCostaLima')} onChange={(e) => setName(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && next()} />
        </label>
      </div>
      <div>
        <button className="btn btn--sm" onClick={pic.pick}>
          <Icon name="image" size={14} /> {pic.picture ? L('ui.invite.changeThePicture') : L('ui.invite.chooseAPicture')}
        </button>
        {pic.field}
      </div>
      <footer className="modal__foot">
        <span className="grow" />
        <button className="btn btn--ghost btn--sm" onClick={skip}>
          {L('ui.invite.notNow')}
        </button>
        <button className="btn btn--primary btn--sm" disabled={!name.trim()} onClick={next}>
          {L('ui.invite.continue')}
        </button>
      </footer>
    </Modal>
  )
}

function InviteForm({ onClose }: { onClose: () => void }): ReactNode {
  const owner = useStore(amOwner)
  const team = useStore((s) => s.settings.workspaceLabel?.trim() ?? '')
  const [name, setName] = useState('')
  const [email, setEmail] = useState('')
  const required = accountEnabled()
  const missing = required && !accountEmail(email)
  const [about, setAbout] = useState('')
  const [role, setRole] = useState<'member' | 'admin'>('member')
  const [access, setAccess] = useState<PersonAccess>(EVERYTHING)
  const [choosing, setChoosing] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const picked = role === 'member' && access.mode === 'picked'
  const make = (): void => {
    if (busy || missing) return
    setBusy(true)
    setError('')
    void createInvite({ role, ...(required ? { email: email.trim() } : {}), about: about.trim(), name: name.trim(), ...(picked ? { access } : {}) }).then(
      (r) => openDialog({ kind: 'invite-ready', link: inviteLink(r.code), ...(name.trim() ? { name: name.trim() } : {}), summary: inviteSummary(role, about, picked) }),
      (e: unknown) => (setError(message(e)), setBusy(false))
    )
  }
  const roles = owner ? (['member', 'admin'] as const) : (['member'] as const)
  return (
    <Modal usage="invite" title={L('ui.invite.inviteTo', { team, hasTeam: !!team })} onClose={onClose} className="invite-dialog">
      {required && (
        <label className="field">
          <span className="field__label">{L('ui.invite.email')}</span>
          <input autoFocus type="email" required value={email} maxLength={254} onChange={(e) => (setEmail(e.target.value), setError(''))} />
          <small className="hint">{L('ui.account.invite')}</small>
        </label>
      )}
      <div className="grid2">
        <label className="field">
          <span className="field__label">{L('ui.invite.name')}</span>
          <input autoFocus={!required} value={name} maxLength={60} placeholder={L('ui.invite.eGJulia')} onChange={(e) => (setName(e.target.value), setError(''))} />
          <span className="hint">{L('ui.invite.theyConfirmItWhenTheyJoin')}</span>
        </label>
        <label className="field">
          <span className="field__label">{L('ui.invite.whatTheyDo')}</span>
          <input value={about} maxLength={200} placeholder={L('ui.invite.eGHandlesFinance')} onChange={(e) => setAbout(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && make()} />
          <span className="hint">{L('ui.invite.theAgentsReadItToKnow')}</span>
        </label>
      </div>
      <div className="field">
        <span className="field__label" id="invite-role">
          {L('ui.invite.role')}
        </span>
        <div className={`choices ${roles.length > 1 ? 'invite-roles' : ''}`} role="radiogroup" {...radioKeys('picks')} aria-labelledby="invite-role">
          {roles.map((r) => (
            <button key={r} type="button" role="radio" aria-checked={role === r} className={`choice ${role === r ? 'is-on' : ''}`} onClick={() => setRole(r)}>
              <b>{roleLabel(r)}</b>
              <small>{r === 'admin' ? L('ui.invite.alsoLooksAfterAgentsConnectors') : L('ui.invite.talksToTheAgentsMakesChannels')}</small>
            </button>
          ))}
        </div>
      </div>
      {role === 'admin' ? (
        <div className="invite-sees">
          <span className="grow">
            <span className="field__label">{L('ui.invite.whatTheySee')}</span>
            <span className="invite-sees__what">{L('ui.invite.adminsAlwaysSeeEverything')}</span>
          </span>
        </div>
      ) : choosing ? (
        <div className="field">
          <span className="field__label">{L('ui.invite.whatTheySee')}</span>
          <AccessChoice value={access} onChange={setAccess} />
        </div>
      ) : (
        <div className="invite-sees">
          <span className="grow">
            <span className="field__label">{L('ui.invite.whatTheySee')}</span>
            <span className="invite-sees__what">{L('ui.invite.everythingAllAgentsAndChannels')}</span>
          </span>
          <button type="button" className="text-btn invite-sees__pick" onClick={() => setChoosing(true)}>
            {L('ui.invite.choose')}
          </button>
        </div>
      )}
      {error && <p className="note note--error">{error}</p>}
      <footer className="modal__foot">
        <span className="grow" />
        <button className="btn btn--ghost btn--sm" onClick={onClose}>
          {L('ui.invite.cancel')}
        </button>
        <button className="btn btn--primary btn--sm" disabled={busy || missing} onClick={make}>
          {L('ui.invite.createInvite')}
        </button>
      </footer>
    </Modal>
  )
}

// The invite made (or another link for it): its message, which may be changed, sent on WhatsApp, by e-mail
// or copied; or just the link. The link is shown this once: the engine keeps only what proves it. `email`: whom
// this server is emailing the invite to, without the link, or couldn't.
export function InviteReadyDialog({ link, name, summary, email, onClose }: { link: string; name?: string; summary: string; email?: { mail: InviteMail; to: string }; onClose: () => void }): ReactNode {
  const team = useStore((s) => s.settings.workspaceLabel?.trim() ?? '')
  const [text, setText] = useState(() => inviteText({ link, ...(name ? { name } : {}), team }))
  const [copied, setCopied] = useState(false)
  const copy = (what: string, done: () => void): void =>
    void navigator.clipboard.writeText(what).then(done, () => toast(L('ui.invite.iCouldntCopySelectTheLink')))
  return (
    <Modal usage="invite_ready" title={L('ui.invite.inviteReady', { name: name ?? '', hasName: !!name })} onClose={onClose} className="invite-dialog invite-ready">
      <p className="invite-ready__head">
        <span className="invite-ready__check" aria-hidden>
          <Icon name="check" size={14} />
        </span>
        <span className="muted small">{summary}</span>
      </p>
      {email && (
        <p className={email.mail === 'failed' ? 'note note--error' : 'note'} role="status">
          {email.mail === 'failed' ? L('ui.invite.emailFailed', { email: email.to }) : L('ui.invite.emailWaiting', { email: email.to })}
        </p>
      )}
      <label className="field">
        <span className="field__label">{L('ui.invite.theMessage')}</span>
        <textarea className="invite-ready__text" rows={4} value={text} onChange={(e) => setText(e.target.value)} />
        <span className="hint">{L('ui.invite.youCanChangeTheText')}</span>
      </label>
      <div className="invite-share">
        <button className="btn" onClick={() => openExternal(whatsappUrl(text))}>
          <Icon name="bubble" size={15} /> {L('ui.invite.whatsapp')}
        </button>
        <button className="btn" onClick={() => openExternal(mailtoUrl(inviteSubject(team), text))}>
          <Icon name="mail" size={15} /> {L('ui.invite.email')}
        </button>
        <button className="btn btn--primary" onClick={() => copy(text, () => (setCopied(true), setTimeout(() => setCopied(false), 1600)))}>
          <Icon name={copied ? 'check' : 'copy'} size={15} /> {copied ? L('ui.invite.copied') : L('ui.invite.copy')}
        </button>
      </div>
      <button type="button" className="text-btn invite-ready__link" onClick={() => copy(link, () => toast(L('ui.invite.linkCopied')))}>
        <Icon name="link" size={13} /> {L('ui.invite.copyJustTheLink')}
      </button>
      <div className="invite-ready__note">
        <strong>{L('ui.invite.theLinkWorksFor7Days')}</strong>
        <span className="muted">{L('ui.invite.lostItInPeople')}</span>
      </div>
      <footer className="modal__foot">
        <span className="grow" />
        <button className="btn btn--primary btn--sm" onClick={onClose}>
          {L('ui.invite.done')}
        </button>
      </footer>
    </Modal>
  )
}

// "<Nome> entrou no time": whoever came in with an invite I made (the inbox keeps it two weeks), one at a
// time, the newest first, until dismissed. Dar oi opens our conversation; Ver o acesso, what they see.
export function JoinedNotice(): ReactNode {
  const joined = useStore((s) => s.inbox.joined)
  const people = useStore((s) => s.people)
  const admin = useStore(reportAdmin)
  const leve = useStore(isLeve)
  const [gone, setGone] = useState<string[]>([])
  const [busy, setBusy] = useState(false)
  if (leve || !serves('inbox', 'joinedNoticeSeen')) return null
  const pg = onPostgres()
  const next = [...(joined ?? [])].sort((a, b) => b.at - a.at).find((j) => (pg || !gone.includes(j.personId)) && people.some((p) => p.id === j.personId))
  const person = next && people.find((p) => p.id === next.personId)
  if (!next || !person) return null
  const dismiss = async (sayHi = false): Promise<void> => {
    if (!pg) {
      setGone((g) => [...g, person.id])
      void joinedNoticeSeen(person.id).catch(() => undefined)
      if (sayHi) void openPair(person.id).catch((e: unknown) => toast(message(e)))
      return
    }
    setBusy(true)
    try {
      // An existing pair can open even when the server refuses to create a new one.
      if (sayHi) await openPair(person.id)
      if (getState().inbox.joined?.some(j => j.personId === person.id && j.at === next.at)) await joinedNoticeSeen(person.id)
    } catch (e) {
      toast(message(e))
    } finally {
      setBusy(false)
    }
  }
  const role = person.role === 'owner' ? 'member' : person.role
  // A member's roster omits everyone else's grants. Missing access does not mean unrestricted.
  const summary = pg && !admin ? [roleLabel(person.role), person.about.trim()].filter(Boolean).join(' · ') : inviteSummary(role, person.about, restricted(person))
  const seeAccess = admin && person.role === 'member' && serves('setPersonAccess')
  return (
    <div className="joined-card" role="status">
      <div className="joined-card__who">
        <MeAvatar initials={initials(person.name)} picture={person.picture} size={40} />
        <div className="grow joined-card__text">
          <strong>{next.restored ? L('ui.invite.nameIsBack', { name: person.name }) : L('ui.invite.nameJoinedTheTeam', { name: person.name })}</strong>
          <span className="muted small">{summary}</span>
        </div>
        <button className="icon-btn icon-btn--sm" title={L('ui.modal.close')} aria-label={L('ui.modal.close')} disabled={busy} onClick={() => void dismiss()}>
          <Icon name="x" size={14} />
        </button>
      </div>
      {(serves('openPair') || seeAccess) && (
        <div className="joined-card__actions">
          {serves('openPair') && (
            <button className="btn btn--primary btn--sm" disabled={busy} onClick={() => void dismiss(true)}>
              {L('ui.invite.sayHi')}
            </button>
          )}
          {seeAccess && (
            <button className="btn btn--sm" disabled={busy} onClick={() => { void dismiss(); openDialog({ kind: 'person-access', personId: person.id }) }}>
              {L('ui.invite.seeTheirAccess')}
            </button>
          )}
        </div>
      )}
    </div>
  )
}
