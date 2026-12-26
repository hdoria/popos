import { useEffect, useState, type ReactElement } from 'react'
import { Pressable, ScrollView, Share, Text, View } from 'react-native'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import QRCodeSvg from 'react-native-qrcode-svg'
import { Refusal, type Store, useStore } from '../app/Store'
import { InviteAccess } from '../core/InviteAccess'
import { InviteDesk, MadeInvite } from '../core/InviteDesk'
import { INVITE_LIMITS, InviteDraft, InviteRights, type InviteRole, type InviteSummary, InviteTeam, type OpenInvite, pickable } from '../core/Invites'
import { BigButton, GroupLabel, Icon, Icons, Pill, QuietButton, SoftButton, card } from '../ui/Design'
import { L10n, t } from '../ui/L10n'
import { Confirm, Sheet } from '../ui/Scaffolds'
import { alpha, body, display, useTheme } from '../ui/Theme'
import { FormColumn, FormError, FormField, FormSection, FormSheet, FormToggle, rememberHaptics } from './TeamKit'
import { youCopy } from './YouForms'

// Inviting someone, and the invites no one used yet, as the page does it
// (src/renderer/src/components/PeopleRoles.tsx). The rules are in core/Invites.ts. (Invites.swift)

/** Whether someone may start an invite, before the server says their rights: a known administrator, never a guess. */
export function startsInvites(store: Store): boolean {
  return store.me?.isAdmin === true && store.serves('invitePerson')
}

/** What this person may do about invites, asked again at each news of the people or the invites. */
export function useInviteAccess(): InviteAccess {
  const store = useStore()
  const { people, invitesRevision } = store
  const [, redraw] = useState(0)
  const [access] = useState(() => new InviteAccess(() => redraw((n) => n + 1)))
  useEffect(() => {
    void access.read(store)
  }, [store, access, people, invitesRevision])
  useClosedOut(() => access.close())
  return access
}

/** The desk where this screen's invites are made and handled, by these rights, drawing it again when it changes. */
function useInviteDesk(rights: InviteRights | null): InviteDesk {
  const store = useStore()
  const [, redraw] = useState(0)
  const [desk] = useState(() => new InviteDesk(store, store.server.origin, () => redraw((n) => n + 1)))
  useEffect(() => desk.follow(rights), [desk, rights])
  useClosedOut(() => desk.close())
  return desk
}

/** Signed out, nothing of the invites stays on screen. */
function useClosedOut(close: () => void): void {
  const { phase } = useStore()
  useEffect(() => {
    if (phase === 'signedOut') close()
  }, [phase]) // eslint-disable-line react-hooks/exhaustive-deps
}

/** The server's no in its words; anything else, an answer that can't be read. */
const words = (e: unknown, unread = t('O servidor não devolveu o convite.')): string => (e instanceof Refusal ? e.why : unread)

const roleName = (r: InviteRole): string => (r === 'admin' ? t('Admin') : t('Membro'))

const said = ({ role, about, sees, teams }: InviteSummary): string =>
  [
    roleName(role),
    about,
    sees === null ? null : sees === 'all' ? t('Todos os agentes e canais abertos') : t('vê só o que você escolheu'),
    teams.length > 0 ? t('Equipes: %@', teams.join(', ')) : null,
  ].filter(Boolean).join(' · ')

/**
 * Whom an invite is for, what they do and see; made, its link to send. The form waits for a live
 * snapshot and for the rights the server says: on a guess, an administrator's invite would go
 * without what the person sees, and open everything. (InviteMaker)
 */
export function InviteMaker({ onDismiss }: { onDismiss: () => void }) {
  const store = useStore()
  const T = useTheme()
  const access = useInviteAccess()
  const [opened, setOpened] = useState<InviteRights | null>(null)
  const form = access.form(store.me, store.loaded)
  useEffect(() => {
    if (opened === null && form instanceof InviteRights) setOpened(form)
  }, [opened, form])
  useClosedOut(onDismiss)

  if (opened !== null) return <InviteForm opened={opened} now={access.rights(store.me)} onDismiss={onDismiss} />
  return (
    <Sheet onDismiss={onDismiss} title={t('Convidar alguém')}>
      <View style={{ padding: 24 }}>
        {form === 'refused' ? (
          <Text style={[body(15), { color: T.text2, textAlign: 'center' }]}>{t('Você não pode convidar pessoas agora.')}</Text>
        ) : form === 'lost' ? (
          <LoadFailed retry={() => void access.read(store)} />
        ) : (
          <Text style={[body(15), { color: T.text3, textAlign: 'center' }]}>{t('Carregando…')}</Text>
        )}
      </View>
    </Sheet>
  )
}

/** `opened`: the rights it opened with, which say what it asks; `now`: as they are, for nothing to go on others. */
function InviteForm({ opened, now, onDismiss }: { opened: InviteRights; now: InviteRights | null; onDismiss: () => void }) {
  const store = useStore()
  const haptics = rememberHaptics()
  const T = useTheme()
  const desk = useInviteDesk(now)
  const [draft, setDraft] = useState(() => new InviteDraft())
  const [teams, setTeams] = useState<readonly InviteTeam[]>([])
  const [teamsLost, setTeamsLost] = useState(false)
  const [tries, setTries] = useState(0)
  const givesTeams = store.serves('teams')
  const edit = (p: Parameters<InviteDraft['copy']>[0]) => setDraft((d) => d.copy(p))

  useEffect(() => {
    if (!givesTeams) return
    let active = true
    setTeamsLost(false)
    void store.request('teams', {}, InviteTeam.list).then(
      (list) => {
        if (active) setTeams(InviteTeam.offered(list))
      },
      () => {
        if (active) setTeamsLost(true)
      },
    )
    return () => {
      active = false
    }
  }, [store, givesTeams, tries])

  const { face } = desk
  if (face instanceof MadeInvite) return <InviteReady ready={face} onDismiss={onDismiss} />
  if (face !== 'form') {
    return (
      <Sheet onDismiss={onDismiss} title={t('Convidar alguém')} cancel={t('Fechar')}>
        <View style={{ padding: 24 }}>
          <Text accessibilityLiveRegion="polite" style={[body(15), { color: face === 'taken' ? T.danger : T.text3, textAlign: 'center' }]}>
            {face === 'taken' ? t('O que você pode fazer aqui mudou. Feche e abra o formulário de novo.') : t('Carregando…')}
          </Text>
        </View>
      </Sheet>
    )
  }

  const member = draft.role === 'member'
  const scoped = draft.asksAccess(opened)
  const here = pickable(store.agents, store.conversations, teams)
  const blocked = desk.blocked(draft, opened, now, here)
  const busy = desk.sending
  const teamGives = teams.some((x) => x.gives && draft.teams.includes(x.id))
  const nothing = !draft.seesAll && draft.agents.length + draft.channels.length === 0 && !teamGives

  const make = () => {
    void desk.make(draft, opened, now, here).then(
      (made) => {
        if (made !== null) haptics.success()
      },
      (e) => {
        store.problem = words(e)
      },
    )
  }

  return (
    <FormSheet onDismiss={onDismiss} title={t('Convidar alguém')} dirty={draft.dirty} busy={busy} confirm={t('Criar')} confirmEnabled={blocked === null && !desk.unsure} onConfirm={make}>
      <FormColumn>
        {desk.unsure ? (
          <View style={{ paddingHorizontal: 16 }}>
            <View accessibilityLiveRegion="polite" style={[card(T), { gap: 10 }]}>
              <Text style={[body(15, 'semibold'), { color: T.text }]}>{t('A resposta não chegou, e o convite pode ter sido criado.')}</Text>
              <Text style={[body(13), { color: T.text2 }]}>{t('Confira os convites abertos. Se ele já estiver aqui, feche e gere outro link em Pessoas.')}</Text>
              {desk.list?.slice(0, 5).map((i) => (
                <Text key={i.id} style={[body(14), { color: T.text }]}>{[title(i), i.about.trim(), t('criado em %@', moment(i.createdAt))].filter(Boolean).join(' · ')}</Text>
              ))}
              {desk.list?.length === 0 ? <Text style={[body(14), { color: T.text3 }]}>{t('Nenhum convite pendente.')}</Text> : null}
              {desk.lost ? <LoadFailed retry={() => void desk.read()} /> : <SoftButton title={t('Não está aqui, tentar de novo')} onClick={() => desk.checked()} />}
            </View>
          </View>
        ) : null}
        {blocked === 'rights' ? <FormError text={t('O que você pode fazer aqui mudou. Feche e abra o formulário de novo.')} /> : null}
        <View style={{ paddingHorizontal: 16, gap: 8 }}>
          <GroupLabel text={t('Entra como')} style={{ paddingLeft: 4 }} />
          {opened.roles.map((r) => (
            <RoleCard
              key={r}
              title={roleName(r)}
              detail={r === 'admin' ? t('Gerencia membros e papéis. Só o dono pode convidar administradores.') : t('Conversa e pede')}
              on={draft.role === r}
              pick={() => {
                haptics.selection()
                edit({ role: r })
              }}
            />
          ))}
        </View>
        <FormSection footer={t('A pessoa confirma o nome ao entrar.')}>
          <FormField value={draft.name} onValueChange={(v) => edit({ name: v.slice(0, INVITE_LIMITS.name) })} placeholder={t('Nome')} capitalization="words" enabled={!busy} />
          <FormField value={draft.about} onValueChange={(v) => edit({ about: v.slice(0, INVITE_LIMITS.about) })} placeholder={t('O que a pessoa faz')} enabled={!busy} />
        </FormSection>
        {store.serves('myEmail') ? (
          <FormSection footer={t('Com ele, a pessoa também pode entrar com um código enviado a esse e-mail.')}>
            <FormField
              value={draft.email}
              onValueChange={(v) => edit({ email: v.slice(0, INVITE_LIMITS.email) })}
              placeholder={t('E-mail (opcional)')}
              capitalization="none"
              autoCorrect={false}
              keyboardType="email"
              enabled={!busy}
            />
          </FormSection>
        ) : null}
        {scoped ? (
          <>
            <FormSection
              header={t('O que a pessoa vê')}
              footer={[t('Os canais fechados continuam restritos aos participantes.'), nothing ? t('Sem seleção, o membro fica sem acesso a agentes e canais abertos.') : null].filter(Boolean).join(' ')}
            >
              <FormToggle title={t('Todos os agentes e canais abertos')} checked={draft.seesAll} onChange={(on) => edit({ seesAll: on })} enabled={!busy} />
            </FormSection>
            {blocked === 'choices' ? <FormError text={t('A lista de agentes ou canais mudou. Abra o formulário de novo para revisar o acesso.')} /> : null}
            {!draft.seesAll && here.channels.length > 0 ? (
              <FormSection header={t('Canais')}>
                {here.channels.map((c) => (
                  <FormToggle key={c.id} title={`#${c.name}`} checked={draft.channels.includes(c.id)} onChange={() => setDraft((d) => d.flip('channels', c.id))} enabled={!busy} />
                ))}
              </FormSection>
            ) : null}
            {!draft.seesAll && here.agents.length > 0 ? (
              <FormSection header={t('Agentes')}>
                {here.agents.map((a) => (
                  <FormToggle key={a.id} title={a.name} checked={draft.agents.includes(a.id)} onChange={() => setDraft((d) => d.flip('agents', a.id))} enabled={!busy} />
                ))}
              </FormSection>
            ) : null}
          </>
        ) : null}
        {member && !scoped ? <Text style={[body(13), { color: T.text2, paddingHorizontal: 20 }]}>{t('A pessoa vai ver todos os agentes e canais abertos.')}</Text> : null}
        {member && teams.length > 0 ? (
          <FormSection
            header={t('Equipes')}
            footer={!scoped || draft.seesAll ? t('A pessoa já entra nessas equipes. Como vai ver tudo, elas não mudam o que ela vê.') : t('A pessoa já entra nessas equipes e vê também o que elas dão.')}
          >
            {teams.map((x) => (
              <FormToggle key={x.id} title={x.name} checked={draft.teams.includes(x.id)} onChange={() => setDraft((d) => d.flip('teams', x.id))} enabled={!busy} />
            ))}
          </FormSection>
        ) : null}
        {member && teamsLost ? <LoadFailed retry={() => setTries((n) => n + 1)} /> : null}
      </FormColumn>
    </FormSheet>
  )
}

export function LoadFailed({ retry }: { retry: () => void }) {
  const T = useTheme()
  return (
    <View style={{ paddingHorizontal: 4, gap: 2 }}>
      <Text style={[body(13), { color: T.danger, textAlign: 'center' }]}>{t('Não deu pra carregar agora.')}</Text>
      <QuietButton title={t('Tentar de novo')} color={T.actionText} onClick={retry} />
    </View>
  )
}

function RoleCard({ title, detail, on, pick }: { title: string; detail: string; on: boolean; pick: () => void }) {
  const T = useTheme()
  return (
    <Pressable
      onPress={() => {
        if (!on) pick()
      }}
      accessible
      accessibilityRole="radio"
      accessibilityState={{ selected: on, checked: on }}
      style={{ minHeight: 56, borderRadius: 20, overflow: 'hidden', backgroundColor: on ? T.ink : T.sunk, paddingHorizontal: 14, paddingVertical: 12, gap: 2 }}
    >
      <Text style={[body(15, 'bold'), { color: on ? T.onInk : T.text }]}>{title}</Text>
      <Text style={[body(12), { color: on ? alpha(T.onInk, 0.75) : T.text2 }]}>{detail}</Text>
    </Pressable>
  )
}

/** An invite ready to send: its link, good once, for a week, or a QR code for someone right there. (InviteReady) */
function InviteReady({ ready, onDismiss }: { ready: MadeInvite; onDismiss: () => void }) {
  const T = useTheme()
  const insets = useSafeAreaInsets()
  const haptics = rememberHaptics()
  const [copied, setCopied] = useState(false)
  useEffect(() => {
    if (!copied) return
    const timer = setTimeout(() => setCopied(false), 2000)
    return () => clearTimeout(timer)
  }, [copied])

  return (
    <Sheet onDismiss={onDismiss} cancel={null} confirm={t('Fechar')} onConfirm={onDismiss}>
      <ScrollView style={{ flexGrow: 0, flexShrink: 1 }} contentContainerStyle={{ paddingHorizontal: 22, paddingTop: 4, paddingBottom: 16 }}>
        <Text style={[display(30, 'black'), { color: T.text }]}>{ready.name.length > 0 ? t('Convite pra %@ pronto', ready.name) : t('Convite pronto')}</Text>
        <Text style={[body(15), { color: T.text2, paddingTop: 6 }]}>{said(ready.summary)}</Text>
        {ready.mail !== null ? (
          <Text accessibilityLiveRegion="polite" style={[body(15), { color: ready.mail === 'failed' ? T.danger : T.text2, paddingTop: 8 }]}>
            {ready.mail === 'failed'
              ? t('Foram muitos convites por e-mail em pouco tempo, e este não foi enviado para %@. Mande você o link.', ready.email)
              : t('O convite também vai por e-mail para %@. Se não der para confirmar o envio, a lista de convites avisa.', ready.email)}
          </Text>
        ) : null}
        <View style={[card(T), { marginTop: 18, flexDirection: 'row', alignItems: 'center', gap: 16 }]}>
          <View accessible accessibilityRole="image" accessibilityLabel={t('QR code do convite')} style={{ width: 112, height: 112, borderRadius: 12, overflow: 'hidden' }}>
            {QRCode.image(ready.link)}
          </View>
          <Text style={[body(14), { color: T.text2, flex: 1 }]}>{t('Do lado? Peça pra pessoa apontar a câmera do celular aqui.')}</Text>
        </View>
        <Text style={[body(13), { color: T.text3, paddingTop: 12 }]}>{t('O link só aparece agora. Se perder, gere outro em Pessoas.')}</Text>
      </ScrollView>
      <View style={{ alignSelf: 'stretch', backgroundColor: T.bg, paddingHorizontal: 22, paddingTop: 8, paddingBottom: 6 + insets.bottom, alignItems: 'center', gap: 4 }}>
        <BigButton
          title={t('Mandar o convite')}
          icon={Icons.IosShare}
          onClick={() => void Share.share({ message: t('Entre no nosso Tucano por este link (vale uma vez, por 7 dias)') + '\n' + ready.link }).catch(() => {})}
        />
        <QuietButton
          title={copied ? t('Link copiado') : t('Copiar o link')}
          color={T.text}
          onClick={() => {
            youCopy(ready.link)
            haptics.success()
            setCopied(true)
          }}
        />
        <Text style={[body(13), { color: T.text3 }]}>{t('Vale por 7 dias, pra uma pessoa.')}</Text>
      </View>
    </Sheet>
  )
}

/** The invites no one used yet: another link for one, or taking it back. Never their codes. (InvitesCard) */
export function InvitesCard({ rights }: { rights: InviteRights }) {
  const store = useStore()
  const T = useTheme()
  const { invitesRevision } = store
  const desk = useInviteDesk(rights)
  const { list, lost, link } = desk
  const [canceling, setCanceling] = useState<OpenInvite | null>(null)

  useEffect(() => {
    void desk.read()
  }, [desk, invitesRevision])
  useClosedOut(() => setCanceling(null))

  const renew = (i: OpenInvite) =>
    void desk.renew(i).catch((e) => {
      store.problem = words(e)
    })
  const cancel = (i: OpenInvite) =>
    void desk.revoke(i).then(
      (end) => {
        if (end === 'gone') store.problem = t('Nada foi cancelado: este convite já não está aberto. Se alguém gerou outro link pra ele, cancele o novo na lista.')
        if (end === 'closed') store.problem = t('Este convite já não está aberto. Se alguém gerou outro link pra ele, o novo está na lista.')
      },
      (e) => {
        store.problem = words(e, t('Não deu pra carregar agora.'))
      },
    )
  const day = (ms: number) => new Date(ms).toLocaleDateString(L10n.locale, { day: 'numeric', month: 'short' })
  const line = (i: OpenInvite): string => {
    const by = store.people.find((p) => p.id === i.createdBy)?.name
    return [
      roleName(i.role),
      i.email,
      t('criado em %@', day(i.createdAt)),
      i.expired ? null : t('vale até %@', day(i.expiresAt)),
      by !== undefined ? t('por %@', by) : null,
      i.teams.length > 0 ? t('Equipes: %@', i.teams.join(', ')) : null,
      i.expired || i.mail === null ? null : i.mail === 'failed' ? t('Não conseguimos confirmar o envio do e-mail') : i.mail === 'sent' ? t('E-mail enviado') : t('Enviando o e-mail'),
    ].filter(Boolean).join(' · ')
  }

  return (
    <>
      <GroupLabel text={t('Convites')} style={{ paddingTop: 14 }} />
      <View style={[card(T), { gap: 14 }]}>
        {list === null && !lost ? <Text style={[body(15), { color: T.text3 }]}>{t('Carregando…')}</Text> : null}
        {list?.length === 0 ? <Text style={[body(15), { color: T.text3 }]}>{t('Nenhum convite pendente.')}</Text> : null}
        {list?.map((i) => (
          <View key={i.id} style={{ gap: 8 }}>
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
              <Text style={[body(15, 'semibold'), { color: T.text, flex: 1 }]}>{[title(i), i.about.trim()].filter(Boolean).join(' · ')}</Text>
              {i.expired ? <Pill text={t('Vencido')} color={T.warn} /> : i.mail === 'failed' ? <Pill text={t('Envio não confirmado')} color={T.warn} /> : null}
            </View>
            <Text style={[body(13), { color: T.text3 }]}>{line(i)}</Text>
            {rights.handles(i) ? (
              <View style={{ gap: 8 }}>
                {rights.renews(i) && store.serves('renewInvite') ? (
                  <SoftButton
                    title={t('Gerar outro link')}
                    label={spoken(t('Gerar outro link'), i)}
                    enabled={!desk.holds(i.id)}
                    onClick={() => renew(i)}
                  />
                ) : null}
                {store.serves('revokeInvite') ? <SoftButton title={t('Cancelar convite')} label={spoken(t('Cancelar convite'), i)} text={T.danger} enabled={!desk.holds(i.id)} onClick={() => setCanceling(i)} /> : null}
              </View>
            ) : null}
          </View>
        ))}
        {lost ? <LoadFailed retry={() => void desk.read()} /> : null}
      </View>
      {canceling !== null ? (
        <Confirm
          title={canceling.whom !== null ? t('Cancelar o convite pra %@?', canceling.whom) : t('Cancelar este convite?')}
          message={t('O link para de funcionar. Dá pra convidar de novo quando quiser.')}
          action={t('Cancelar convite')}
          cancel={t('Voltar')}
          destructive
          onDismiss={() => setCanceling(null)}
          onConfirm={() => cancel(canceling)}
        />
      ) : null}
      {link !== null ? <InviteReady key={link.id} ready={link} onDismiss={() => desk.sent(link.id)} /> : null}
    </>
  )
}

const moment = (ms: number) => new Date(ms).toLocaleString(L10n.locale, { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })

const title = (i: OpenInvite): string => i.name?.trim() || (i.role === 'admin' ? t('Convite de admin') : t('Convite de membro'))

/** A button of a row, for a screen reader: every row has the same ones. */
const spoken = (action: string, i: OpenInvite): string => `${action}: ${i.whom ?? `${title(i)}, ${t('criado em %@', moment(i.createdAt))}`}`

/** A QR code, drawn sharp: ink modules on the paper, so a camera reads it in dark mode too. (QRCode) */
const QRCode = {
  INK: '#1d1a16',
  PAPER: '#fffdf9',

  /** The code of this text, `size` across (one module of margin), or null when it can't be made. */
  image(text: string, size = 112): ReactElement | null {
    if (text.length === 0) return null
    return <QRCodeSvg value={text} size={size} color={QRCode.INK} backgroundColor={QRCode.PAPER} ecl="M" quietZone={Math.max(1, Math.round(size / 35))} />
  },
}
