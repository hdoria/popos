import { useState } from 'react';
import { ScrollView, Text, View } from 'react-native';
import { Refusal, useStore, type Store } from '../app/Store';
import { allInView } from '../core/Proposals';
import type { AgentReply } from '../core/Replies';
import { AgentFace } from '../ui/Components';
import { SoftButton } from '../ui/Design';
import { t } from '../ui/L10n';
import { Sheet } from '../ui/Scaffolds';
import { body, useTheme } from '../ui/Theme';
import { rememberHaptics } from './TeamKit';

// A memory an agent proposes to keep (Proposals.swift): exactly the words it would keep, and the yes or no of whoever
// asked. The server decides who sees it; this phone shows what it sends.

/** Says how it ended. The server may end it another way than asked. */
function tell(store: Store, ended: string): void {
  switch (ended) {
    case 'done':
      store.notice = t('Guardado. Você pode mudar ou apagar na página Memória.');
      break;
    case 'refused':
      store.notice = t('Você recusou. Nada foi guardado.');
      break;
    case 'expired':
      store.problem = t('Expirou sem decisão. Nada foi guardado.');
      break;
    case 'revoked':
      store.problem = t('Nada foi guardado: seu acesso mudou antes da aprovação.');
      break;
    case 'failed':
      store.problem = t('Nada foi guardado: este agente já guarda o máximo de memórias desta conversa. Apague uma na página Memória e peça de novo.');
      break;
    default:
      store.problem = t('Sua decisão foi enviada, mas não consegui ver como terminou. Confira na página Memória.');
  }
}

/** `maxTextHeight`: the room its words have here. Longer ones open whole on their own before anyone can approve them. */
export function MemoryProposal({ reply, maxTextHeight }: { reply: AgentReply; maxTextHeight?: number }) {
  const store = useStore();
  const T = useTheme();
  const haptics = rememberHaptics();
  const agent = store.agent(reply.agentId);
  const free = !store.isDeciding(reply);
  const [tall, setTall] = useState<number | null>(null);
  const [reading, setReading] = useState(false);
  const whole = allInView(tall, maxTextHeight);
  const decide = (approve: boolean) =>
    store.launch(async () => {
      try {
        const ended = await store.decideProposal(reply, approve);
        if (ended === null) return;
        if (ended === 'done') haptics.success();
        tell(store, ended);
      } catch (e) {
        if (!(e instanceof Refusal)) throw e;
        store.problem = e.why;
      }
    });
  const words = <Text selectable style={[body(16), { color: T.text }]}>{reply.proposal?.text ?? ''}</Text>;
  return (
    <View style={{ alignSelf: 'stretch', gap: 10 }}>
      <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10 }}>
        <AgentFace agent={agent} size={30} />
        <Text style={[body(15, 'bold'), { color: T.text, flex: 1 }]}>{t('Guardar na memória de %@', agent?.name ?? t('O agente'))}</Text>
      </View>
      {maxTextHeight === undefined ? words : <ScrollView nestedScrollEnabled onContentSizeChange={(_w, h) => setTall(h)} style={{ maxHeight: maxTextHeight, flexGrow: 0 }}>{words}</ScrollView>}
      <Text style={[body(13), { color: T.text2 }]}>
        {t('Vale só para as próximas respostas nesta conversa, e quem lê a conversa pode ler esta memória. Nada é guardado antes da sua aprovação.')}
      </Text>
      <View style={{ flexDirection: 'row', gap: 8 }}>
        <SoftButton title={t('Recusar')} text={T.danger} style={{ flex: 1 }} enabled={free} onClick={() => decide(false)} />
        {whole || tall === null ? (
          <SoftButton title={t('Aprovar')} color={T.action} text="#ffffff" style={{ flex: 1 }} enabled={free && whole} onClick={() => decide(true)} />
        ) : (
          <SoftButton title={t('Ver tudo')} color={T.action} text="#ffffff" style={{ flex: 1 }} enabled={free} onClick={() => setReading(true)} />
        )}
      </View>
      {reading ? (
        <Sheet onDismiss={() => setReading(false)} cancel={t('Fechar')}>
          <ScrollView contentContainerStyle={{ padding: 20 }}>
            <MemoryProposal reply={reply} />
          </ScrollView>
        </Sheet>
      ) : null}
    </View>
  );
}

/** Over the field, in the conversation it came from: the oldest one. The next shows once this is decided. */
export function ChatProposal({ conversationId, threadRootId }: { conversationId: string; threadRootId: string | null }) {
  const store = useStore();
  const T = useTheme();
  const reply = store.proposedMemories(conversationId, threadRootId)[0];
  if (reply === undefined) return null;
  return (
    <View style={{ marginHorizontal: 12, marginBottom: 8, padding: 14, backgroundColor: T.panel, borderRadius: 20 }}>
      <MemoryProposal key={reply.id} reply={reply} maxTextHeight={150} />
    </View>
  );
}
