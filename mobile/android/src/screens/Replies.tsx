import { useState } from 'react';
import { Pressable, ScrollView, Text, View } from 'react-native';
import { Route } from '../app/Nav';
import { Refusal, useLive, useStore, type Store } from '../app/Store';
import type { Message } from '../core/Models';
import type { AgentReply } from '../core/Replies';
import { AgentFace } from '../ui/Components';
import { Field, Icon, Icons, PillButton, WorkingDots } from '../ui/Design';
import { t } from '../ui/L10n';
import { Sheet } from '../ui/Scaffolds';
import { body, useTheme } from '../ui/Theme';
import { TalkText } from './TalkText';

// The replies this person asked for (Replies.swift): what is being written, with Stop, at the end of
// the messages; what failed, was stopped or was cut short, with another go, over the field. Which of
// them shows, and what each one takes, is ReplyBook's to say (core/Replies.ts).

/** What the server takes of a direction (src/shared/agents.ts AGENT_LIMITS.retryNote). */
const NOTE_LIMIT = 1000;

function nameOf(store: Store, reply: AgentReply): string {
  return store.agent(reply.agentId)?.name ?? t('O agente');
}

function goingText(store: Store, reply: AgentReply): string {
  if (reply.choosing) return t('Escolhendo quem responde…');
  if (reply.considering) return t('%@ está vendo se responde…', nameOf(store, reply));
  if (reply.status === 'pending') return t('%@ vai responder em instantes: está na fila.', nameOf(store, reply));
  return t('%@ está trabalhando…', nameOf(store, reply));
}

function endedText(store: Store, reply: AgentReply, over: boolean): string {
  if (reply.refusal === 'routine') return t('A resposta de %@ foi cancelada porque a rotina mudou, foi desligada ou foi apagada.', nameOf(store, reply));
  if (reply.refusal === 'access') return t('A resposta de %@ foi cancelada porque o acesso ou as informações consultadas mudaram.', nameOf(store, reply));
  if (reply.attempt === 'continue') return t('A resposta de %@ ficou incompleta.', nameOf(store, reply));
  if (reply.status === 'cancelled') return reply.choosing ? t('Você interrompeu a escolha de quem responde.') : t('Você interrompeu a resposta de %@.', nameOf(store, reply));
  if (reply.choosing && reply.lasting) return t('%@ não conseguiu responder.', t('A IA que escolhe quem responde'));
  if (reply.choosing && over) return t('Não deu para escolher quem responde. Marque um agente com @.');
  return reply.choosing ? t('Não deu para escolher quem responde. Marque um agente com @ ou tente de novo.') : t('%@ não conseguiu responder.', nameOf(store, reply));
}

/** The words so far: only this redraws as they arrive. */
function Words({ reply }: { reply: AgentReply }) {
  const store = useStore();
  const T = useTheme();
  const text = useLive(store.live(reply));
  return text.trim().length > 0 ? <TalkText text={text} size={16} boxes={T.panel} /> : null;
}

/** What is waiting or being written, each with its Stop. */
export function GoingReplies({ conversationId, threadRootId }: { conversationId: string; threadRootId: string | null }) {
  const store = useStore();
  const T = useTheme();
  const [stopping, setStopping] = useState<ReadonlySet<string>>(new Set());
  const inChannel = threadRootId == null && store.conversation(conversationId)?.isChannel === true;
  const stop = (reply: AgentReply) => {
    setStopping((now) => new Set(now).add(reply.id));
    store.launch(async () => {
      await store.stopReply(reply);
      setStopping((now) => new Set([...now].filter((id) => id !== reply.id)));
    });
  };
  return store.goingReplies(conversationId, threadRootId).map((reply) => {
    const { threadId } = reply;
    return (
      <View key={reply.id} style={{ paddingHorizontal: 16, paddingTop: 12, flexDirection: 'row', alignItems: 'flex-start', gap: 10 }}>
        {reply.choosing ? null : <AgentFace agent={store.agent(reply.agentId)} size={32} working />}
        <View style={{ flex: 1, gap: 8 }}>
          <View style={{ minHeight: 32, flexDirection: 'row', alignItems: 'center', gap: 8 }}>
            <WorkingDots />
            <Text style={[body(15), { color: T.text2, flexShrink: 1 }]}>{goingText(store, reply)}</Text>
          </View>
          {/* In a channel, an answer that goes to a thread is read there. */}
          {inChannel && threadId != null ? null : <Words reply={reply} />}
          <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8 }}>
            {store.serves('cancelAgentReply') ? (
              <PillButton title={t('Parar')} label={reply.choosing ? t('Parar a escolha de quem responde') : t('Parar a resposta de %@', nameOf(store, reply))} icon={Icons.Stop} fill={T.chip} text={T.text} enabled={!stopping.has(reply.id)} onClick={() => stop(reply)} />
            ) : null}
            {inChannel && threadId != null ? (
              <PillButton title={t('Abrir a thread')} icon={Icons.Forum} fill={T.accentSoft} text={T.actionText} onClick={() => store.go(Route.Thread(conversationId, threadId))} />
            ) : null}
          </View>
        </View>
      </View>
    );
  });
}

/** Under a routine's request: its run found nothing new, and no answer will come. */
export function NoNews({ message }: { message: Message }) {
  const T = useTheme();
  return message.noNews ? <Text style={[body(13), { color: T.text3 }]}>{t('Sem novidade.')}</Text> : null;
}

/** What ended without a whole answer, each with another go when there is one, or put away for now. */
export function ReplyAttempts({ conversationId, threadRootId }: { conversationId: string; threadRootId: string | null }) {
  const store = useStore();
  const T = useTheme();
  const [away, setAway] = useState<ReadonlySet<string>>(new Set());
  const [trying, setTrying] = useState<AgentReply | null>(null);
  const over = store.replyOver(conversationId, threadRootId);
  const ended = [...store.replyAttempts(conversationId, threadRootId), ...(over != null ? [over] : [])].filter((r) => !away.has(r.id));
  return (
    <>
      {ended.map((reply) => (
        <View key={reply.id} style={{ marginHorizontal: 12, marginBottom: 8, paddingLeft: 14, paddingVertical: 6, backgroundColor: T.panel, borderRadius: 16, flexDirection: 'row', alignItems: 'center', gap: 8 }}>
          <Text style={[body(14), { color: T.text2, flex: 1 }]}>{endedText(store, reply, reply === over)}</Text>
          {reply !== over ? (
            <PillButton
              title={reply.attempt === 'continue' ? t('Continuar') : t('Tentar de novo')}
              icon={reply.attempt === 'continue' ? Icons.PlayArrow : Icons.Refresh}
              fill={T.accentSoft}
              text={T.actionText}
              onClick={() => setTrying(reply)}
            />
          ) : null}
          <Pressable
            onPress={() => setAway((now) => new Set(now).add(reply.id))}
            accessibilityRole="button"
            accessibilityLabel={t('Dispensar')}
            style={{ width: 44, height: 44, alignItems: 'center', justifyContent: 'center' }}
          >
            <Icon name={Icons.Close} size={18} color={T.text3} />
          </Pressable>
        </View>
      ))}
      {trying != null ? <AttemptSheet key={trying.id} reply={trying} onDismiss={() => setTrying(null)} /> : null}
    </>
  );
}

/** Asking again, with a direction when it starts over, and what this go can and can't use. */
function AttemptSheet({ reply, onDismiss }: { reply: AgentReply; onDismiss: () => void }) {
  const store = useStore();
  const T = useTheme();
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const goesOn = reply.attempt === 'continue';
  // Not while this one is on its way: the news of it comes before its answer.
  const gone = !busy && store.attemptGone(reply);
  const said = gone ? t('Esta resposta já foi repetida ou não aceita outra tentativa.') : problem;
  const label = reply.choosing ? t('Orientação para quem responder (opcional)') : t('Orientação para %@ (opcional)', nameOf(store, reply));
  const send = () => {
    setBusy(true);
    setProblem(null);
    store.launch(async () => {
      try {
        await store.attemptReply(reply, note);
        onDismiss();
      } catch (e) {
        setBusy(false);
        if (!(e instanceof Refusal)) throw e;
        setProblem(e.why);
      }
    });
  };
  return (
    <Sheet title={goesOn ? t('Continuar') : t('Tentar de novo')} confirm={goesOn ? t('Continuar') : t('Tentar de novo')} confirmEnabled={!gone} busy={busy} dismissable={!busy} onConfirm={send} onCancel={() => { if (!busy) onDismiss(); }} onDismiss={onDismiss}>
      <ScrollView style={{ flexGrow: 0, flexShrink: 1 }} contentContainerStyle={{ padding: 20, gap: 12 }} keyboardShouldPersistTaps="handled">
        {goesOn ? null : (
          <>
            <Text style={[body(15, 'semibold'), { color: T.text }]}>{label}</Text>
            <View style={{ alignSelf: 'stretch', backgroundColor: T.panel, borderRadius: 14, borderWidth: 1, borderColor: T.border, padding: 11 }}>
              <Field value={note} onValueChange={setNote} accessibilityLabel={label} placeholder={t('O que deve ser diferente nesta tentativa?')} maxLength={NOTE_LIMIT} textStyle={body(16)} minLines={3} maxLines={8} capitalization="sentences" autoFocus editable={!busy} style={{ alignSelf: 'stretch' }} />
            </View>
          </>
        )}
        <Text style={[body(13), { color: T.text2 }]}>
          {t('O serviço de IA recebe o texto da conversa e as novas orientações. Todos aqui podem ler a resposta. Esta tentativa não usa ferramentas, documentos nem anexos. Ela só lê a wiki se uma página que a resposta usava foi editada nesse meio tempo.')}
        </Text>
        {said != null ? <Text accessibilityLiveRegion="polite" style={[body(13), { color: T.danger }]}>{said}</Text> : null}
      </ScrollView>
    </Sheet>
  );
}
