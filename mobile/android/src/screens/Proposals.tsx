import { useRef, useState } from 'react';
import { Platform, ScrollView, Text, View, useWindowDimensions } from 'react-native';
import { Refusal, useStore, type Store } from '../app/Store';
import {
  type CardField, type CardNote, type EditableText, type Ending, type OwnTexts, type ProposalCard, type TextKind, type ToolProposal,
  cardOf, editableTexts, reworded, sightOf, wrongText,
} from '../core/Proposals';
import type { RoutineTimes } from '../core/ProposalTimes';
import type { AgentReply } from '../core/Replies';
import { Standing } from '../core/Standing';
import { AgentFace } from '../ui/Components';
import { QuietButton, SoftButton } from '../ui/Design';
import { L10n, t } from '../ui/L10n';
import { Sheet } from '../ui/Scaffolds';
import { body, useTheme } from '../ui/Theme';
import { FormColumn, FormError, FormField, FormSection, FormSheet, rememberHaptics } from './TeamKit';

// What an agent proposes (Proposals.swift): all it would do, and the yes or no of whoever asked. What to show and how it
// ended is the core's to say (core/Proposals.ts); here are the words. What comes from the agent goes in a box of its own,
// as plain text, under a name this app gives it: nothing in it can pass for this app, and a link shows where it goes.

const MONO = Platform.OS === 'ios' ? 'Menlo' : 'monospace';

function heading(tool: ProposalCard['tool'], agent: string): string {
  const words: Record<ProposalCard['tool'], string> = {
    create_channel: t('Criar o canal fechado'),
    create_task: t('Pôr no seu quadro'),
    create_routine: t('Pôr nas suas rotinas'),
    create_wiki_page: t('Criar a página da wiki'),
    edit_wiki_page: t('Mudar a página da wiki'),
    create_document: t('Salvar o documento'),
    remember: t('Guardar na memória de %@', agent),
    service_propose: t('Executar em um serviço'),
  };
  return words[tool];
}

function labelOf(kind: TextKind | 'due' | 'when'): string {
  const words: Record<TextKind | 'due' | 'when', string> = {
    channel: t('Canal'),
    topic: t('Tema'),
    task: t('O que é para fazer'),
    details: t('Detalhes'),
    due: t('Prazo'),
    routine: t('Rotina'),
    when: t('Quando'),
    request: t('O que é pedido a cada vez'),
    page: t('Página'),
    pageText: t('O que a página diz'),
    before: t('Antes'),
    after: t('Depois'),
    document: t('Documento'),
    folder: t('Pasta'),
    documentText: t('O que o documento diz'),
    memory: t('O que será guardado'),
    service: t('Serviço'),
    action: t('Ação'),
    sent: t('O que será enviado'),
  };
  return words[kind];
}

function noteWords(note: CardNote, agent: string): string {
  const words: Record<CardNote, string> = {
    channelOnlyYou: t('Só você vai estar nele, e nada é criado antes da sua aprovação.'),
    taskByAgent: t('Quem faz: %@, quando você começar a tarefa no quadro.', agent),
    taskUnassigned: t('Ninguém foi escolhido para fazer. Você escolhe no quadro.'),
    taskOnlyYou: t('Só você lê o seu quadro, e nada é salvo antes da sua aprovação.'),
    routineHere: t('%@ responde aqui, por conta própria, nesses horários. A cada vez, lê só este pedido, e não a conversa.', agent),
    routineOnlyYou: t('Só você vê a sua rotina, e nada roda até você aprovar. Você pode mudá-la ou desligá-la em Rotinas.'),
    pageRest: t('O resto da página fica como está.'),
    pageEveryone: t('Toda a equipe lê a wiki. Nada é salvo antes da sua aprovação.'),
    documentNoFolder: t('Você não vê mais a pasta em que ele entraria.'),
    documentWaits: t('Nessa pasta, o que você salva aguarda a aprovação de um administrador.'),
    documentReaders: t('Quem vê essa pasta pode ler o documento. Nada é salvo antes da sua aprovação.'),
    memoryHere: t('Vale só para as próximas respostas nesta conversa, e quem lê a conversa pode ler esta memória. Nada é guardado antes da sua aprovação.'),
    serviceAccount: t('Vai com a conta conectada a este serviço, que é a mesma para todos aqui.'),
    serviceExactly: t('É exatamente isto que vai para o serviço, uma vez, e só se você aprovar.'),
    serviceAfterCode: t('Um agente pode ter rodado código nesta conversa antes deste pedido e lido arquivos enviados aqui. O que está escrito num arquivo pode mudar o pedido, então confira os dados.'),
    serviceAfterReading: t('Um agente pode ter lido uma imagem, um PDF ou uma página da web nesta conversa antes deste pedido. O que está escrito ali pode mudar o pedido, então confira os dados.'),
    serviceAfterBoth: t('Um agente pode ter rodado código e lido arquivos ou páginas da web nesta conversa antes deste pedido. O que está escrito ali pode mudar o pedido, então confira os dados.'),
  };
  return words[note];
}

function endingWords(ending: Ending): string {
  const words: Record<Ending, string> = {
    channelDone: t('Canal criado.'),
    taskDone: t('Está no seu quadro.'),
    routineDone: t('Está ligada, nas suas rotinas.'),
    pageDone: t('Está na wiki.'),
    documentDone: t('Está na pasta.'),
    documentDoneWaits: t('Foi para a pasta, onde o que você salva aguarda a aprovação de um administrador.'),
    memoryDone: t('Guardado. Você pode mudar ou apagar na página Memória.'),
    serviceDone: t('O serviço confirmou.'),
    channelFailed: t('Nada foi criado: esse nome já é de um canal que você lê.'),
    taskFailed: t('Nada foi salvo: seu quadro está cheio. Tire uma tarefa e peça de novo ao agente.'),
    routineFailed: t('Nada foi criado: esse agente já tem todas as rotinas que pode rodar, ou a data já passou.'),
    pageFailed: t('Nada foi salvo: a wiki já tem uma página com esse título ou não tem espaço para mais páginas.'),
    pageEditFailed: t('Nada foi salvo: a wiki não aceitou essa mudança. Peça de novo ao agente.'),
    documentFailed: t('Nada foi salvo: não há espaço para mais um arquivo, ou a pasta não aceitou este.'),
    memoryFailed: t('Nada foi guardado: este agente já guarda o máximo de memórias desta conversa. Apague uma na página Memória e peça de novo.'),
    serviceFailed: t('Não deu certo: não foi possível falar com o serviço, ou ele respondeu com um erro.'),
    refusedCreated: t('Você recusou. Nada foi criado.'),
    refusedSaved: t('Você recusou. Nada foi salvo.'),
    refusedKept: t('Você recusou. Nada foi guardado.'),
    refusedSent: t('Você recusou. Nada foi enviado.'),
    expiredCreated: t('Expirou sem decisão. Nada foi criado.'),
    expiredSaved: t('Expirou sem decisão. Nada foi salvo.'),
    expiredKept: t('Expirou sem decisão. Nada foi guardado.'),
    expiredSent: t('Expirou sem decisão. Nada foi enviado.'),
    revokedCreated: t('Nada foi criado: seu acesso mudou antes da aprovação.'),
    revokedSaved: t('Nada foi salvo: o seu acesso, ou o do agente, mudou antes da aprovação.'),
    revokedKept: t('Nada foi guardado: seu acesso mudou antes da aprovação.'),
    revokedSent: t('Nada foi enviado: o acesso a este serviço mudou antes da execução.'),
    pageChanged: t('Nada foi salvo: a página mudou depois que o agente leu. Peça de novo, e ele parte da página como está agora.'),
    documentChanged: t('Nada foi salvo: depois da proposta, a pasta foi movida, renomeada ou apagada, ou mudou quem a vê, quem pode mudá-la ou quais agentes a leem. Peça de novo.'),
    serviceChanged: t('Nada foi enviado: o serviço mudou esta ferramenta depois da proposta. Peça de novo ao agente.'),
    serviceRunning: t('Executando no serviço agora.'),
    serviceUnknown: t('O resultado é desconhecido: foi enviado, mas o serviço não confirmou. Confira lá antes de pedir de novo. Não será enviado outra vez.'),
    serviceReconnected: t('Nada foi enviado: alguém entrou de novo neste serviço depois da proposta, talvez com outra conta. Peça de novo ao agente.'),
    serviceBlocked: t('Nada foi enviado: este serviço, ou o endereço que renova a entrada dele, não está entre os destinos que a sua equipe permite. O dono ou um administrador pode incluir, e aí é só pedir de novo ao agente.'),
    unseen: t('Este pedido terminou, mas esta versão do app não mostra como. Confira no computador.'),
  };
  return words[ending];
}

const WELL: ReadonlySet<Ending> = new Set(['channelDone', 'taskDone', 'routineDone', 'pageDone', 'documentDone', 'documentDoneWaits', 'memoryDone', 'serviceDone', 'serviceRunning', 'refusedCreated', 'refusedSaved', 'refusedKept', 'refusedSent']);

function dayWords(date: string): string {
  return new Date(date + 'T00:00:00Z').toLocaleDateString(L10n.locale, { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' });
}

/** Every time it runs, on the server's clock, which it names. */
function timesWords({ on, at }: RoutineTimes, zone: string): string {
  const same = { everyDay: t('Todo dia'), weekdays: t('Seg a sex'), weekends: t('Fim de semana') };
  // 2023-01-01 was a Sunday.
  const weekday = (d: number) => new Date(Date.UTC(2023, 0, 1 + d)).toLocaleDateString(L10n.locale, { weekday: 'long', timeZone: 'UTC' });
  const days =
    on.kind === 'monthDay' ? t('Todo dia %lld do mês', on.day)
    : on.kind === 'date' ? t('Uma vez, %@', dayWords(on.date))
    : on.kind === 'days' ? on.days.map(weekday).join(', ')
    : same[on.kind];
  return t('%@ às %@, pelo relógio do servidor (%@)', days, at.join(', '), zone);
}

/** One field: this app's name for it, and what the agent wrote, whole unless `lines` cuts it. */
function FieldRow({ field, zone, lines }: { field: CardField; zone: string; lines?: number }) {
  const T = useTheme();
  const text = field.kind === 'due' ? dayWords(field.day) : field.kind === 'when' ? timesWords(field.times, zone) : field.text;
  const nothing = field.kind === 'after' && text.trim() === '';
  const mono = field.kind === 'sent' || field.kind === 'action';
  return (
    <View style={{ gap: 4 }}>
      <Text style={[body(13, 'semibold'), { color: T.text2 }]}>{labelOf(field.kind)}</Text>
      {nothing ? (
        <Text style={[body(14), { color: T.text2 }]}>{t('Nada: esse trecho sai da página.')}</Text>
      ) : (
        <View style={{ backgroundColor: T.sunk, borderRadius: 14, paddingHorizontal: 12, paddingVertical: 9 }}>
          <Text selectable numberOfLines={lines} style={[body(mono ? 13 : 15), { color: T.text }, mono ? { fontFamily: MONO } : null]}>{text}</Text>
        </View>
      )}
    </View>
  );
}

/** The proposal as this person would approve it: in the agent's words, or in theirs once they changed some. */
function asWritten(store: Store, p: ToolProposal): { shown: ToolProposal; texts: OwnTexts | null } {
  const typed = store.wordsOver(p.id);
  const own = typed === null ? null : reworded(p, typed);
  return own === null || Object.keys(own.texts).length === 0 ? { shown: p, texts: null } : { shown: own.proposal, texts: own.texts };
}

/**
 * All it would do, and the decision. A long one shows its beginning here and opens whole: only there can it be approved,
 * while it says what it said when it was opened. `wholeOf`: those words, in the sheet that shows them.
 * `among`: what it is in a list with, so a tap meant for the one that was in its place decides nothing.
 * `staysToTell`: whether the card it was decided on stays to say how it ended.
 */
export function Proposal({ reply, wholeOf = null, among = '', staysToTell, onDecided }: { reply: AgentReply; wholeOf?: string | null; among?: string; staysToTell?: () => boolean; onDecided?: () => void }) {
  const store = useStore();
  const T = useTheme();
  const haptics = rememberHaptics();
  const [opened, setOpened] = useState<string | null>(null);
  const [editing, setEditing] = useState(false);
  const [refused, setRefused] = useState<string | null>(null);
  const standing = useRef(new Standing()).current;
  standing.seen(among, performance.now());
  const p = reply.proposal;
  if (p === null) return null;
  const agent = store.agent(reply.agentId);
  const name = agent?.name ?? t('O agente');
  const { shown, texts } = asWritten(store, p);
  const card = cardOf(shown);
  const sight = sightOf(shown, wholeOf);
  const cut = sight.lines !== undefined;
  const open = () => setOpened(card?.words ?? null);
  // It says something else now: closed, to be opened and read again.
  if (opened !== null && opened !== card?.words) setOpened(null);
  const free = !store.isDeciding(reply);

  // Which one a button is for, to who hears it.
  const named = (title: string): string => (card === null ? title : `${title}. ${heading(card.tool, name)}: ${card.brief}`);

  const decide = (approve: boolean) => {
    if (!standing.takes(performance.now())) return;
    setRefused(null);
    store.launch(async () => {
      try {
        const ended = await store.decideProposal(reply, approve, texts);
        if (ended === null) return;
        const ending = ended === 'unconfirmed' ? null : ended.ending;
        const words = ending === null ? t('Sua decisão foi enviada, mas não consegui ver como terminou. Confira antes de pedir de novo.') : endingWords(ending);
        const well = ending !== null && WELL.has(ending);
        if (well && approve) haptics.success();
        if (ending === null || staysToTell?.() !== true) {
          if (well) store.notice = words;
          else store.problem = words;
        }
        onDecided?.();
      } catch (e) {
        if (!(e instanceof Refusal)) throw e;
        // Said here too: the notice may be under this sheet.
        if (wholeOf !== null) setRefused(e.why);
        store.problem = e.why;
      }
    });
  };

  return (
    <View style={{ alignSelf: 'stretch', gap: 10 }}>
      <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10 }}>
        <AgentFace agent={agent} size={30} />
        <View style={{ flex: 1 }}>
          {p.tool === 'remember' || card === null ? null : <Text style={[body(13), { color: T.text2 }]}>{name}</Text>}
          <Text accessibilityRole="header" style={[body(15, 'bold'), { color: T.text }]}>{card === null ? t('Pedido de %@', name) : heading(card.tool, name)}</Text>
        </View>
      </View>
      {card === null && p.waits ? (
        <Text style={[body(14), { color: T.text2 }]}>{t('Este pedido espera a sua decisão, mas esta versão do app não mostra tudo o que ele faria. Decida no computador.')}</Text>
      ) : null}
      {card?.fields.map((f) => <FieldRow key={f.kind} field={f} zone={store.serverZone ?? 'UTC'} lines={sight.lines} />)}
      {texts !== null ? <Text style={[body(13, 'semibold'), { color: T.text2 }]}>{t('Você mudou o texto. Se aprovar, ele vai exatamente como está aqui.')}</Text> : null}
      {!p.waits && p.edited ? <Text style={[body(13), { color: T.text2 }]}>{t('Você mudou o texto antes de aprovar.')}</Text> : null}
      {cut ? null : card?.notes.map((n) => <Text key={n} style={[body(13), { color: T.text2 }]}>{noteWords(n, name)}</Text>)}
      {p.ending !== null ? (
        <Text accessibilityLiveRegion="polite" style={[body(14, 'semibold'), { color: WELL.has(p.ending) ? T.text : T.danger }]}>{endingWords(p.ending)}</Text>
      ) : null}
      {refused !== null ? <Text accessibilityLiveRegion="polite" style={[body(14), { color: T.danger }]}>{refused}</Text> : null}
      {p.decidable && card !== null ? (
        <>
          <View style={{ flexDirection: 'row', gap: 8 }}>
            <SoftButton title={t('Recusar')} label={named(t('Recusar'))} text={T.danger} style={{ flex: 1 }} enabled={free} onClick={() => decide(false)} />
            {sight.approve ? (
              <SoftButton title={t('Aprovar')} label={named(t('Aprovar'))} color={T.action} text="#ffffff" style={{ flex: 1 }} enabled={free} onClick={() => decide(true)} />
            ) : (
              <SoftButton title={t('Ver e aprovar')} label={named(t('Ver e aprovar'))} color={T.action} text="#ffffff" style={{ flex: 1 }} enabled={free} onClick={open} />
            )}
          </View>
          {editableTexts(p).length > 0 ? <QuietButton title={t('Editar o texto')} label={named(t('Editar o texto'))} enabled={free} onClick={() => setEditing(true)} /> : null}
          {texts !== null ? <QuietButton title={t('Desfazer minhas mudanças')} label={named(t('Desfazer minhas mudanças'))} enabled={free} onClick={() => store.writeOver(p.id, null)} /> : null}
        </>
      ) : cut ? (
        <QuietButton title={t('Ver tudo')} label={named(t('Ver tudo'))} onClick={open} />
      ) : null}
      {opened !== null && opened === card?.words ? (
        <Sheet onDismiss={() => setOpened(null)} cancel={t('Fechar')}>
          <ScrollView contentContainerStyle={{ padding: 20, paddingBottom: 40 }}>
            <Proposal reply={reply} wholeOf={opened} staysToTell={staysToTell} onDecided={() => setOpened(null)} />
          </ScrollView>
        </Sheet>
      ) : null}
      {editing && p.decidable ? <WordsEditor p={p} started={texts} onDismiss={() => setEditing(false)} /> : null}
    </View>
  );
}

function editLabel(f: EditableText): string {
  switch (f.kind) {
    case 'name': return t('Nome do canal');
    case 'topic': return t('Tema (opcional)');
    case 'title': return t('O que é para fazer');
    case 'details': return t('Detalhes (opcional)');
    case 'argument': return f.label;
  }
}

/** Other words for it. Nothing here approves: using them goes back to the card, which then reads as it would run. */
function WordsEditor({ p, started, onDismiss }: { p: ToolProposal; started: OwnTexts | null; onDismiss: () => void }) {
  const store = useStore();
  const T = useTheme();
  const fields = editableTexts(p);
  const [before] = useState<OwnTexts>(() => Object.fromEntries(fields.map((f) => [f.at, started?.[f.at] ?? f.text])));
  const [typed, setTyped] = useState<OwnTexts>(() => ({ ...before, ...store.wordsTyped(p.id) }));
  const [wrong, setWrong] = useState<string | null>(null);
  const use = () => {
    const own = reworded(p, typed);
    if (own === null) {
      setWrong(wrongText(p, typed) ?? '');
      return;
    }
    store.writeOver(p.id, Object.keys(own.texts).length === 0 ? null : own.texts);
    close();
  };
  const close = () => {
    store.typeOver(p.id, null);
    onDismiss();
  };
  return (
    <FormSheet onDismiss={close} title={t('Editar o texto')} dirty={fields.some((f) => typed[f.at] !== before[f.at])} confirm={t('Usar')} onConfirm={use}>
      <FormColumn>
        {p.tool === 'service_propose' ? (
          <Text style={[body(14), { color: T.text2, paddingHorizontal: 20 }]}>{t('Só os textos mudam, mas um endereço, uma data ou uma opção podem ser um deles. Confira para onde vai antes de aprovar.')}</Text>
        ) : null}
        {fields.map((f) => (
          <FormSection key={f.at} header={editLabel(f)} footer={wrong === f.at ? (f.kind === 'name' ? t('O nome do canal precisa de pelo menos uma letra de A a Z, ou um número.') : t('Este texto é obrigatório, ou passou do tamanho.')) : null}>
            <FormField
              value={typed[f.at] ?? ''}
              onValueChange={(v: string) => {
                setWrong(null);
                const all = { ...typed, [f.at]: v };
                setTyped(all);
                store.typeOver(p.id, all);
              }}
              placeholder=""
              maxLength={f.max}
              singleLine={!f.lines}
              maxLines={f.lines ? 10 : undefined}
              capitalization={f.kind === 'argument' || f.kind === 'name' ? 'none' : 'sentences'}
              autoCorrect={f.kind !== 'argument' && f.kind !== 'name'}
            />
          </FormSection>
        ))}
        {wrong === '' ? <FormError text={t('Este texto é obrigatório, ou passou do tamanho.')} /> : null}
      </FormColumn>
    </FormSheet>
  );
}

/**
 * Over the field, in the conversation it came from: the one that waits the longest, and the next once this is decided.
 * With none waiting, the last one says how it ended, here or anywhere, until it is closed.
 */
export function ChatProposal({ conversationId, threadRootId }: { conversationId: string; threadRootId: string | null }) {
  const store = useStore();
  const T = useTheme();
  const { height } = useWindowDimensions();
  const waiting = store.proposals(conversationId, threadRootId)[0];
  const reply = waiting ?? store.endedProposal(conversationId, threadRootId);
  if (reply == null) return null;
  const id = reply.proposal?.id ?? '';
  // The next one waiting takes the place of the one just decided.
  const staysToTell = () => store.proposals(conversationId, threadRootId).length === 0 && store.endedProposal(conversationId, threadRootId)?.id === reply.id;
  return (
    <ScrollView
      key={reply.id}
      keyboardShouldPersistTaps="handled"
      style={{ flexGrow: 0, flexShrink: 0, maxHeight: height * 0.45, marginHorizontal: 12, marginBottom: 8, backgroundColor: T.panel, borderRadius: 20 }}
      contentContainerStyle={{ padding: 14 }}
    >
      <Proposal reply={reply} staysToTell={staysToTell} />
      {waiting === undefined ? <QuietButton title={t('Fechar')} onClick={() => store.closeProposal(id)} /> : null}
    </ScrollView>
  );
}
