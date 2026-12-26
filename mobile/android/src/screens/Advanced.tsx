import { useState, type ReactNode } from 'react'
import { ScrollView, Text, View } from 'react-native'
import { useNav } from '../app/Nav'
import { type Store, useStore } from '../app/Store'
import { at, bool, obj, plain, type JSON } from '../core/Models'
import { Icons } from '../ui/Design'
import { t } from '../ui/L10n'
import { Confirm, Screen, Sheet } from '../ui/Scaffolds'
import { body, useTheme } from '../ui/Theme'
import {
  YouDivider,
  YouErrorLine,
  YouField,
  YouList,
  YouRow,
  YouSection,
  YouSmallButton,
  YouSwipe,
  YouSwipeRow,
  YouText,
  rememberYouSuccess,
  youSection,
  youWords,
} from './YouForms'

/** The parts of "Integrações" this Tucano answers. With none, nothing leads to the screen. */
export function advancedSections(store: Store) {
  const github = store.serves('setGithubToken')
  const telegram = store.serves('setTelegramToken', 'unpairTelegram')
  const jev = store.serves('setJevKey')
  return { github, telegram, jev, any: github || telegram || jev }
}

/**
 * The services the Tucano talks to: GitHub, Telegram, Jev. (Advanced.swift)
 */
export function AdvancedScreen() {
  const store = useStore()
  const nav = useNav()
  const [token, setToken] = useState<string | null>(null) // the kind whose token is asked
  const [disconnecting, setDisconnecting] = useState<[string, string] | null>(null) // kind, name: asked first

  const disconnect = (kind: string) => {
    store.launch(async () => {
      try {
        switch (kind) {
          case 'github':
            await store.request('setGithubToken', { token: null })
            break
          case 'telegram':
            await store.request('unpairTelegram')
            await store.request('setTelegramToken', { token: null })
            break
          default:
            await store.request('setJevKey', { key: null })
        }
      } catch (e) {
        store.problem = t('Não consegui desconectar. %@', youWords(e))
      }
    })
  }

  const s = store.settings.raw
  const shown = advancedSections(store)
  return (
    <Screen title={t('Integrações')} onBack={() => nav.back()}>
      <YouList>
        {shown.any && youSection(
          <>
            {shown.github ? <IntegrationRow name="GitHub" state={github(s)} onConnect={() => setToken('github')} onDisconnect={() => setDisconnecting(['github', 'GitHub'])} /> : null}
            {shown.github && shown.telegram ? <YouDivider /> : null}
            {shown.telegram ? <IntegrationRow name="Telegram" state={telegram(s)} onConnect={() => setToken('telegram')} onDisconnect={() => setDisconnecting(['telegram', 'Telegram'])} /> : null}
            {shown.telegram && (() => {
              const code = plain(at(obj(at(s, 'telegram')), 'code'))
              return code !== undefined ? <YouText text={t('Pra parear, mande /start %@ pro bot.', code)} size={12} selectable /> : null
            })()}
            {(shown.github || shown.telegram) && shown.jev ? <YouDivider /> : null}
            {shown.jev ? <IntegrationRow
              name="Jev (TypeSafe)"
              state={bool(at(s, 'jevKey')) === true ? t('chave salva') : null}
              onConnect={() => setToken('jev')}
              onDisconnect={() => setDisconnecting(['jev', 'Jev (TypeSafe)'])}
            /> : null}
          </>,
        )}
      </YouList>
      {disconnecting != null ? (
        <Confirm
          title={t('Desconectar %@?', disconnecting[1])}
          message={t('O token salvo é apagado. Pra conectar de novo, cole outro.')}
          action={t('Desconectar')}
          destructive
          onDismiss={() => setDisconnecting(null)}
          onConfirm={() => disconnect(disconnecting[0])}
        />
      ) : null}
      {token != null ? <TokenSheet kind={token} onDismiss={() => setToken(null)} /> : null}
    </Screen>
  )
}

/** A service the Tucano talks to: its state, connect or change; swiped, disconnect. */
function IntegrationRow({ name, state, onConnect, onDisconnect }: { name: string; state: string | null; onConnect: () => void; onDisconnect: () => void }) {
  const T = useTheme()
  return (
    <YouSwipeRow end={state != null ? YouSwipe(t('Desconectar'), Icons.LinkOff, T.danger, onDisconnect) : null}>
      <YouRow>
        <View style={{ flex: 1, gap: 2 }}>
          <Text style={[body(15, 'medium'), { color: T.text }]}>{name}</Text>
          <Text style={[body(12), { color: state == null ? T.text3 : T.text2 }]}>{state ?? t('não conectado')}</Text>
        </View>
        <YouSmallButton title={state == null ? t('Conectar') : t('Trocar')} onClick={onConnect} />
      </YouRow>
    </YouSwipeRow>
  )
}

function github(s: Record<string, JSON>): string | null {
  const o = obj(at(s, 'github'))
  if (o === undefined) return null
  const user = plain(at(o, 'user'))
  return user !== undefined ? `@${user}` : (plain(at(o, 'error')) ?? null)
}

function telegram(s: Record<string, JSON>): string | null {
  const o = obj(at(s, 'telegram'))
  if (o === undefined) return null
  const chat = plain(at(o, 'chat'))
  if (chat !== undefined) return t('com %@', chat)
  const bot = plain(at(o, 'bot'))
  return bot !== undefined ? t('%@, falta parear', bot) : null
}

/** A sheet's form, scrolling, with room under it. */
function SheetColumn({ children }: { children?: ReactNode }) {
  return (
    <ScrollView keyboardShouldPersistTaps="handled" contentContainerStyle={{ paddingBottom: 24 }}>
      {children}
    </ScrollView>
  )
}

/** A token for GitHub, Telegram's bot or Jev: checked by the service before it's kept. */
export function TokenSheet({ kind, onDismiss }: { kind: string; onDismiss: () => void }) {
  const store = useStore()
  const success = rememberYouSuccess()
  const [value, setValue] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const help =
    kind === 'github'
      ? t('Com ele o Tucano faz push e abre PRs. Use um token com acesso aos repositórios que o time mexe.')
      : kind === 'telegram'
        ? t('Crie um bot com o @BotFather e cole o token. Depois mande /start com o código que aparece.')
        : t('A chave da TypeSafe, pro Jev rotear e achar o que clicar.')
  return (
    <Sheet
      onDismiss={onDismiss}
      title={kind === 'github' ? 'GitHub' : kind === 'telegram' ? 'Telegram' : 'Jev'}
      confirm={t('Salvar')}
      confirmEnabled={value.length > 0 && !busy}
      busy={busy}
      onConfirm={() => {
        setBusy(true)
        store.launch(async () => {
          try {
            switch (kind) {
              case 'github':
                await store.request('setGithubToken', { token: value })
                break
              case 'telegram':
                await store.request('setTelegramToken', { token: value })
                break
              default:
                await store.request('setJevKey', { key: value })
            }
            success()
            onDismiss()
          } catch (e) {
            setError(youWords(e))
          } finally {
            setBusy(false)
          }
        })
      }}
    >
      <SheetColumn>
        <YouSection footer={help}>
          <YouField
            placeholder={kind === 'telegram' ? t('Token do bot (do @BotFather)') : kind === 'github' ? t('Token do GitHub') : t('Chave da TypeSafe')}
            value={value}
            onChange={setValue}
            secret
          />
        </YouSection>
        {error != null ? <YouErrorLine text={error} /> : null}
      </SheetColumn>
    </Sheet>
  )
}
