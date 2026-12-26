import { useEffect, useState, type ReactNode } from 'react'
import { FlatList, Text, View } from 'react-native'
import { shareExport } from '../app/ExportFile'
import { Route } from '../app/Nav'
import { pickedSource } from '../app/PickedFile'
import { Refusal, type Store, useStore } from '../app/Store'
import { AGENT_FILE, type AgentFile, ExportDesk, type FileAgent, FileProblem, type FileSkill, ImportDesk, excerpt, oneLine, pieces } from '../core/AgentTransfer'
import { Turns } from '../core/Turns'
import type { Agent } from '../core/Models'
import { AgentFace } from '../ui/Components'
import { BigButton, GroupLabel, Icons, SoftButton, card } from '../ui/Design'
import { t, tp } from '../ui/L10n'
import { Sheet } from '../ui/Scaffolds'
import { body, useTheme } from '../ui/Theme'
import { effortName } from './AgentEditor'
import { FormColumn, FormError, FormSection, FormSheet, FormToggle, SmallButton, rememberHaptics } from './TeamKit'
import { shareFiles } from './WebView'
import { youPickDocument } from './YouForms'

// Taking agents out in a file and bringing them in from one, as the page does it
// (src/renderer/src/components/AgentTransfer.tsx). The rules are in core/AgentTransfer.ts. (AgentTransfer.swift)

/** Signed out, or no longer allowed, the sheet goes at once, with all it held. Closed any other way, its desk closes too. */
function useLeaving(allowed: boolean, desk: { close(): void }, onDismiss: () => void): boolean {
  const { phase } = useStore()
  const out = !allowed || phase === 'signedOut'
  useEffect(() => () => desk.close(), [desk])
  useEffect(() => {
    if (!out) return
    desk.close()
    onDismiss()
  }, [out]) // eslint-disable-line react-hooks/exhaustive-deps
  return out
}

/** What went wrong, in the server's words or the app's: never the file's. */
function words(e: unknown): string {
  if (e instanceof Refusal) return e.why
  if (e instanceof FileProblem) return e.problem === 'long' ? t('É texto demais para um arquivo só. Use menos agentes.') : t('Não consegui ler o arquivo.')
  return t('Resposta inesperada do servidor.')
}

/** What went wrong, said by a screen reader as it shows up. */
function Wrong({ text }: { text: string }) {
  return <View accessibilityLiveRegion="assertive"><FormError text={text} /></View>
}

/** Choosing the agents, reading what goes in the file, and sharing it. */
export function AgentExport({ agent, onDismiss }: { agent: Agent; onDismiss: () => void }) {
  const store = useStore()
  const T = useTheme()
  const [, redraw] = useState(0)
  const [desk] = useState(() => new ExportDesk(store, agent.id, () => redraw((n) => n + 1)))
  const [error, setError] = useState<string | null>(null)
  if (useLeaving(store.exportsAgents, desk, onDismiss)) return null

  const { file, blocked } = desk
  const prepare = () => {
    setError(null)
    desk.prepare().catch((e: unknown) => setError(words(e)))
  }
  return (
    <Sheet onDismiss={onDismiss} title={t('Exportar agentes')}>
      {file !== null ? (
        <Written store={store} file={file} back={() => desk.back()} />
      ) : (
        <FormColumn>
          <View style={{ paddingHorizontal: 20, gap: 10 }}>
            <Text style={[body(15), { color: T.text }]}>{t('Gere um arquivo para usar em outra instalação.')}</Text>
            <Text style={[body(14), { color: T.text2 }]}>{t('Vai no arquivo: nome, identificador, papel, aparência, esforço, instruções e as skills que cada um usa.')}</Text>
            <Text style={[body(14), { color: T.text2 }]}>{t('Nunca vai: conversas, memórias, documentos, acessos, conexões, canais, rotinas e modelos de IA.')}</Text>
          </View>
          {error !== null ? <Wrong text={error} /> : null}
          <FormSection header={t('Agentes para exportar')} footer={blocked === 'many' ? t('Um arquivo leva até %lld agentes.', AGENT_FILE.agents) : null} footerSpoken>
            {desk.choices.map((a) => (
              <FormToggle key={a.id} title={oneLine(a.name)} checked={desk.has(a.id)} onChange={() => desk.toggle(a.id)} />
            ))}
          </FormSection>
          <View style={{ paddingHorizontal: 16 }}>
            <BigButton title={desk.preparing ? t('Preparando o arquivo…') : t('Preparar o arquivo')} enabled={blocked === null && !desk.preparing} busy={desk.preparing} onClick={prepare} />
          </View>
        </FormColumn>
      )}
    </Sheet>
  )
}

/** The file as the server wrote it, to be read before it leaves the phone. */
function Written({ store, file, back }: { store: Store; file: AgentFile; back: () => void }) {
  const T = useTheme()
  const [turns] = useState(() => new Turns())
  const share = () => {
    void turns.run('share', async () => {
      try {
        await shareExport(file.name, file.text, (out) => shareFiles([out]))
      } catch {
        store.problem = t('Não consegui gerar o arquivo neste aparelho.')
      }
    })
  }
  const skills = file.skills.length === 0 ? t('nenhuma skill') : tp('%lld skills', file.skills.length)
  return (
    <FormColumn>
      <View style={{ paddingHorizontal: 20, gap: 10 }}>
        <Text accessibilityLiveRegion="polite" style={[body(16, 'semibold'), { color: T.text }]}>{t('O arquivo tem %@ e %@.', tp('%lld agentes', file.agents.length), skills)}</Text>
        <Text style={[body(14), { color: T.text2 }]}>
          {t('Releia as instruções e as skills antes de compartilhar o arquivo. Elas foram escritas por pessoas e podem ter nomes, preços ou contatos.')}
        </Text>
      </View>
      {file.findings.length > 0 ? (
        <FormSection
          header={t('Veja estes pontos primeiro')}
          footer={file.more ? t('A lista para em %lld e pode haver mais: leia abaixo tudo o que está no arquivo.', file.findings.length) : null}
        >
          {file.findings.map((f, i) => (
            <View key={i} style={{ paddingVertical: 10, gap: 4 }}>
              <Text style={[body(13, 'semibold'), { color: T.text2 }]}>{[findingName(f.kind), oneLine(f.where)].join(' · ')}</Text>
              <Quoted text={f.text} title={findingName(f.kind)} />
            </View>
          ))}
        </FormSection>
      ) : null}
      <View style={{ paddingHorizontal: 16, gap: 8 }}>
        <GroupLabel text={t('Tudo o que está no arquivo')} style={{ paddingLeft: 4 }} />
        <Quoted text={file.text} title={file.name} />
      </View>
      <View style={{ paddingHorizontal: 16, gap: 10 }}>
        <BigButton title={t('Compartilhar')} icon={Icons.IosShare} onClick={share} />
        <SoftButton title={t('Voltar')} onClick={back} />
      </View>
    </FormColumn>
  )
}

function findingName(kind: string): string {
  switch (kind) {
    case 'secret': return t('Senha ou chave')
    case 'email': return t('E-mail')
    case 'number': return t('Telefone ou documento')
    case 'link': return t('Endereço')
    case 'person': return t('Nome de pessoa')
    default: return oneLine(kind)
  }
}

/** Picking a file, reading what it brings, and only then bringing it in. */
export function AgentImport({ onDismiss }: { onDismiss: () => void }) {
  const store = useStore()
  const T = useTheme()
  const haptics = rememberHaptics()
  const [, redraw] = useState(0)
  const [desk] = useState(() => new ImportDesk(store, () => redraw((n) => n + 1)))
  const [turns] = useState(() => new Turns())
  const [error, setError] = useState<string | null>(null)
  const { agents } = store
  useEffect(() => desk.look(), [desk, agents])

  const { done } = desk
  useEffect(() => {
    if (done === null) return
    haptics.success()
    store.notice = tp('%lld agentes entraram em teste.', done.length)
    void open(store, done[0]?.id)
    onDismiss()
  }, [done]) // eslint-disable-line react-hooks/exhaustive-deps
  if (useLeaving(store.importsAgents, desk, onDismiss)) return null

  /** Only the latest thing asked may say what went wrong. */
  const run = (work: Promise<void>) => {
    setError(null)
    work.catch((e: unknown) => setError(words(e)))
  }
  const pick = () => {
    void turns.run('pick', async () => {
      const picked = await youPickDocument(['application/json', 'text/markdown', 'text/plain', 'text/*', 'application/octet-stream'])
      if (picked === null) return
      run(desk.pick(pickedSource(picked)))
    })
  }
  const { preview, reading, repeats, sending, unsure } = desk
  return (
    <FormSheet onDismiss={onDismiss} title={t('Importar agentes')} dirty={false} busy={sending}>
      <FormColumn>
        <View style={{ paddingHorizontal: 20, gap: 10 }}>
          <Text style={[body(15), { color: T.text }]}>
            {t('Nada foi salvo ainda. Um arquivo pode vir de qualquer pessoa: leia o que cada agente recebe como instrução antes de importar.')}
          </Text>
          <Text style={[body(14), { color: T.text2 }]}>
            {t('Os agentes entram em teste e sem nenhum acesso. Até você liberar, só quem gerencia agentes os vê, e eles não leem as pastas e skills abertas a todos os agentes.')}
          </Text>
        </View>
        <View style={{ paddingHorizontal: 16 }}>
          <SoftButton title={reading ? t('Lendo o arquivo…') : preview === null ? t('Escolher um arquivo') : t('Escolher outro arquivo')} icon={Icons.InsertDriveFile} enabled={!sending} onClick={pick} />
        </View>
        {error !== null ? <Wrong text={error} /> : null}
        {preview !== null ? (
          <>
            {preview.agents.map((a) => <AgentComing key={a.handle} a={a} />)}
            {preview.skills.length > 0 ? <GroupLabel text={t('Skills')} style={{ paddingHorizontal: 20 }} /> : null}
            {preview.skills.map((s) => <SkillComing key={s.name} s={s} />)}
            {preview.left.length > 0 ? (
              <FormSection header={t('Está no arquivo e não entra')}>
                {preview.left.map((x) => <Text key={x} style={[body(15), { color: T.text, paddingVertical: 8 }]}>{leftName(x)}</Text>)}
              </FormSection>
            ) : null}
            {unsure && !sending ? (
              <View style={{ paddingHorizontal: 16 }}>
                <View accessibilityLiveRegion="polite" style={[card(T), { gap: 10 }]}>
                  <Text style={[body(15, 'semibold'), { color: T.text }]}>{t('Não deu para confirmar a importação, e os agentes podem ter entrado.')}</Text>
                  <Text style={[body(13), { color: T.text2 }]}>
                    {repeats
                      ? t('Tente de novo: se eles já entraram, nada entra duas vezes.')
                      : t('Confira a prévia de novo antes de importar: se eles já entraram, os nomes aparecem como já em uso aqui.')}
                  </Text>
                  {repeats ? (
                    <SoftButton title={t('Tentar de novo')} enabled={!reading} onClick={() => run(desk.confirm())} />
                  ) : (
                    <SoftButton title={t('Conferir de novo')} enabled={!reading} onClick={() => run(desk.recheck())} />
                  )}
                </View>
              </View>
            ) : (
              <View style={{ paddingHorizontal: 16 }}>
                <BigButton
                  title={sending ? t('Importando…') : tp('Importar %lld agentes', preview.agents.length)}
                  enabled={!sending && !reading}
                  busy={sending}
                  onClick={() => run(desk.confirm())}
                />
              </View>
            )}
          </>
        ) : null}
      </FormColumn>
    </FormSheet>
  )
}

/** The page of the first one that came, when this person sees it. */
async function open(store: Store, id: string | undefined): Promise<void> {
  if (id === undefined) return
  if (store.agent(id) === null) await store.reload().catch(() => {})
  if (store.phase !== 'signedOut' && store.agent(id) !== null) store.go(Route.Agent(id))
}

function leftName(what: string): string {
  switch (what) {
    case 'access': return t('Acessos')
    case 'models': return t('Modelos de IA')
    case 'routines': return t('Rotinas')
    case 'channels': return t('Canais')
    case 'structure': return t('Áreas e a quem cada agente responde')
    case 'skills': return t('Skills, que só o proprietário ou um administrador adiciona')
    default: return oneLine(what)
  }
}

function AgentComing({ a }: { a: FileAgent }) {
  const T = useTheme()
  return (
    <View style={{ paddingHorizontal: 16 }}>
      <View style={[card(T), { gap: 12 }]}>
        <AgentFace agent={a.face} size={48} />
        <Said label={t('Nome')} text={a.name} />
        <Said label={t('Identificador')} text={`@${a.handle}`} />
        {a.role.length > 0 ? <Said label={t('Papel')} text={a.role} /> : null}
        {a.was !== null ? <Text style={[body(14), { color: T.text }]}>{t('"%@" ou o identificador dele já está em uso aqui, então entra com este nome e identificador.', oneLine(a.was))}</Text> : null}
        <Said label={t('Esforço de raciocínio')} text={effortName(a.effort)} />
        {a.skills.length > 0 ? <Said label={t('Skills')} text={a.skills.map(oneLine).join(', ')} /> : null}
        <Label text={t('Instruções')}>
          {a.instructions.trim().length > 0 ? <Quoted text={a.instructions} title={a.name} /> : <Text style={[body(15), { color: T.text2 }]}>{t('Sem instruções.')}</Text>}
        </Label>
      </View>
    </View>
  )
}

function SkillComing({ s }: { s: FileSkill }) {
  const T = useTheme()
  return (
    <View style={{ paddingHorizontal: 16 }}>
      <View style={[card(T), { gap: 12 }]}>
        <Said label={t('Nome')} text={s.name} />
        {s.was !== null ? <Text style={[body(14), { color: T.text }]}>{t('"%@" já está em uso aqui, então entra com este nome.', oneLine(s.was))}</Text> : null}
        <Label text={t('Descrição')}><Quoted text={s.description} title={s.name} /></Label>
        <Label text={t('Conteúdo')}><Quoted text={s.body} title={s.name} /></Label>
      </View>
    </View>
  )
}

/** The app's word for what follows. */
function Label({ text, children }: { text: string; children: ReactNode }) {
  const T = useTheme()
  return (
    <View style={{ gap: 4 }}>
      <Text style={[body(13, 'semibold'), { color: T.text2 }]}>{text}</Text>
      {children}
    </View>
  )
}

/** A short thing the file says, on one line, under the app's word for it. */
function Said({ label, text }: { label: string; text: string }) {
  const T = useTheme()
  return <Label text={label}><Text style={[body(15), { color: T.text }]}>{oneLine(text)}</Text></Label>
}

/**
 * What a file says, inside a box of its own, so it can't pass for the app: plain text, with no link to
 * touch. A long one shows its start, says there is more, and opens whole.
 */
function Quoted({ text, title }: { text: string; title: string }) {
  const T = useTheme()
  const [open, setOpen] = useState(false)
  const start = excerpt(text)
  return (
    <View style={{ gap: 8 }}>
      <View style={{ backgroundColor: T.bg, borderColor: T.track, borderWidth: 1, borderRadius: 12, padding: 12 }}>
        <Text style={[body(14), { color: T.text }]}>{start.more ? `${start.text}…` : start.text}</Text>
      </View>
      {start.more ? <SmallButton title={t('Continua: abrir o texto inteiro')} onClick={() => setOpen(true)} /> : null}
      {open ? <Whole text={text} title={title} onDismiss={() => setOpen(false)} /> : null}
    </View>
  )
}

/** All of a text, drawn a part at a time: a file goes up to a million characters. */
function Whole({ text, title, onDismiss }: { text: string; title: string; onDismiss: () => void }) {
  const T = useTheme()
  const [parts] = useState(() => pieces(text))
  return (
    <Sheet onDismiss={onDismiss} title={oneLine(title)} cancel={t('Voltar')}>
      <FlatList
        data={parts}
        keyExtractor={(_, i) => String(i)}
        contentContainerStyle={{ padding: 20 }}
        renderItem={({ item }) => <Text selectable style={[body(14), { color: T.text }]}>{item.replace(/\n$/, '')}</Text>}
      />
    </Sheet>
  )
}
