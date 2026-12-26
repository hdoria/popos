import { useEffect, useRef, useState, type ReactNode } from 'react'
import { Platform, ScrollView, Text, View } from 'react-native'
import { useNav } from '../app/Nav'
import { type Store, useStore } from '../app/Store'
import {
  HarnessMcp,
  LocalSkill,
  at,
  bool,
  obj,
  plain,
  utf8Decode,
  type JSON,
} from '../core/Models'
import { Icon, Icons } from '../ui/Design'
import { t } from '../ui/L10n'
import { Confirm, Screen, Sheet } from '../ui/Scaffolds'
import { body, useTheme } from '../ui/Theme'
import { shareFiles, youSharedFile } from './WebView'
import {
  YouAction,
  YouDivider,
  YouErrorLine,
  YouField,
  YouList,
  YouLoading,
  YouRow,
  YouRows,
  YouSection,
  YouSmallButton,
  YouSpinner,
  YouSwipe,
  YouSwipeRow,
  YouText,
  YouUnavailable,
  rememberYouSuccess,
  youPickDocument,
  youReadPicked,
  youSection,
  youWords,
} from './YouForms'

const MONO = Platform.OS === 'ios' ? 'Menlo' : 'monospace'

/** Bytes as base64, no line breaks (Kotlin's Base64.encodeToString(data, NO_WRAP)). */
function base64(data: Uint8Array): string {
  const A = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'
  let out = ''
  let i = 0
  for (; i + 2 < data.length; i += 3) {
    const n = (data[i] << 16) | (data[i + 1] << 8) | data[i + 2]
    out += A[(n >> 18) & 63] + A[(n >> 12) & 63] + A[(n >> 6) & 63] + A[n & 63]
  }
  const rest = data.length - i
  if (rest === 1) {
    const n = data[i] << 16
    out += A[(n >> 18) & 63] + A[(n >> 12) & 63] + '=='
  } else if (rest === 2) {
    const n = (data[i] << 16) | (data[i + 1] << 8)
    out += A[(n >> 18) & 63] + A[(n >> 12) & 63] + A[(n >> 6) & 63] + '='
  }
  return out
}

/** The parts of "Integrações" this Tucano answers. With none, nothing leads to the screen. */
export function advancedSections(store: Store) {
  const github = store.serves('setGithubToken')
  const telegram = store.serves('setTelegramToken', 'unpairTelegram')
  const jev = store.serves('setJevKey')
  const exporting = store.serves('exportTeam')
  const team = store.serves('importTeam')
  const agents = store.serves('importAgents')
  const integrations = github || telegram || jev
  const files = exporting || team || agents
  return { github, telegram, jev, export: exporting, team, agents, integrations, files, any: integrations || files }
}

/**
 * The services the Tucano talks to: GitHub, Telegram, Jev. Plus the team as a file. (Advanced.swift)
 */
export function AdvancedScreen() {
  const store = useStore()
  const nav = useNav()
  const T = useTheme()
  const [pendingImport, preview] = useState<{message:string; confirm:()=>void} | null>(null)
  const [token, setToken] = useState<string | null>(null) // the kind whose token is asked
  const [disconnecting, setDisconnecting] = useState<[string, string] | null>(null) // kind, name: asked first

  const load = (data: Uint8Array, send: (data: Uint8Array) => Promise<string | null>) => {
    store.launch(async () => {
      try {
        store.notice = (await send(data)) ?? t('Importado')
      } catch (e) {
        store.problem = youWords(e)
      }
    })
  }
  /** The system's file picker, then the file read (Kotlin's OpenDocument launcher and its result). */
  const importing = (types: string[], send: (data: Uint8Array) => Promise<string | null>) => {
    store.launch(async () => {
      const uri = await youPickDocument(types)
      if (uri == null) return
      const picked = await youReadPicked(uri)
      if (picked == null) {
        store.problem = t('Não consegui ler o arquivo.')
        return
      }
      const [name, data] = picked
      const sample = types.includes('application/zip') ? t('Os agentes do ZIP serão importados para este espaço.') : utf8Decode(data.slice(0,320))
      const message = [store.settings.workspaceName, store.server.name, name + ' · ' + Math.ceil(data.length / 1024) + ' KB', sample].filter(Boolean).join('\n\n')
      preview({message, confirm: () => load(data,send)})
    })
  }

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
        {shown.integrations && youSection(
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
        {shown.files && youSection(
          { header: t('Time') },
          <>
            {shown.export ? <YouAction
              title={t('Exportar o time')}
              icon={Icons.Upload}
              onClick={() =>
                store.launch(async () => {
                  try {
                    const text = plain(await store.request('exportTeam')) ?? ''
                    await shareFiles([await youSharedFile(t('time-tucano.md'), text)])
                  } catch (e) {
                    store.problem = youWords(e)
                  }
                })
              }
            /> : null}
            {shown.export && shown.team ? <YouDivider /> : null}
            {shown.team ? <YouAction
              title={t('Importar um time (Markdown)')}
              icon={Icons.Download}
              onClick={() =>
                importing(['text/markdown', 'text/plain', 'text/*', 'application/octet-stream'], async (data) => plain(await store.request('importTeam', { text: utf8Decode(data) })) ?? null)
              }
            /> : null}
            {(shown.export || shown.team) && shown.agents ? <YouDivider /> : null}
            {shown.agents ? <YouAction
              title={t('Importar agentes de outro app (.zip)')}
              icon={Icons.FolderZip}
              onClick={() => importing(['application/zip', 'application/x-zip-compressed'], async (data) => plain(await store.request('importAgents', { data: base64(data) })) ?? null)}
            /> : null}
          </>,
        )}
      </YouList>
      {pendingImport && <Confirm title={t('Confirmar importação')} message={pendingImport.message} action={t('Importar')}
        onDismiss={() => preview(null)} onConfirm={() => { pendingImport.confirm(); preview(null) }} />}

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

/** Whether the screen is still there, for what an async step sets after it. */
function useAlive() {
  const alive = useRef(true)
  useEffect(() => {
    alive.current = true
    return () => {
      alive.current = false
    }
  }, [])
  return alive
}

/** The server's own Claude Code and Codex skills, to link: the agents read them from there. */
export function LocalSkillsSheet({ onDismiss }: { onDismiss: () => void }) {
  const store = useStore()
  const T = useTheme()
  const alive = useAlive()
  const [list, setList] = useState<LocalSkill[] | null>(null)
  const [linking, setLinking] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null) // shown here, inside the sheet
  const load = async () => {
    try {
      const l = await store.request('localSkills', {}, LocalSkill.list)
      if (!alive.current) return
      setList(l)
      setError(null)
    } catch (e) {
      if (alive.current) setError(youWords(e))
    }
  }
  useEffect(() => {
    void load()
  }, []) // eslint-disable-line react-hooks/exhaustive-deps
  const items = list ?? []
  return (
    <Sheet onDismiss={onDismiss} title={t('Do Claude Code e Codex')} cancel={null} confirm={t('Pronto')} onConfirm={onDismiss}>
      <View style={{ flex: 1 }}>
        <YouList refresh={load}>
          {error != null ? youSection(<YouErrorLine text={error} />) : null}
          {items.length > 0
            ? youSection(
                <YouRows
                  items={items}
                  keyOf={(sk) => sk.source}
                  row={(sk) => {
                    const linked = store.skills.some((x) => x.source === sk.source)
                    return (
                      <YouRow>
                        <View style={{ flex: 1, gap: 2 }}>
                          <Text style={[body(15, 'semibold'), { fontFamily: MONO, color: T.text }]}>{sk.name}</Text>
                          <Text numberOfLines={2} style={[body(12), { color: T.text2 }]}>{sk.description ?? ''}</Text>
                          <Text style={[body(11), { color: T.text3 }]}>{sk.origin ?? ''}</Text>
                        </View>
                        {linked ? (
                          <Icon name={Icons.Check} color={T.good} accessibilityLabel={t('Ligada')} />
                        ) : linking === sk.source ? (
                          <YouSpinner size={18} />
                        ) : (
                          <YouSmallButton
                            title={t('Ligar')}
                            enabled={linking == null}
                            onClick={() => {
                              setLinking(sk.source)
                              store.launch(async () => {
                                try {
                                  await store.request('linkSkill', { source: sk.source, agents: [] })
                                  setError(null)
                                } catch (e) {
                                  setError(t('Não consegui ligar %@. %@', sk.name, youWords(e)))
                                } finally {
                                  setLinking(null)
                                }
                              })
                            }}
                          />
                        )}
                      </YouRow>
                    )
                  }}
                />,
              )
            : null}
        </YouList>
        {list == null && error == null ? (
          <YouLoading />
        ) : list != null && list.length === 0 ? (
          <Centered>
            <YouUnavailable title={t('Nenhuma skill no servidor')} icon={Icons.AutoFixHigh} />
          </Centered>
        ) : null}
      </View>
    </Sheet>
  )
}

/** In the middle of what's around it, over it (Kotlin's `Modifier.align(Alignment.Center)` in a Box). */
function Centered({ children }: { children?: ReactNode }) {
  return (
    <View pointerEvents="box-none" style={{ position: 'absolute', left: 0, top: 0, right: 0, bottom: 0, justifyContent: 'center' }}>
      {children}
    </View>
  )
}

/** The MCP servers set up in the server's Claude Code, Codex or OpenCode, to bring in as connectors. */
export function HarnessMcpsSheet({ onDismiss }: { onDismiss: () => void }) {
  const store = useStore()
  const T = useTheme()
  const alive = useAlive()
  const [list, setList] = useState<HarnessMcp[] | null>(null)
  const [bringing, setBringing] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null) // shown here, inside the sheet
  const load = async () => {
    try {
      const l = await store.request('harnessMcps', {}, HarnessMcp.list)
      if (!alive.current) return
      setList(l)
      setError(null)
    } catch (e) {
      if (alive.current) setError(youWords(e))
    }
  }
  useEffect(() => {
    void load()
  }, []) // eslint-disable-line react-hooks/exhaustive-deps
  const items = list ?? []
  return (
    <Sheet onDismiss={onDismiss} title={t('Do Claude Code e Codex')} cancel={null} confirm={t('Pronto')} onConfirm={onDismiss}>
      <View style={{ flex: 1 }}>
        <YouList refresh={load}>
          {error != null ? youSection(<YouErrorLine text={error} />) : null}
          {items.length > 0
            ? youSection(
                <YouRows
                  items={items}
                  keyOf={(m) => m.key}
                  row={(m) => (
                    <YouRow>
                      <View style={{ flex: 1, gap: 2 }}>
                        <Text style={[body(15, 'semibold'), { color: T.text }]}>{m.name}</Text>
                        <Text numberOfLines={1} style={[body(12), { fontFamily: MONO, color: T.text3 }]}>{m.address ?? ''}</Text>
                        {m.missing != null && m.missing.length > 0 ? <Text style={[body(11), { color: T.warn }]}>{t('Precisa de: %@', m.missing.join(', '))}</Text> : null}
                      </View>
                      {m.added === true ? (
                        <Icon name={Icons.Check} color={T.good} accessibilityLabel={t('Trazido')} />
                      ) : bringing === m.key ? (
                        <YouSpinner size={18} />
                      ) : (
                        <YouSmallButton
                          title={t('Trazer')}
                          enabled={bringing == null}
                          onClick={() => {
                            setBringing(m.key)
                            store.launch(async () => {
                              try {
                                await store.request('importHarnessMcp', { key: m.key })
                                setError(null)
                                await load()
                              } catch (e) {
                                setError(t('Não consegui trazer %@. %@', m.name, youWords(e)))
                              } finally {
                                setBringing(null)
                              }
                            })
                          }}
                        />
                      )}
                    </YouRow>
                  )}
                />,
              )
            : null}
        </YouList>
        {list == null && error == null ? (
          <YouLoading />
        ) : list != null && list.length === 0 ? (
          <Centered>
            <YouUnavailable title={t('Nada configurado no servidor')} icon={Icons.Extension} />
          </Centered>
        ) : null}
      </View>
    </Sheet>
  )
}
