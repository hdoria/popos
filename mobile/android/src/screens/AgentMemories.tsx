import { useEffect, useState, useSyncExternalStore } from 'react';
import { ActivityIndicator, Pressable, Text, View } from 'react-native';
import { Route, useTabShown } from '../app/Nav';
import { Refusal, useStore, type Store } from '../app/Store';
import { AGENT_MEMORY_LIMIT, MemoryShelf, type AgentMemory } from '../core/AgentMemories';
import type { Agent } from '../core/Models';
import { GroupLabel } from '../ui/Design';
import { t } from '../ui/L10n';
import { Confirm } from '../ui/Scaffolds';
import { body, useTheme } from '../ui/Theme';
import { When } from '../ui/When';
import { FormColumn, FormError, FormField, FormSection, FormSheet, SmallButton, rememberHaptics } from './TeamKit';

// What the agents keep of the conversations this person reads (AgentMemories.swift): on the Memory page, of all of
// them; on an agent's page, its own. Who may change each one is the server's to say.

/** The memories of every agent, or of one, read while the screen shows. */
export function useMemoryShelf(agentId: string | null = null): MemoryShelf {
  const store = useStore();
  const shown = useTabShown();
  const [shelf] = useState(() => new MemoryShelf(store, agentId));
  useSyncExternalStore(shelf.subscribe, shelf.getVersion);
  useEffect(() => store.shows(shelf), [store, shelf]);
  const live = store.phase === 'live' && store.serves('agentMemories');
  useEffect(() => {
    if (live && shown) void shelf.load();
  }, [live, shown, shelf]);
  return shelf;
}

/** One agent's, on its page. */
export function AgentMemoriesOf({ agent }: { agent: Agent }) {
  const shelf = useMemoryShelf(agent.id);
  return <AgentMemories shelf={shelf} named={false} />;
}

/** The memories, each with Edit and Delete for who may. `named` says whose each one is. */
export function AgentMemories({ shelf, named }: { shelf: MemoryShelf; named: boolean }) {
  const store = useStore();
  const T = useTheme();
  const haptics = rememberHaptics();
  if (!store.serves('agentMemories')) return null;
  const { list, editing, removing } = shelf;
  const waiting = list === null && !shelf.failed;

  const remove = (m: AgentMemory) =>
    store.launch(async () => {
      try {
        if (await shelf.remove(m)) haptics.success();
      } catch (e) {
        if (!(e instanceof Refusal)) throw e;
        store.problem = e.why;
      }
    });

  return (
    <View style={{ gap: 10 }}>
      <View style={{ gap: 4, paddingHorizontal: named ? 20 : 0 }}>
        <GroupLabel text={t('O que os agentes guardam')} />
        <Text style={[body(13), { color: T.text3 }]}>{t('Cada memória foi aprovada por uma pessoa e só vale na conversa em que nasceu.')}</Text>
      </View>
      <View style={{ backgroundColor: T.panel, borderRadius: 22, paddingHorizontal: 16, paddingVertical: 4, marginHorizontal: named ? 16 : 0 }}>
        {shelf.failed ? (
          <View style={{ paddingVertical: 12, gap: 8, alignItems: 'flex-start' }}>
            <Text style={[body(15), { color: T.danger }]}>{t('Não consegui ler as memórias dos agentes.')}</Text>
            <SmallButton title={t('Tentar de novo')} onClick={() => void shelf.load()} />
          </View>
        ) : null}
        {waiting && store.phase === 'offline' ? <Text style={[body(15), { color: T.text2, paddingVertical: 12 }]}>{t('Sem conexão: tentando de novo')}</Text> : null}
        {waiting && store.phase !== 'offline' ? <ActivityIndicator color={T.text3} style={{ paddingVertical: 14 }} /> : null}
        {list !== null && list.memories.length === 0 && !shelf.failed ? (
          <Text style={[body(15), { color: T.text2, paddingVertical: 12 }]}>
            {t('Nenhuma memória ainda. Quando alguém conta uma decisão ou corrige o agente, ele pode propor guardar.')}
          </Text>
        ) : null}
        {list?.memories.map((m, i) => (
          <View key={m.id} style={{ paddingVertical: 12, gap: 6, borderTopWidth: i > 0 ? 1 : 0, borderTopColor: T.border }}>
            <Line store={store} m={m} named={named} />
            {m.canEdit ? (
              <View style={{ flexDirection: 'row', gap: 8, paddingTop: 2 }}>
                <SmallButton title={t('Editar')} label={`${t('Editar')}. ${m.brief}`} enabled={!shelf.busy(m.id)} onClick={() => { shelf.editing = m; }} />
                <SmallButton title={t('Apagar')} label={`${t('Apagar')}. ${m.brief}`} destructive enabled={!shelf.busy(m.id)} onClick={() => { shelf.removing = m; }} />
              </View>
            ) : null}
          </View>
        ))}
        {list?.more === true ? <Text style={[body(13), { color: T.text3, paddingVertical: 10 }]}>{t('Há memórias mais antigas que não aparecem aqui.')}</Text> : null}
      </View>
      {editing !== null ? <AgentMemoryEditor key={editing.id} shelf={shelf} memory={editing} onDismiss={() => { shelf.editing = null; }} /> : null}
      {removing !== null ? (
        <Confirm
          title={t('Apagar esta memória?')}
          message={t('Não dá pra desfazer.')}
          action={t('Apagar de vez')}
          destructive
          onDismiss={() => { shelf.removing = null; }}
          onConfirm={() => remove(removing)}
        />
      ) : null}
    </View>
  );
}

function Line({ store, m, named }: { store: Store; m: AgentMemory; named: boolean }) {
  const T = useTheme();
  const c = store.conversation(m.conversationId);
  const place = c == null ? null : c.isChannel ? t('em #%@', c.name) : t('na conversa privada com %@', store.agent(m.agentId)?.name ?? t('O agente'));
  const who = store.name(m.by);
  const origin = [named ? (store.agent(m.agentId)?.name ?? t('O agente')) : null, m.edited ? t('mudada por %@', who) : t('aprovada por %@', who), When.ago(m.at)];
  return (
    <>
      <Text selectable style={[body(15), { color: T.text }]}>{m.text}</Text>
      {m.used ? null : (
        <Text style={[body(13), { color: T.text2 }]}>
          {t('Fora de uso: nem todo mundo que lê a conversa hoje estava lá quando isto foi dito.')}
          {m.canEdit ? ` ${t('Para usar de novo, edite e salve: quem lê a conversa agora poderá ler esta memória.')}` : ''}
        </Text>
      )}
      <Text style={[body(12), { color: T.text3 }]}>{origin.filter((s) => s !== null).join(' · ')}</Text>
      {place !== null ? (
        <Pressable onPress={() => store.go(Route.Chat(m.conversationId))} accessibilityRole="link" hitSlop={8} style={{ alignSelf: 'flex-start' }}>
          <Text style={[body(12, 'semibold'), { color: T.actionText }]}>{place}</Text>
        </Pressable>
      ) : null}
    </>
  );
}

/** New words for a memory. Saved as it is, one out of use goes back to use. */
function AgentMemoryEditor({ shelf, memory, onDismiss }: { shelf: MemoryShelf; memory: AgentMemory; onDismiss: () => void }) {
  const store = useStore();
  const haptics = rememberHaptics();
  const [text, setText] = useState(memory.text);
  const [error, setError] = useState<string | null>(null);

  // Closes once the server kept it; a refusal or no connection shows here, with the text still typed.
  const save = () => {
    setError(null);
    store.launch(async () => {
      try {
        if (!(await shelf.edit(memory, text.trim()))) return;
        haptics.success();
        onDismiss();
      } catch (e) {
        if (!(e instanceof Refusal)) throw e;
        setError(e.why);
      }
    });
  };

  return (
    <FormSheet
      onDismiss={onDismiss}
      title={t('Editar memória')}
      dirty={text !== memory.text}
      busy={shelf.busy(memory.id)}
      confirm={t('Salvar')}
      confirmEnabled={text.trim().length > 0}
      onConfirm={save}
    >
      <FormColumn>
        <FormSection footer={memory.used ? null : t('Para usar de novo, edite e salve: quem lê a conversa agora poderá ler esta memória.')}>
          <FormField value={text} onValueChange={setText} placeholder={t('Texto da memória')} maxLength={AGENT_MEMORY_LIMIT} singleLine={false} minLines={3} maxLines={10} />
        </FormSection>
        {error !== null ? <FormError text={error} /> : null}
      </FormColumn>
    </FormSheet>
  );
}
