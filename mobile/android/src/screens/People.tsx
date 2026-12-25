import { useRef, useState } from 'react'
import { Pressable, ScrollView, Text, View } from 'react-native'
import { useNav } from '../app/Nav'
import { Servers } from '../app/Servers'
import { Refusal, type Store, useStore } from '../app/Store'
import { type Person } from '../core/Models'
import { PersonFace } from '../ui/Components'
import { GroupLabel, Icon, IconTile, Icons, SoftButton, card } from '../ui/Design'
import { L10n, t } from '../ui/L10n'
import { Confirm, Screen, Sheet } from '../ui/Scaffolds'
import { alpha, body, useTheme } from '../ui/Theme'
import { LocalServersHolder } from './Home'
import { InviteMaker, InvitesCard, startsInvites, useInviteRights } from './Invites'
import { NameSheet } from './Join'
import { DropdownMenu, FormColumn, FormPicker, FormRow, FormSection, MenuChoice, Refreshable } from './TeamKit'
import { YouDateTimeDialog } from './YouForms'

// A Tucano shared by several people (src/core/people.ts): who they are, and covering for each other.
// (People.swift; inviting someone is in Invites.tsx, the questions agents ask people in Asked.tsx.)

/** Who has access, who covers for me while I'm away, and (admins) inviting someone. (PeopleScreen) */
export function PeopleScreen() {
  const store = useStore()
  const nav = useNav()
  const T = useTheme()
  const [inviting, setInviting] = useState(false)
  const invite = t('Convidar')
  return (
    <Screen
      title={t('Pessoas')}
      onBack={() => nav.back()}
      actions={
        startsInvites(store) ? (
          <Pressable
            onPress={() => setInviting(true)}
            accessibilityRole="button"
            accessibilityLabel={invite}
            android_ripple={{ color: alpha(T.text, 0.12) }}
            style={{ width: 44, height: 44, borderRadius: 22, overflow: 'hidden', alignItems: 'center', justifyContent: 'center' }}
          >
            <Icon name={Icons.PersonAdd} size={22} color={T.actionText} />
          </Pressable>
        ) : null
      }
    >
      <Refreshable onRefresh={() => store.reload()} style={{ flex: 1 }}>
        <ScrollView style={{ flex: 1 }} contentContainerStyle={{ paddingHorizontal: 20, paddingTop: 8, paddingBottom: 32 }}>
          <PeopleContent inviting={inviting} onInviting={setInviting} />
        </ScrollView>
      </Refreshable>
    </Screen>
  )
}

/**
 * The people, as soft cards: me (and who covers for me), the team, and leaving. Its own sheets and
 * dialogs come with it, so a screen can show it inside its own scroll (the Team tab's Pessoas). (PeopleContent)
 */
export function PeopleContent({ inviting = false, onInviting = () => {} }: { inviting?: boolean; onInviting?: (on: boolean) => void }) {
  const store = useStore()
  const T = useTheme()
  const [leaving, setLeaving] = useState(false)
  const [problem, setProblem] = useState<string | null>(null)
  const [covering, setCovering] = useState(false)
  const [editingMe, setEditingMe] = useState(false)
  const [removing, setRemoving] = useState<Person | null>(null)
  const [menuFor, setMenuFor] = useState<string | null>(null)
  const { rights } = useInviteRights()

  const me = store.me
  const others = store.people.filter((p) => p.id !== store.you)
  const canCover = store.people.length >= 2
  const chevron = Icons.AutoMirrored.Rounded.KeyboardArrowRight

  return (
    <>
      <View style={{ gap: 10 }}>
        {me != null ? (
          <>
            <GroupLabel text={t('Você')} />
            <View style={card(T)}>
              <Pressable
                onPress={() => setEditingMe(true)}
                accessible
                accessibilityRole="button"
                accessibilityLabel={t('Mudar seu nome')}
                style={{ minHeight: 56, flexDirection: 'row', alignItems: 'center', gap: 12 }}
              >
                <PersonFace person={me} size={44} />
                <View style={{ flex: 1, gap: 2 }}>
                  <Text style={[body(17, 'bold'), { color: T.text }]}>{me.name.length > 0 ? me.name : t('Você')}</Text>
                  <Text numberOfLines={2} style={[body(13), { color: T.text3 }]}>
                    {[role(me.role), me.about.length > 0 ? me.about : null].filter((x): x is string => x != null).join(' · ')}
                  </Text>
                </View>
                <Icon name={chevron} size={20} color={T.text3} />
              </Pressable>
              {store.serves('setDelegation') ? <Pressable
                onPress={() => setCovering(true)}
                disabled={!canCover}
                accessibilityRole="button"
                accessibilityState={{ disabled: !canCover }}
                style={{ marginTop: 6, minHeight: 52, flexDirection: 'row', alignItems: 'center', gap: 12, opacity: canCover ? 1 : 0.5 }}
              >
                <IconTile icon={Icons.ManageAccounts} size={40} />
                <Text style={[body(15, 'semibold'), { color: T.text, flex: 1 }]}>{t('Quem me cobre')}</Text>
                <Text numberOfLines={1} style={[body(14), { color: T.text3, flexShrink: 1 }]}>{coverLine(store, me)}</Text>
                <Icon name={chevron} size={20} color={T.text3} />
              </Pressable> : null}
            </View>
            {store.serves('setDelegation') ? (
              <Text style={[body(13), { color: T.text3, paddingHorizontal: 4 }]}>
                {t('Enquanto você estiver fora, quem te cobre responde às perguntas e decide as aprovações que seriam suas.')}
              </Text>
            ) : null}
          </>
        ) : null}

        <GroupLabel text={t('No time')} style={{ paddingTop: 14 }} />
        <View style={card(T)}>
          {others.map((p) => {
            // An admin takes someone out of the Tucano (abuse, or they left the company).
            const removable = store.isAdmin && p.role !== 'owner'
            const coverer = store.person(p.covering())
            const covered = coverer != null ? [t('coberto por %@', coverer.firstName), p.delegateUntil ? new Date(p.delegateUntil).toLocaleString(L10n.locale, {day:'numeric',month:'short',hour:'2-digit',minute:'2-digit'}) : null].filter(Boolean).join(' · ') : null
            return (
              <Pressable
                key={p.id}
                disabled={!removable}
                onPress={() => {}}
                onLongPress={removable ? () => setMenuFor(p.id) : undefined}
                style={{ minHeight: 56, flexDirection: 'row', alignItems: 'center', gap: 12 }}
              >
                <PersonFace person={p} size={40} />
                <View style={{ flex: 1, gap: 2 }}>
                  <Text style={[body(15, 'semibold'), { color: T.text }]}>{p.name}</Text>
                  <Text numberOfLines={2} style={[body(13), { color: T.text3 }]}>
                    {[role(p.role), p.about.length > 0 ? p.about : null, covered].filter((x): x is string => x != null).join(' · ')}
                  </Text>
                </View>
                {removable ? (
                  <View>
                    <Pressable
                      onPress={() => setMenuFor(p.id)}
                      accessibilityRole="button"
                      accessibilityLabel={t('Mais sobre %@', p.name)}
                      android_ripple={{ color: alpha(T.text, 0.12) }}
                      style={{ width: 44, height: 44, borderRadius: 22, overflow: 'hidden', alignItems: 'center', justifyContent: 'center' }}
                    >
                      <Icon name={Icons.MoreHoriz} size={20} color={T.text2} />
                    </Pressable>
                    <DropdownMenu expanded={menuFor === p.id} onDismissRequest={() => setMenuFor(null)} containerColor={T.panel}>
                      <MenuChoice
                        title={t('Remover do Tucano')}
                        icon={Icons.PersonRemove}
                        destructive
                        onClick={() => {
                          setMenuFor(null)
                          setRemoving(p)
                        }}
                      />
                    </DropdownMenu>
                  </View>
                ) : null}
              </Pressable>
            )
          })}
          {others.length === 0 ? (
            <View style={{ minHeight: 44, justifyContent: 'center' }}>
              <Text style={[body(15), { color: T.text3 }]}>{t('Só você por enquanto.')}</Text>
            </View>
          ) : null}
          {store.serves('invitePerson') && (rights?.issues ?? startsInvites(store)) ? (
            <Pressable
              onPress={() => onInviting(true)}
              accessibilityRole="button"
              style={{ marginTop: others.length === 0 ? 2 : 6, minHeight: 52, flexDirection: 'row', alignItems: 'center', gap: 12 }}
            >
              <IconTile icon={Icons.PersonAdd} size={40} />
              <Text style={[body(15, 'bold'), { color: T.actionText }]}>{t('Chamar alguém do time')}</Text>
            </Pressable>
          ) : null}
        </View>

        {rights?.reads === true && store.serves('openInvites') ? <InvitesCard rights={rights} /> : null}

        <View style={{ paddingTop: 18, gap: 8 }}>
          {store.isOwner ? (
            <Text style={[body(13), { color: T.text3, paddingHorizontal: 4 }]}>
              {t(
                'Este Tucano é seu: ele não tem como sair de você. Pra apagar tudo, desligue o servidor e apague a pasta de dados dele. Neste celular, dá pra só esquecer o servidor em Você › Trocar de servidor.',
              )}
            </Text>
          ) : (
            <>
              <SoftButton title={t('Sair deste Tucano')} style={{ alignSelf: 'stretch' }} color={T.chip} text={T.danger} onClick={() => setLeaving(true)} />
              <Text style={[body(13), { color: T.text3, paddingHorizontal: 4 }]}>
                {t('Seu acesso acaba na hora, em todos os aparelhos. Suas conversas diretas, memórias e rotinas são apagadas. O que você disse nos canais fica com o time.')}
              </Text>
            </>
          )}
          {problem != null ? <Text style={[body(13), { color: T.danger, paddingHorizontal: 4 }]}>{problem}</Text> : null}
        </View>
      </View>

      {leaving ? (
        <Confirm
          title={t('Sair deste Tucano?')}
          message={t('Suas conversas diretas, memórias e rotinas vão embora agora, e não dá pra desfazer. Pra voltar, só com um convite novo.')}
          action={t('Sair e apagar meus dados')}
          destructive
          onDismiss={() => setLeaving(false)}
          onConfirm={() =>
            store.launch(async () => {
              try {
                await store.leave()
                // This phone forgets the server: its key (the access is gone anyway).
                const servers = LocalServersHolder.servers ?? (await Servers.load())
                servers.forget(store.server)
              } catch (e) {
                if (e instanceof Refusal) setProblem(e.why)
                else throw e
              }
            })
          }
        />
      ) : null}
      {removing != null ? (
        <Confirm
          title={t('Remover %@ do Tucano?', removing.name)}
          message={t('O acesso acaba na hora, em todos os aparelhos dessa pessoa.')}
          action={t('Remover')}
          destructive
          onDismiss={() => setRemoving(null)}
          onConfirm={() => {
            const id = removing.id
            store.launch(async () => {
              try {
                await store.request('removePerson', { id })
              } catch (e) {
                if (e instanceof Refusal) setProblem(e.why)
                else throw e
              }
            })
          }}
        />
      ) : null}
      {inviting ? <InviteMaker onDismiss={() => onInviting(false)} /> : null}
      {covering ? <CoverSheet onDismiss={() => setCovering(false)} /> : null}
      {editingMe ? <NameSheet onDismiss={() => setEditingMe(false)} /> : null}
    </>
  )
}

function role(r: string): string | null {
  switch (r) {
    case 'owner': return t('dono')
    case 'admin': return t('admin')
    case 'member': return t('membro')
    default: return null
  }
}

/** A date as the phone writes it, with these parts (Android's getBestDateTimePattern). */
function dateText(ms: number, options: Intl.DateTimeFormatOptions): string {
  try {
    return new Intl.DateTimeFormat(L10n.locale, options).format(new Date(ms))
  } catch {
    return new Date(ms).toDateString()
  }
}

/** "15 de nov", "Nov 15": a day and its month, short. */
function dayMonth(ms: number): string {
  return dateText(ms, { day: 'numeric', month: 'short' })
}

function coverLine(store: Store, me: Person): string {
  const to = me.covering()
  if (to == null) return t('ninguém')
  const until = me.delegateUntil
  if (until == null) return t('ninguém')
  return t('%@ até %@', store.name(to), dayMonth(until))
}

/** A calendar day: that day's midnight, here. */
function dayOf(ms: number): Date {
  const d = new Date(ms)
  return new Date(d.getFullYear(), d.getMonth(), d.getDate())
}

/** Someone answers and approves for me until a day; or no one. (CoverSheet) */
export function CoverSheet({ onDismiss }: { onDismiss: () => void }) {
  const store = useStore()
  const T = useTheme()
  const me = useRef(store.me).current
  const [who, setWho] = useState(me?.covering() ?? '')
  const [until, setUntil] = useState<Date>(() => {
    const ms = me != null && me.covering() != null ? me.delegateUntil : null
    if (ms != null) return dayOf(ms)
    const d = dayOf(Date.now())
    d.setDate(d.getDate() + 7)
    return d
  })
  const [problem, setProblem] = useState<string | null>(null)
  const [picking, setPicking] = useState(false)

  const save = () => {
    store.launch(async () => {
      try {
        const end = new Date(until.getFullYear(), until.getMonth(), until.getDate(), 23, 59).getTime()
        await store.delegate(who.length > 0 ? who : null, who.length === 0 ? null : end)
        onDismiss()
      } catch (e) {
        if (e instanceof Refusal) setProblem(e.why)
        else throw e
      }
    })
  }

  const options: [string, string][] = [['', t('Ninguém')], ...store.people.filter((p) => p.id !== store.you).map((p): [string, string] => [p.id, p.name])]
  return (
    <Sheet onDismiss={onDismiss} title={t('Quem me cobre')} confirm={t('Salvar')} onConfirm={save}>
      <FormColumn>
        <FormSection>
          <FormPicker title={t('Quem')} selected={who} options={options} onSelect={setWho} />
          {who.length > 0 ? (
            <FormRow onClick={() => setPicking(true)}>
              <Text style={[body(16), { color: T.text, flex: 1 }]}>{t('Até')}</Text>
              <Text style={[body(16, 'medium'), { color: T.text, backgroundColor: T.chip, borderRadius: 999, overflow: 'hidden', paddingHorizontal: 12, paddingVertical: 6 }]}>
                {dateText(until.getTime(), { day: 'numeric', month: 'short', year: 'numeric' })}
              </Text>
            </FormRow>
          ) : null}
          {problem != null ? <Text style={[body(15), { color: T.danger, paddingVertical: 12 }]}>{problem}</Text> : null}
        </FormSection>
      </FormColumn>
      {picking ? (
        <YouDateTimeDialog
          mode="date"
          value={until}
          minimumDate={new Date(Date.now() - 1000)}
          onPick={(d) => setUntil(new Date(d.getFullYear(), d.getMonth(), d.getDate()))}
          onDismiss={() => setPicking(false)}
        />
      ) : null}
    </Sheet>
  )
}
