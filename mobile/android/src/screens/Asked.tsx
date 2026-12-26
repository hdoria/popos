import { useEffect, useState } from 'react';
import { Pressable, ScrollView, Text, View } from 'react-native';
import type { Question } from '../core/Models';
import { askedState } from '../core/Questions';
import { Refusal, useStore } from '../app/Store';
import { AgentFace, MarkdownView } from '../ui/Components';
import { BigButton, Field, Icon, Icons, SoftButton } from '../ui/Design';
import { t } from '../ui/L10n';
import { Sheet } from '../ui/Scaffolds';
import { body, useTheme } from '../ui/Theme';
import { useHapticFeedback } from './Chat';

// Questions agents ask people (People.swift): the row that shows one, the sheet that answers it.

/** One question: who asks, what, and for whom it waits. */
export function AskedRow({ question }: { question: Question }) {
  const store = useStore();
  const T = useTheme();
  const agent = store.agent(question.agentId);
  const late = question.deadlineAt > 0 && question.deadlineAt < Date.now();
  const headline = question.askedTo === store.you
    ? question.requestedBy === store.you || question.requestedBy.length === 0
      ? t('perguntou')
      : t('perguntou a você')
    : t('perguntou a %@', store.name(question.askedTo)); // someone I cover for, or late
  return (
    <View style={{ flexDirection: 'row', alignItems: 'center', gap: 12 }}>
      <AgentFace agent={agent} size={40} />
      <View style={{ flex: 1, gap: 2 }}>
        <View style={{ flexDirection: 'row', gap: 4 }}>
          <Text numberOfLines={1} style={[body(15, 'bold'), { color: T.text }]}>{agent?.name ?? t('Um agente')}</Text>
          <Text numberOfLines={1} ellipsizeMode="tail" style={[body(15), { color: T.text2, flexShrink: 1 }]}>{headline}</Text>
        </View>
        <Text numberOfLines={1} ellipsizeMode="tail" style={[body(15), { color: T.text3 }]}>{question.text.replace(/\n/g, ' ')}</Text>
      </View>
      {late ? <Icon name={Icons.MoreTime} size={20} color={T.warn} /> : null}
      <Icon name={Icons.AutoMirrored.Rounded.KeyboardArrowRight} size={18} color={T.text3} />
    </View>
  );
}

/** Answering a question, or closing it without an answer, right here. */
export function AnswerSheet({ question, openConversation, onDismiss }: { question: Question; openConversation: (id: string) => void; onDismiss: () => void }) {
  const store = useStore();
  const T = useTheme();
  const haptic = useHapticFeedback();
  const agent = store.agent(question.agentId);
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);

  // Answered elsewhere (another phone, the page, someone covering): nothing left to do here. After an access
  // that changed, only what was typed stays until the inbox is read again and says whether the question does.
  const now = askedState(store.asked, question.id, store.inboxKnown);
  const open = now === 'open';
  useEffect(() => {
    if (now === 'over') onDismiss();
  }, [now]); // eslint-disable-line react-hooks/exhaustive-deps

  let context: string;
  {
    const requester = question.requestedBy.length === 0 || question.requestedBy === store.you ? null : t('a pedido de %@', store.name(question.requestedBy));
    const c = question.conversationId != null ? store.conversation(question.conversationId) : null;
    const place = c != null ? (c.isChannel ? t('em #%@', c.name) : t('na conversa direta')) : null;
    const joined = [requester, place].filter((x): x is string => x != null).join(' · ');
    context = joined.length > 0 ? joined : t('pergunta pra você');
  }

  const send = () => {
    setBusy(true);
    store.launch(async () => {
      try {
        await store.answer(question, text.trim());
        haptic.performHapticFeedback('confirm');
        onDismiss();
      } catch (e) {
        if (!(e instanceof Refusal)) throw e;
        setProblem(e.why);
      }
      setBusy(false);
    });
  };

  const dismissQuestion = () => {
    setBusy(true);
    store.launch(async () => {
      try {
        await store.dismissQuestion(question);
        onDismiss();
      } catch (e) {
        if (!(e instanceof Refusal)) throw e;
        setProblem(e.why);
      }
      setBusy(false);
    });
  };

  const c = question.conversationId;
  return (
    <Sheet onDismiss={onDismiss} cancel={t('Fechar')}>
      <ScrollView style={{ flex: 1, alignSelf: 'stretch' }} contentContainerStyle={{ padding: 20, gap: 16 }} keyboardShouldPersistTaps="handled">
        {open ? (
          <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10 }}>
            <AgentFace agent={agent} size={36} />
            <View style={{ gap: 1, flexShrink: 1 }}>
              <Text style={[body(17, 'semibold'), { color: T.text }]}>{agent?.name ?? t('Um agente')}</Text>
              <Text style={[body(12), { color: T.text3 }]}>{context}</Text>
            </View>
          </View>
        ) : null}
        {open ? (
          <MarkdownView text={question.text} style={{ alignSelf: 'stretch', backgroundColor: T.panel, borderRadius: 16, padding: 14 }} />
        ) : (
          <Text style={[body(15), { color: T.text3 }]}>{t('Carregando…')}</Text>
        )}
        <View style={{ alignSelf: 'stretch', backgroundColor: T.panel, borderRadius: 14, borderWidth: 1, borderColor: T.border, padding: 11 /* 12 less the border */ }}>
          <Field
            value={text}
            onValueChange={setText}
            placeholder={t('Sua resposta')}
            textStyle={body(16)}
            minLines={3}
            maxLines={10}
            capitalization="sentences"
            autoFocus
            style={{ alignSelf: 'stretch' }}
          />
        </View>
        <BigButton title={t('Responder')} enabled={open && !busy && text.trim().length > 0} busy={busy} onClick={send} />
        <SoftButton title={t('Dispensar')} enabled={open && !busy} onClick={dismissQuestion} />
        {problem != null ? <Text style={[body(13), { color: T.danger }]}>{problem}</Text> : null}
        {open && c != null && store.conversation(c) != null ? (
          <Pressable
            onPress={() => { onDismiss(); openConversation(c); }}
            accessibilityRole="button"
            style={{ minHeight: 44, flexDirection: 'row', alignItems: 'center', gap: 8, alignSelf: 'flex-start' }}
          >
            <Icon name={Icons.Forum} size={18} color={T.actionText} />
            <Text style={[body(15), { color: T.actionText }]}>{t('Abrir a conversa')}</Text>
          </Pressable>
        ) : null}
      </ScrollView>
    </Sheet>
  );
}
