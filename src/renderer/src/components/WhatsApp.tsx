// Team numbers on People and roles (PostgreSQL) and Settings › Phone (legacy).
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactNode } from 'react'
import { L } from '../../../shared/lang'
import type { Method, Params, Result } from '../../../shared/rpc'
import { ALL_CHATS, clampSettings, phoneDigits, type WhatsAppAccess, type WhatsAppChat, type WhatsAppNumber, type WhatsAppSettings, type WhatsAppState } from '../../../shared/whatsapp'
import { call as rpc } from '../rpc'
import { serves } from '../served'
import { toast, useStore, type Agent } from '../store'
import { confirmDialog } from './Dialogs'
import { Modal } from './Modal'
import { Card } from './Pages'
import { Qr } from './People'
import { AddNumber, ChatPicker } from './WhatsAppAdd'
import { CloudCard } from './WhatsAppCloud'
import { AccessCard, BanRisk, DraftText, InboundCard, LimitsCard, StatusTag, TeamSession, WaIcon, errText, phoneText, useWhatsApp } from './WhatsAppParts'
import { AgentAvatar, Icon } from './ui'

// People and roles mounts this only while the server confirms the reader is an admin.
// A possible loss of access anywhere (even in the picker) discards the entire panel. Retry only reads.
export function TeamWhatsApp(): ReactNode {
  const [failed, setFailed] = useState('')
  if (!failed) return <VerifiedNumbers fail={setFailed} />
  return (
    <Card title={L('ui.whatsApp.whatsappNumbers')}>
      <p className="note note--error" role="alert">{failed}</p>
      <button className="btn" onClick={() => setFailed('')}>{L('ui.whatsApp.tryAgain')}</button>
    </Card>
  )
}

function VerifiedNumbers({ fail }: { fail: (message: string) => void }): ReactNode {
  const live = useRef(true)
  useLayoutEffect(() => {
    live.current = true
    return () => { live.current = false }
  }, [])
  // Queued saves and follow-up reads must not continue under another session.
  const call = useCallback(async <M extends Method,>(method: M, ...params: Params<M> extends undefined ? [] : [Params<M>]): Promise<Result<M>> => {
    if (!live.current) throw new Error()
    try {
      const p = params[0]
      if (method !== 'whatsappAdd' && method !== 'whatsappState' && (!p || typeof p !== 'object' || !('revision' in p) || !p.revision))
        throw new Error(L('shared.whatsapp.changed'))
      const result = await rpc(method, ...params)
      if (!live.current) throw new Error()
      return result
    } catch (error) {
      // A full installation can say so in the add form without discarding the draft.
      if (method === 'whatsappAdd' && error instanceof Error && error.message === L('shared.whatsapp.noQrSlot')) throw error
      if (live.current) fail(error instanceof Error && error.message === L('shared.whatsapp.changed') ? error.message : L('ui.peopleRoles.couldntLoad'))
      live.current = false
      throw new Error(L('ui.peopleRoles.couldntLoad'))
    }
  }, [fail])
  return <TeamSession.Provider value={call}><WhatsAppPane /></TeamSession.Provider>
}

// Keep confirmations with this number. Revocation or reuse of its slot hides the name too.
type Question = Parameters<typeof confirmDialog>[0] & { answer: (ok: boolean) => void }

function useNumberConfirmation(readOnly: boolean, revision?: string) {
  const [question, setQuestion] = useState<Question | null>(null)
  useLayoutEffect(() => { setQuestion(null) }, [revision])
  const ask: typeof confirmDialog = (options) => new Promise((answer) => setQuestion({ ...options, answer }))
  const close = (ok: boolean): void => {
    question?.answer(ok)
    setQuestion(null)
  }
  const modal = question && (
    <Modal title={question.title} onClose={() => close(false)}>
      <p className="small modal__lead">{question.body}</p>
      <footer className="modal__foot">
        <button className="btn btn--ghost" autoFocus onClick={() => close(false)}>{L('ui.whatsApp.cancel')}</button>
        <button className={question.danger ? 'btn btn--danger' : 'btn btn--primary'} onClick={() => close(true)}>{question.confirm}</button>
      </footer>
    </Modal>
  )
  return { confirm: readOnly ? ask : confirmDialog, modal }
}

const numberKey = (n: WhatsAppNumber) => `${n.id}:${n.createdAt}`
// Connection status can change during a save without changing the linked account.
const accountKey = (n: WhatsAppNumber) => `${numberKey(n)}:${n.phone}`
const writeBatch = (revision?: string) => ({ last: revision, revisions: new Set([revision]), pending: 0 })

// `onOpen`: told when one number's screen opens or closes, so the tab can show it alone.
export function WhatsAppPane({ onOpen }: { onOpen?: (open: boolean) => void }): ReactNode {
  const { call, readOnly } = useWhatsApp()
  const rev = useStore((s) => s.whatsappRev)
  const agents = useStore((s) => s.agents)
  const [state, setState] = useState<WhatsAppState | null>(null)
  const [error, setError] = useState('')
  const [openKey, setOpenKey] = useState<string | null>(null)
  const [adding, setAdding] = useState(false)
  const seq = useRef(0)

  // The latest answer wins: two reads in a row can come back in the other order.
  const load = useCallback(async (): Promise<void> => {
    const mine = ++seq.current
    try {
      const next = await call('whatsappState')
      if (mine !== seq.current) return
      setState(readOnly ? { numbers: next.numbers.filter((n) => n.kind === 'qr') } : next)
      setError('')
    } catch (e) {
      if (mine === seq.current) setError(errText(e))
    }
  }, [call, readOnly])
  useEffect(() => {
    void load()
  }, [rev, load])

  // A slot can be removed and reused from another window. Its replacement starts on the list.
  useEffect(() => {
    if (openKey && state && !state.numbers.some((n) => numberKey(n) === openKey)) setOpenKey(null)
  }, [state, openKey])

  const replace = useCallback((n: WhatsAppNumber): void => {
    setState((s) => (s ? { ...s, numbers: s.numbers.map((x) => (x.id === n.id ? n : x)) } : s))
  }, [])

  const open = openKey ? state?.numbers.find((n) => numberKey(n) === openKey) : undefined
  const isOpen = !!open
  useEffect(() => {
    onOpen?.(isOpen)
    return () => onOpen?.(false)
  }, [isOpen, onOpen])
  if (!state)
    return error ? (
      <Card title={L('ui.whatsApp.whatsappNumbers')}>
        <p className="note note--error" role="alert">{error}</p>
        <button className="btn" onClick={() => void load()}>{L('ui.whatsApp.tryAgain')}</button>
      </Card>
    ) : (
      <Card title={L('ui.whatsApp.whatsappNumbers')} lead={L('ui.whatsApp.loadingYourNumbers')}>
        <div className="wa-skeleton" aria-hidden />
        <div className="wa-skeleton" aria-hidden />
      </Card>
    )

  if (open) {
    // A new account on the same slot starts with no draft or contact selection.
    const account = readOnly ? accountKey(open) : openKey
    return <NumberScreen key={account} n={open} agents={agents} replace={replace} reload={load} loadError={error} onBack={() => setOpenKey(null)} />
  }

  const add = serves('whatsappAdd') && (
    <button className="btn btn--primary btn--sm" onClick={() => setAdding(true)}>
      <Icon name="plus" size={14} />
      {L('ui.whatsApp.addANumber')}
    </button>
  )
  return (
    <>
      {error && (
        <div className="note note--error" role="alert">
          <p>{error}</p>
          <button className="btn btn--sm" onClick={() => void load()}>{L('ui.whatsApp.tryAgain')}</button>
        </div>
      )}
      <Card title={L('ui.whatsApp.whatsappNumbers')} lead={readOnly ? L('ui.whatsApp.teamNumbersLead') : L('ui.whatsApp.giveYourAgentsANumberEach')} action={state.numbers.length > 0 ? add : undefined}>
        {state.numbers.length === 0 ? (
          <div className="empty empty--card wa-empty">
            <span className="wa-mark"><WaIcon size={22} /></span>
            <p><strong>{L('ui.whatsApp.noNumberYet')}</strong></p>
            {!readOnly && <p className="muted">{L('ui.whatsApp.yourAgentsCanReadAndAnswer')}</p>}
            <div className="wa-empty__go">{add}</div>
          </div>
        ) : (
          <div className="table">
            {state.numbers.map((n) => (
              <NumberRow key={numberKey(n)} n={n} agents={agents} onOpen={() => setOpenKey(numberKey(n))} onChanged={load} />
            ))}
          </div>
        )}
        <p className="hint">
          <Icon name="shield" size={13} />
          {readOnly ? L('ui.whatsApp.readOnlyNotice') : L('ui.whatsApp.messagesAreKeptInTucanoOnly')}
        </p>
      </Card>
      {adding && (
        <AddNumber
          onClose={() => setAdding(false)}
          onAdded={(n) => {
            setState((s) => (s ? { ...s, numbers: [...s.numbers.filter((x) => x.id !== n.id), n] } : s))
            setAdding(false)
            setOpenKey(numberKey(n))
            void load()
          }}
        />
      )}
    </>
  )
}

// ---------- the list ----------

function NumberRow({ n, agents, onOpen, onChanged }: { n: WhatsAppNumber; agents: Agent[]; onOpen: () => void; onChanged: () => Promise<void> }): ReactNode {
  const { call, readOnly, target } = useWhatsApp()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const off = n.status === 'disconnected'
  const everyone = n.access.some((a) => a.chat === ALL_CHATS)
  const chatCount = new Set(n.access.filter((a) => a.chat !== ALL_CHATS).map((a) => a.chat)).size
  const who = [...new Set(n.access.map((a) => a.agentId))].flatMap((id) => agents.filter((a) => a.id === id))
  const usage = everyone
    ? L('ui.whatsApp.whoeverWritesToTheNumber')
    : chatCount > 0
      ? L('ui.whatsApp.chatcountConversationsAllowed', { chatCount })
      : L('ui.whatsApp.noConversationAllowedYet')
  const reconnect = async (): Promise<void> => {
    setBusy(true)
    setError('')
    try {
      await call('whatsappConnect', target(n))
      if (readOnly) await onChanged()
      else void onChanged()
      // A number shows its code only inside its own screen, so the person lands there.
      onOpen()
    } catch (e) {
      setError(errText(e))
    } finally {
      setBusy(false)
    }
  }
  const key = (e: KeyboardEvent<HTMLDivElement>): void => {
    if (e.target === e.currentTarget && (e.key === 'Enter' || e.key === ' ')) {
      e.preventDefault()
      onOpen()
    }
  }
  return (
    <div className="table__row table__row--btn wa-row" role="button" tabIndex={0} onClick={onOpen} onKeyDown={key}>
      <span className={`wa-mark ${off ? 'wa-mark--off' : ''}`}><WaIcon /></span>
      <div className="grow">
        <div className="row wa-wrap wa-row__title">
          <strong>{n.name}</strong>
          <StatusTag n={n} />
        </div>
        {n.description && <div className="muted small">{n.description}</div>}
        {off && n.error && <div className="small wa-row__error">{n.error}</div>}
        {error && <div className="small wa-row__error" role="alert">{error}</div>}
        <div className="muted small wa-row__meta">{[phoneText(n.phone), usage].filter(Boolean).join(' · ')}</div>
      </div>
      {who.length > 0 && (
        <span className="stack" aria-label={who.map((a) => a.name).join(', ')}>
          {who.slice(0, 4).map((a) => (
            <span className="stack__item" key={a.id} title={a.name}><AgentAvatar agent={a} size={22} still /></span>
          ))}
          {who.length > 4 && <span className="stack__count">+{who.length - 4}</span>}
        </span>
      )}
      {off && serves('whatsappConnect') && (
        <button className="btn btn--sm" disabled={busy} onClick={(e) => { e.stopPropagation(); void reconnect() }}>
          {busy ? L('ui.whatsApp.connecting') : L('ui.whatsApp.reconnect')}
        </button>
      )}
      <Icon name="chevron" size={16} />
    </div>
  )
}

// ---------- one number ----------

function NumberScreen({ n: snapshot, agents, replace, reload, loadError, onBack }: {
  n: WhatsAppNumber
  agents: Agent[]
  replace: (n: WhatsAppNumber) => void
  reload: () => Promise<void>
  loadError: string
  onBack: () => void
}): ReactNode {
  const { call, readOnly, target } = useWhatsApp()
  const revision = readOnly ? snapshot.revision : undefined
  const { confirm, modal } = useNumberConfirmation(readOnly, revision)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState('')
  const [saved, setSaved] = useState(false)
  const [pickFor, setPickFor] = useState<{ id: string; revision?: string } | null>(null)
  const savedTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const live = useRef(true)
  useLayoutEffect(() => {
    live.current = true
    return () => {
      live.current = false
      clearTimeout(savedTimer.current)
    }
  }, [])

  // Saves go one after another, so a second change is always built on what the first one left.
  const queue = useRef<Promise<void>>(Promise.resolve())
  // A batch may advance only through revisions returned by its own saves, never
  // through a newer snapshot sent because another administrator changed access.
  const batch = useRef(writeBatch(revision))
  const draftKey = useRef(revision)
  if (!batch.current.revisions.has(revision)) draftKey.current = revision

  // Contact arrivals refresh the snapshot too. Keep pending edits (especially
  // revocations) over that refresh while the account and grants are unchanged.
  const latest = useRef(snapshot)
  const n = readOnly && batch.current.pending && batch.current.revisions.has(revision)
    ? { ...snapshot, name: latest.current.name, description: latest.current.description, access: latest.current.access, chats: latest.current.chats }
    : snapshot
  latest.current = n

  // Shows the change at once and sends it in line. If the core refuses, the number is read again from
  // the server and the reason is said.
  const save = (optimistic: WhatsAppNumber, run: (ref: Pick<WhatsAppNumber, 'id' | 'revision'>) => Promise<WhatsAppNumber>): Promise<void> => {
    if (!batch.current.pending) batch.current = writeBatch(revision)
    const writes = batch.current
    const active = () => live.current && batch.current === writes
    latest.current = optimistic
    replace(optimistic)
    writes.pending++
    const step = async (): Promise<void> => {
      try {
        if (readOnly && !active()) return
        if (readOnly && !writes.revisions.has(latest.current.revision)) throw new Error(L('shared.whatsapp.changed'))
        const kept = await run(target({ id: n.id, revision: writes.last }))
        if (readOnly) {
          if (!active()) return
          if (!kept.revision || accountKey(kept) !== accountKey(n)) {
            await reload()
            throw new Error(L('shared.whatsapp.changed'))
          }
          writes.last = kept.revision
          writes.revisions.add(kept.revision)
          if (!writes.revisions.has(latest.current.revision)) throw new Error(L('shared.whatsapp.changed'))
        }
        // Only the last save in line shows the server's copy; an earlier one would hide the changes still waiting.
        if (writes.pending === 1) {
          // The server returns the saved configuration. Only a fresh read has the current pairing code.
          if (readOnly) await reload()
          else {
            latest.current = kept
            replace(kept)
          }
        }
        if (readOnly && !active()) return
        setSaved(true)
        clearTimeout(savedTimer.current)
        savedTimer.current = setTimeout(() => setSaved(false), 1800)
      } catch (e) {
        if (readOnly) writes.revisions.clear()
        else void reload()
        throw e
      } finally {
        writes.pending--
      }
    }
    queue.current = queue.current.then(step, step)
    return queue.current
  }
  const go = (p: Promise<void>): void => {
    setError('')
    p.catch((e: unknown) => setError(errText(e)))
  }
  const act = async (key: string, fn: () => Promise<unknown>): Promise<void> => {
    // Even if the next link reports the same phone and status, an edit to the old one must stop here.
    if (readOnly) batch.current = writeBatch()
    setBusy(key)
    setError('')
    try {
      await fn()
      await reload()
    } catch (e) {
      setError(errText(e))
    } finally {
      setBusy('')
    }
  }

  const rename = (name: string): void => go(save({ ...latest.current, name }, (ref) => call('whatsappUpdate', { ...ref, name })))
  const describe = (description: string): void => go(save({ ...latest.current, description }, (ref) => call('whatsappUpdate', { ...ref, description })))
  // Merged and clamped from the newest copy. A change that leaves the settings as they were is not sent.
  const settings = (patch: Partial<WhatsAppSettings>): WhatsAppSettings => {
    const base = latest.current
    const next = clampSettings({ ...base.settings, ...patch }, base.kind)
    const same = (Object.keys(next) as (keyof WhatsAppSettings)[]).every((k) => next[k] === base.settings[k])
    if (!same) go(save({ ...base, settings: next }, (ref) => call('whatsappUpdate', { ...ref, settings: next })))
    return next
  }
  // The access list is one whole list on the core, so each change is applied to its newest copy.
  const setAccess = (edit: (rows: WhatsAppAccess[]) => WhatsAppAccess[], names: WhatsAppChat[] = []): Promise<void> => {
    const base = latest.current
    const next = edit(base.access)
    return save({ ...base, access: next, chats: [...base.chats.filter((c) => !names.some((x) => x.id === c.id)), ...names] }, (ref) => call('whatsappSetAccess', { ...ref, access: next }))
  }
  // Takes an agent off this number: all its conversations, or only the one row given. Reads the newest copy.
  const revoke = (agentId: string, row?: WhatsAppAccess): void => {
    go(setAccess((rows) => rows.filter((r) => r.agentId !== agentId || (row !== undefined && r.chat !== row.chat))))
  }

  const remove = async (): Promise<void> => {
    const ok = await confirm({
      title: L('ui.whatsApp.removeName', { name: n.name }),
      body: n.kind === 'cloud' ? L('ui.whatsApp.tucanoForgetsThisNumbers') : L('ui.whatsApp.phoneIsDisconnectedAndTucano'),
      confirm: L('ui.whatsApp.removeNumber'),
      danger: true
    })
    if (ok)
      await act('remove', async () => {
        const out = await call('whatsappRemove', target(n))
        // What couldn't be undone at Meta (its webhook address): the number is gone, and the person is told.
        if (!readOnly && out?.warning) toast(out.warning)
        onBack()
      })
  }

  const disconnect = async (ask: boolean): Promise<void> => {
    if (ask || (readOnly && (n.phone || n.access.length > 0))) {
      const ok = await confirm({
        title: L('ui.whatsApp.disconnectThisNumber'),
        body: readOnly ? L('ui.whatsApp.disconnectNotice') : L('ui.whatsApp.agentsStopReadingAndSending'),
        confirm: L('ui.whatsApp.disconnect'),
        danger: readOnly
      })
      if (!ok) return
    }
    await act('disconnect', () => call('whatsappDisconnect', target(n)))
  }

  const pickAgent = pickFor && pickFor.revision === revision ? agents.find((a) => a.id === pickFor.id) : undefined
  if (readOnly && busy) return (
    <Card title={L('ui.whatsApp.connection')}>
      <p role="status">{busy === 'connect' ? L('ui.whatsApp.connecting') : busy === 'remove' ? L('ui.whatsApp.removing') : L('ui.whatsApp.disconnecting')}</p>
    </Card>
  )
  return (
    <>
      <div className="wa-top">
        <button className="btn btn--ghost btn--sm" onClick={onBack}>
          <Icon name="back" size={14} />
          {L('ui.whatsApp.numbers')}
        </button>
        <span className="grow" />
        {saved && <span className="tag tag--ok wa-saved" role="status"><Icon name="check" size={11} />{L('ui.whatsApp.saved')}</span>}
      </div>
      {loadError && (
        <div className="note note--error" role="alert">
          <p>{loadError}</p>
          <button className="btn btn--sm" onClick={() => void reload()}>{L('ui.whatsApp.tryAgain')}</button>
        </div>
      )}
      {error && <p className="note note--error" role="alert">{error}</p>}
      {n.kind !== 'cloud' && <BanRisk />}

      {serves('whatsappUpdate') && (
        <Card key={draftKey.current && 'about:' + draftKey.current} title={L('ui.whatsApp.aboutTheNumber')}>
          <label className="field">
            <span className="field__label">{L('ui.whatsApp.name')}</span>
            <DraftText label={L('ui.whatsApp.name')} value={n.name} maxLength={60} required onCommit={rename} />
          </label>
          <label className="field">
            <span className="field__label">{readOnly ? L('ui.whatsApp.whatItsFor') : L('ui.whatsApp.whatItsForTheAgentsReadThis')}</span>
            <DraftText label={L('ui.whatsApp.whatItsFor')} multiline value={n.description} maxLength={300} placeholder={L('ui.whatsApp.eGSupportForStudentsAndClass')} onCommit={describe} />
          </label>
        </Card>
      )}

      {n.kind === 'cloud' ? (
        <CloudCard n={n} busy={busy} onCheck={() => void act('connect', () => call('whatsappConnect', { id: n.id }))} onSubscribe={() => void act('subscribe', () => call('whatsappSubscribe', { id: n.id }))} onChanged={() => void reload()} />
      ) : (
        <ConnectionCard key={revision && 'link:' + revision} n={n} busy={busy} onConnect={(phone) => void act('connect', () => call('whatsappConnect', { ...target(n), ...(phone ? { phone } : {}) }))} onDisconnect={(ask) => void disconnect(ask)} />
      )}

      {serves('whatsappChats', 'whatsappSetAccess') && <AccessCard key={revision && 'access:' + revision} n={n} agents={agents} confirm={confirm} onAccess={(edit) => go(setAccess(edit))} onPick={(id) => setPickFor({ id, revision })} onRevoke={revoke} />}
      {!readOnly && <InboundCard n={n} onSettings={settings} />}
      {!readOnly && <LimitsCard n={n} onSettings={settings} />}

      {serves('whatsappRemove') && (
        <Card title={L('ui.whatsApp.removeNumber')} lead={L('ui.whatsApp.disconnectsThePhoneAndDeletes')}>
          <button className="btn btn--danger" disabled={busy === 'remove'} onClick={() => void remove()}>
            {busy === 'remove' ? L('ui.whatsApp.removing') : L('ui.whatsApp.removeNumber')}
          </button>
        </Card>
      )}

      {pickAgent && <ChatPicker n={n} agent={pickAgent} onClose={() => setPickFor(null)} onSubmit={(rows, names) => setAccess((cur) => [...cur, ...rows], names)} />}
      {modal}
    </>
  )
}

// ---------- link status ----------

function ConnectionCard({ n, busy, onConnect, onDisconnect }: { n: WhatsAppNumber; busy: string; onConnect: (phone?: string) => void; onDisconnect: (ask: boolean) => void }): ReactNode {
  const { readOnly } = useWhatsApp()
  const working = busy === 'connect' || busy === 'disconnect'
  const [byPhone, setByPhone] = useState(false)
  const [phone, setPhone] = useState('')
  const digits = phoneDigits(phone)
  const requestCode = (number?: string): void => {
    if (working || !serves('whatsappConnect')) return
    if (readOnly) {
      setPhone('')
      setByPhone(false)
    }
    onConnect(number)
  }
  const phoneForm = byPhone && (
    <div className="wa-phone">
      <label className="field">
        <span className="field__label">{L('ui.whatsApp.phoneNumberWithCountryAnd')}</span>
        <div className="row">
          <input className="grow" inputMode="tel" autoComplete="off" value={phone} placeholder="5511999990000" onChange={(e) => setPhone(e.target.value.replace(/\D/g, '').slice(0, 15))} onKeyDown={(e) => e.key === 'Enter' && digits && requestCode(digits)} />
          <button className="btn" disabled={!digits || working} onClick={() => digits && requestCode(digits)}>
            {working ? L('ui.whatsApp.makingIt') : L('ui.whatsApp.getCode')}
          </button>
        </div>
        <span className="hint">{L('ui.whatsApp.digitsOnlyAn8CharacterCode')}</span>
      </label>
    </div>
  )
  const phoneLink = serves('whatsappConnect') && (
    <button className="btn btn--sm btn--ghost wa-link" onClick={() => setByPhone((v) => !v)}>
      {byPhone ? L('ui.whatsApp.backToTheQrCode') : L('ui.whatsApp.connectWithAn8CharacterCode')}
    </button>
  )
  return (
    <Card title={L('ui.whatsApp.connection')}>
      <div className="row wa-wrap wa-conn">
        <StatusTag n={n} />
        {n.phone && <span className="num mono muted small">{phoneText(n.phone)}</span>}
        <span className="grow" />
        {n.status === 'connected' && serves('whatsappDisconnect') && (
          <button className="btn btn--sm" disabled={working} onClick={() => onDisconnect(true)}>
            {busy === 'disconnect' ? L('ui.whatsApp.disconnecting') : L('ui.whatsApp.disconnect')}
          </button>
        )}
        {n.status === 'pairing' && serves('whatsappDisconnect') && (
          <button className="btn btn--sm btn--ghost" disabled={working} onClick={() => onDisconnect(false)}>{L('ui.whatsApp.cancel')}</button>
        )}
        {n.status === 'disconnected' && serves('whatsappConnect') && (
          <button className="btn btn--primary btn--sm" disabled={working} onClick={() => requestCode()}>
            {busy === 'connect' ? L('ui.whatsApp.connecting') : n.error || n.phone ? L('ui.whatsApp.reconnect') : L('ui.whatsApp.connect')}
          </button>
        )}
      </div>
      {n.status === 'connected' && !readOnly && <p className="muted small wa-conn__text">{L('ui.whatsApp.allGoodTheAllowedAgentsCan')}</p>}
      {n.status === 'connecting' && <p className="muted small wa-conn__text"><span className="spinner wa-inline-spinner" />{L('ui.whatsApp.connectingToWhatsappItUsually')}</p>}
      {n.status === 'disconnected' && (
        <>
          {n.error ? <p className="note note--error">{n.error}</p> : <p className="muted small wa-conn__text">{L('ui.whatsApp.thisNumberIsntLinkedToAPhone')}</p>}
          {phoneLink}
          {phoneForm}
        </>
      )}
      {n.status === 'pairing' && !(readOnly && working) && (
        <>
          {byPhone && !n.pairingCode ? (
            phoneForm
          ) : n.pairingCode ? (
            <div className="wa-pair">
              <code className="phone-code wa-code">{n.pairingCode}</code>
              <div className="grow">
                <ol className="small steps-list">
                  <li>{L('ui.whatsApp.onThePhoneOpen')} <strong>WhatsApp</strong>.</li>
                  <li>{L('ui.whatsApp.tap')} <strong>{L('ui.whatsApp.linkedDevices')}</strong> › <strong>{L('ui.whatsApp.linkADevice')}</strong>.</li>
                  <li>{L('ui.whatsApp.chooseLinkWithPhoneNumber')}</li>
                </ol>
                <p className="small muted"><span className="pulse wa-pulse" />{L('ui.whatsApp.waitingForYouToTypeTheCode')}</p>
              </div>
            </div>
          ) : n.qr ? (
            <div className="wa-pair">
              <Qr text={n.qr} />
              <div className="grow">
                <ol className="small steps-list">
                  <li>{L('ui.whatsApp.onThePhoneOpen')} <strong>WhatsApp</strong>.</li>
                  <li>{L('ui.whatsApp.tap')} <strong>{L('ui.whatsApp.linkedDevices')}</strong> › <strong>{L('ui.whatsApp.linkADevice')}</strong>.</li>
                  <li>{L('ui.whatsApp.pointTheCameraAtThisCode')}</li>
                </ol>
                <p className="small muted"><span className="pulse wa-pulse" />{L('ui.whatsApp.waitingForYouToScanTheCode')}</p>
              </div>
            </div>
          ) : (
            <p className="muted small wa-conn__text"><span className="spinner wa-inline-spinner" />{L('ui.whatsApp.gettingTheCodeReady')}</p>
          )}
          {!n.pairingCode && phoneLink}
        </>
      )}
      {n.status !== 'disconnected' && n.error && <p className="note note--error">{n.error}</p>}
    </Card>
  )
}
