import { Fragment, useMemo, useState } from 'react';
import { LayoutAnimation, Pressable, Text, View } from 'react-native';
import { type Ask, type AskRef, Author, type Message, type Run } from '../core/Models';
import { useStore, type Store } from '../app/Store';
import { AgentFace } from '../ui/Components';
import { Flow, Icon, Icons } from '../ui/Design';
import { t } from '../ui/L10n';
import { alpha, body, useTheme, type Color, type Palette } from '../ui/Theme';
import { ApprovalCard } from './Approvals';
import { TalkText } from './TalkText';

// Around a conversation, the marks of work one agent handed another: what a reply asked of whom,
// where a request's answer goes, and the answer that came back, folded. (AskNotes.swift)

/**
 * Under a reply: what it asked of the agents below (each opens its thread), where a request's answer
 * goes and how it stands, and where an answer that came back was worked on.
 */
export function AskNotes({ message, run }: { message: Message; run: Run }) {
  const store = useStore();
  const ref = run.ask;
  return (
    <View style={{ gap: 6 }}>
      {run.asks.map((r) => {
        // The approval its work waits on, decided right here (Tucano 0.2.34 keeps it on the request).
        const id = store.asks.find((x) => x.id === r.id && x.isOpen)?.approval ?? null;
        const approval = id !== null ? store.approvals.find((x) => x.id === id && x.isPending) ?? null : null;
        return (
          <Fragment key={r.id}>
            <AskChip asked askRef={r} />
            {approval !== null ? <ApprovalCard approval={approval} /> : null}
          </Fragment>
        );
      })}
      {ref !== null ? (
        ref.rootId === message.id ? (
          <AskNote message={message} askRef={ref} />
        ) : ref.conversationId !== message.conversationId ? (
          <AskChip asked={false} askRef={ref} />
        ) : null
      ) : null}
    </View>
  );
}

/** What the chip says: whom it was asked of. */
function askWords(asked: boolean, ref: AskRef, store: Store): [string, string] {
  return [asked ? t('Pediu a') : t('Do pedido a'), store.agent(ref.to)?.name ?? t('um agente')];
}

function AskChip({ asked, askRef: ref }: { asked: boolean; askRef: AskRef }) {
  const store = useStore();
  const T = useTheme();
  const place = store.place(ref.conversationId);
  const [label, name] = askWords(asked, ref, store);
  // Under the reply that asked: how it stands now, as on the computer.
  const ask = asked ? store.asks.find((x) => x.id === ref.id) ?? null : null;
  const approvalId = ask?.approval ?? null;
  const waiting = ask !== null && approvalId !== null && ask.isOpen && store.approvals.some((x) => x.id === approvalId && x.isPending && store.canDecide(x));
  const stands = ask !== null ? askState(ask, T, waiting) : null;
  return (
    <Pressable
      onPress={() => store.open(ref)}
      disabled={place === null}
      accessibilityRole="button"
      android_ripple={{ color: alpha(T.text, 0.12) }}
      style={{ alignSelf: 'flex-start', maxWidth: '100%', minHeight: 34, borderRadius: 17, overflow: 'hidden', backgroundColor: T.panel, paddingHorizontal: 12, flexDirection: 'row', alignItems: 'center', gap: 6 }}
    >
      <Icon name={Icons.Group} size={14} color={T.text3} />
      <Text numberOfLines={1} style={[body(12, 'semibold'), { color: T.text2 }]}>{label}</Text>
      <Text numberOfLines={1} ellipsizeMode="tail" style={[body(12, 'bold'), { color: T.text, flexShrink: 1 }]}>{name}</Text>
      {place !== null ? <Text numberOfLines={1} ellipsizeMode="tail" style={[body(12), { color: T.text3, flexShrink: 1 }]}>{place}</Text> : null}
      {stands !== null ? (
        <>
          <View style={{ width: 6, height: 6, borderRadius: 3, backgroundColor: stands[1] }} />
          <Text numberOfLines={1} style={[body(12, 'semibold'), { color: T.text2 }]}>{stands[0]}</Text>
        </>
      ) : null}
      {place !== null ? <Icon name={Icons.AutoMirrored.Rounded.KeyboardArrowRight} size={14} color={T.actionText} /> : null}
    </Pressable>
  );
}

/** The request itself, where it was delivered: how it stands, and where its answer goes. */
function AskNote({ message, askRef: ref }: { message: Message; askRef: AskRef }) {
  const store = useStore();
  const T = useTheme();
  const ask = store.asks.find((x) => x.id === ref.id) ?? null;
  const from = store.agent(Author.agentId(message.author))?.name ?? null;
  const stands = ask !== null ? askState(ask, T) : null;
  return (
    <Flow spacing={6} style={{ paddingLeft: 4 }}>
      <View style={{ height: 22, justifyContent: 'center', alignItems: 'center' }}>
        <Icon name={Icons.Group} size={14} color={T.text3} />
      </View>
      <View style={{ height: 22, justifyContent: 'center', alignItems: 'center' }}>
        <Text style={[body(12, 'bold'), { color: T.text2 }]}>{t('Pedido')}</Text>
      </View>
      {stands !== null ? (
        <View style={{ height: 22, backgroundColor: T.chip, borderRadius: 11, paddingHorizontal: 8, flexDirection: 'row', alignItems: 'center', gap: 5 }}>
          <View style={{ width: 6, height: 6, borderRadius: 3, backgroundColor: stands[1] }} />
          <Text numberOfLines={1} style={[body(12, 'semibold'), { color: T.text2 }]}>{stands[0]}</Text>
        </View>
      ) : null}
      <View style={{ minHeight: 22, justifyContent: 'center', alignItems: 'center' }}>
        <Text style={[body(12), { color: T.text3 }]}>{from !== null ? t('a resposta volta pra %@', from) : t('a resposta volta pra quem pediu')}</Text>
      </View>
    </Flow>
  );
}

/** How a request stands, in a word, and its color. */
function askState(ask: Ask, T: Palette, waiting = false): [string, Color] {
  switch (ask.state) {
    case 'open':
      return ask.asking !== null ? [t('com uma dúvida'), T.warn] : waiting ? [t('esperando sua aprovação'), T.warn] : [t('trabalhando'), T.action];
    case 'done':
      return [t('concluído'), T.good];
    case 'cancelled':
      return [t('cancelado'), T.text3];
    default:
      return [t('não terminou'), T.warn];
  }
}

/** A request written before what counts as finished left the conversation still carries that line: not shown. */
const legacyDone = /\n\n\*\*(Pronto quando|Done when):\*\* [^\n]*/g;

/** A message's words as a conversation shows them: a request's opening message, without the old "Pronto quando" line. */
export function shownText(message: Message, said: string): string {
  return message.run?.ask?.rootId === message.id ? said.replace(legacyDone, '') : said;
}

/**
 * What came back from handed work, where it was asked (an answer, a question): a line, not a voice.
 * Whoever did it speaks in its own channel; here only whoever was asked does.
 */
export function cameBack(message: Message): AskRef | null {
  const ref = message.run?.ask ?? null;
  if (ref === null) return null;
  const by = message.author.kind === 'agent' ? message.author.id : null;
  if (by === null) return null;
  return ref.to === by && ref.conversationId !== message.conversationId ? ref : null;
}

/**
 * The line itself: who answered (or asks), with the whole of it one tap away and a way to its thread.
 * Whoever was asked says what came of it right after.
 *
 * Kotlin's `ReturnedLine(ref, text)`: `ref` is a plain prop here (React 19); `askRef` says the same.
 */
export function ReturnedLine({ ref: given, askRef, text }: { ref?: AskRef; askRef?: AskRef; text: string }) {
  const store = useStore();
  const T = useTheme();
  const [open, setOpen] = useState(false);
  const ref = (askRef ?? given) as AskRef;
  // Without the line that says which request it is about ("Sobre o pedido em #canal:").
  const said = useMemo(() => {
    const i = text.indexOf(':\n\n');
    return i < 0 ? text : text.substring(i + 3);
  }, [text]);
  const agent = store.agent(ref.to);
  const name = agent?.name ?? t('um agente');
  const answer = ref.back === 'result';
  const toggle = () => {
    LayoutAnimation.configureNext(LayoutAnimation.Presets.easeInEaseOut);
    setOpen(!open);
  };
  return (
    <View style={{ alignSelf: 'stretch', paddingHorizontal: 18, paddingVertical: 8, gap: 8 }}>
      <View style={{ flexDirection: 'row', flexWrap: 'wrap', columnGap: 10, rowGap: 6 }}>
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
          <AgentFace agent={agent} size={18} />
          <Text style={[body(13, 'semibold'), { color: T.text2 }]}>{answer ? t('%@ respondeu', name) : t('%@ tem uma pergunta', name)}</Text>
        </View>
        <Pressable onPress={toggle} accessibilityRole="button">
          <Text style={[body(13, 'semibold'), { color: T.actionText }]}>{open ? t('Recolher') : answer ? t('Ver resposta') : t('Ver pergunta')}</Text>
        </Pressable>
        {store.conversation(ref.conversationId) !== null ? (
          <Pressable onPress={() => store.open(ref)} accessibilityRole="button">
            <Text style={[body(13, 'semibold'), { color: T.actionText }]}>{t('Abrir a thread')}</Text>
          </Pressable>
        ) : null}
      </View>
      {open ? (
        <View style={{ alignSelf: 'stretch', backgroundColor: T.panel, borderRadius: 18, paddingHorizontal: 16, paddingVertical: 12 }}>
          <TalkText text={said} size={16} />
        </View>
      ) : null}
    </View>
  );
}
