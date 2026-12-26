import { useEffect, useMemo, useReducer, useState, type ReactNode } from 'react';
import { Pressable, Text, View } from 'react-native';
import { useStoreRef, type Store } from '../app/Store';
import { Answer, AnswerDraft, type Decision, Decisions } from '../core/Questions';
import { MarkdownView } from '../ui/Components';
import { Field, Icon, Icons, PillButton, type IconName } from '../ui/Design';
import { t } from '../ui/L10n';
import { alpha, body, useTheme, type Color } from '../ui/Theme';

// The decisions an agent asked with ask_user, as a card on Hoje (the page's Decisions.tsx). Whoever
// has them in the inbox goes through them one at a time (the agent's options, then "Outra coisa"),
// checks them and sends them as their message.

// What's ticked or typed but not confirmed, by message and decision, so scrolling away keeps it
// (like the composer's drafts). In memory: closing the app drops them.
const drafts = new Map<string, AnswerDraft>();
const draftKey = (id: string, index: number) => `${id}:${index}`;

const WHITE: Color = '#ffffff';

/**
 * The card's calls, in order: each answer is saved before the next one, and before the decisions
 * are sent (two calls launched apart could reach the server the other way round).
 */
class AskCalls {
  /** The last call, done (whether it worked or not): what the next one waits for (Kotlin's `Job.join`). */
  private last: Promise<void> | null = null;
  sending = false;

  constructor(
    private readonly store: Store,
    private readonly id: string,
    private readonly changed: () => void,
  ) {}

  answer = (index: number, answer: Answer | null): void => {
    const before = this.last;
    const call = (async () => {
      await before;
      await this.store.answerDecision(this.id, index, answer);
    })();
    this.last = call.then(() => {}, () => {});
    this.store.launch(() => call);
  };

  send = (): void => {
    if (this.sending) return;
    this.sending = true;
    this.changed();
    const before = this.last;
    // It failed if the card is still there (the banner says so): it can go again.
    const call = (async () => {
      try {
        await before;
        await this.store.submitDecisions(this.id);
      } finally {
        this.sending = false;
        this.changed();
      }
    })();
    this.last = call.then(() => {}, () => {});
    this.store.launch(() => call);
  };
}

/** The card, answered through the store: each decision's answer is kept on the server, then all go as my message. `takes`: whether a tap now was meant for it. */
export function StoreAskCard({ id, questions, saved, takes }: { id: string; questions: Decision[]; saved: (Answer | null)[] | null; takes: () => boolean }) {
  const store = useStoreRef();
  const [, bump] = useReducer((n: number) => n + 1, 0);
  const calls = useMemo(() => new AskCalls(store, id, bump), [store, id]);
  return (
    <View style={{ alignSelf: 'stretch', gap: 12 }}>
      <Answering key={id} id={id} questions={questions} saved={saved} sending={calls.sending} takes={takes} onAnswer={calls.answer} onSend={calls.send} />
    </View>
  );
}

/** The question: a title, or (only one from before the length limit) the text it is. */
function Title({ q }: { q: Decision }) {
  const T = useTheme();
  if (q.isLong) return <MarkdownView text={q.question} size={15} />;
  return (
    <Text accessibilityRole="header" style={[body(16, 'semibold'), { color: T.text }]}>
      {q.question}
    </Text>
  );
}

const REVIEW = -1;

/** The answers as the server has them, one per decision: a key that changes only with what they say (Compose's structural `==`). */
function savedKey(saved: (Answer | null)[] | null): string {
  return JSON.stringify(saved?.map((a) => (a != null ? a.json : null)) ?? null);
}

function Answering({
  id,
  questions,
  saved,
  sending,
  takes,
  onAnswer,
  onSend,
}: {
  id: string;
  questions: Decision[];
  saved: (Answer | null)[] | null;
  sending: boolean;
  takes: () => boolean;
  onAnswer: (index: number, answer: Answer | null) => void;
  onSend: () => void;
}) {
  const T = useTheme();
  const fromServer = (): (Answer | null)[] => questions.map((_, i) => saved?.[i] ?? null);
  // Answers given here show at once, before the server echoes them back.
  const [answers, setAnswers] = useState<(Answer | null)[]>(fromServer);
  const echoed = savedKey(saved);
  useEffect(() => {
    setAnswers(fromServer());
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [echoed]);
  const allAnswered = (list: (Answer | null)[]) => Decisions.firstUnanswered(questions, list) === -1;
  const [step, setStep] = useState<number>(() => {
    const unfinished = questions.findIndex((_, i) => drafts.has(draftKey(id, i))); // back where I was typing
    const first = Decisions.firstUnanswered(questions, saved);
    return unfinished !== -1 ? unfinished : first !== -1 ? first : questions.length > 1 ? REVIEW : 0;
  });

  function commit(index: number, answer: Answer | null) {
    if (!takes()) return;
    drafts.delete(draftKey(id, index));
    const next = [...answers];
    next[index] = answer;
    setAnswers(next);
    onAnswer(index, answer);
    if (answer == null) return;
    if (questions.length === 1) return onSend();
    const after = questions.findIndex((_, i) => i > index && !Decisions.isAnswered(next[i] ?? null));
    setStep(after !== -1 ? after : allAnswered(next) ? REVIEW : Decisions.firstUnanswered(questions, next));
  }

  // Leaving a decision with the arrows keeps what's on it, as its answer if it is one.
  function settle(): (Answer | null)[] {
    if (step === REVIEW) return answers;
    const key = draftKey(id, step);
    const draft = drafts.get(key);
    if (draft === undefined) return answers;
    drafts.delete(key);
    const answer = Decisions.draftAnswer(questions[step], draft);
    const next = [...answers];
    next[step] = answer;
    setAnswers(next);
    onAnswer(step, answer);
    return next;
  }

  function go(to: number) {
    const settled = settle();
    if (to === REVIEW && !allAnswered(settled)) return;
    setStep(to);
  }

  const position = step === REVIEW ? questions.length : step;
  let nav: ReactNode = null;
  if (questions.length > 1) {
    const canGoNext = step !== REVIEW && (step < questions.length - 1 || allAnswered(answers));
    nav = (
      <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'flex-end' }}>
        <NavButton icon={Icons.AutoMirrored.Rounded.KeyboardArrowLeft} label={t('Anterior')} enabled={position > 0} onClick={() => go(position - 1)} />
        <Text style={[body(12, 'semibold'), { fontVariant: ['tabular-nums'], color: T.text3 }]}>
          {step === REVIEW ? t('Revisão') : t('%lld de %lld', position + 1, questions.length)}
        </Text>
        <NavButton
          icon={Icons.AutoMirrored.Rounded.KeyboardArrowRight}
          label={t('Próxima')}
          enabled={canGoNext}
          onClick={() => go(position + 1 < questions.length ? position + 1 : REVIEW)}
        />
      </View>
    );
  }

  return (
    <>
      {nav}
      {questions.length > 1 ? (
        <View style={{ flexDirection: 'row', gap: 4 }}>
          {questions.map((_, i) => {
            const color = Decisions.isAnswered(answers[i] ?? null) ? T.action : i === step ? alpha(T.actionText, 0.4) : T.track;
            return <View key={i} style={{ flex: 1, height: 4, borderRadius: 2, backgroundColor: color }} />;
          })}
        </View>
      ) : null}
      {step === REVIEW ? (
        <Review questions={questions} answers={answers} sending={sending} onEdit={(i) => setStep(i)} onSend={() => { if (takes()) onSend(); }} />
      ) : (
        <DecisionStep
          key={step}
          draftId={draftKey(id, step)}
          question={questions[step]}
          answer={answers[step] ?? null}
          last={questions.length === 1}
          sending={sending}
          onAnswer={(a) => commit(step, a)}
        />
      )}
    </>
  );
}

function NavButton({ icon, label, enabled, onClick }: { icon: IconName; label: string; enabled: boolean; onClick: () => void }) {
  const T = useTheme();
  return (
    <Pressable
      onPress={onClick}
      disabled={!enabled}
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ disabled: !enabled }}
      android_ripple={{ color: alpha(T.text, 0.12), borderless: true, radius: 18 }}
      style={{ width: 36, height: 36, borderRadius: 18, overflow: 'hidden', alignItems: 'center', justifyContent: 'center' }}
    >
      <Icon name={icon} size={20} color={enabled ? T.text2 : alpha(T.text3, 0.4)} />
    </Pressable>
  );
}

function DecisionStep({
  draftId,
  question,
  answer,
  last,
  sending,
  onAnswer,
}: {
  draftId: string;
  question: Decision;
  answer: Answer | null;
  last: boolean;
  sending: boolean;
  onAnswer: (answer: Answer) => void;
}) {
  const T = useTheme();
  const options = question.options ?? [];
  const [draft, setDraft] = useState<AnswerDraft>(() => drafts.get(draftId) ?? AnswerDraft.of(answer));
  function edit(next: AnswerDraft) {
    drafts.set(draftId, next);
    setDraft(next);
  }
  // "Outra coisa" opens a field in its row; open from the start when it already has an answer.
  const [writing, setWriting] = useState(() => {
    const other = drafts.get(draftId)?.other ?? answer?.other ?? null;
    return other != null && other.length > 0;
  });
  const [focusOther, setFocusOther] = useState(false);
  const multiple = question.isMultiple;
  const typed = Decisions.draftAnswer(question, draft);
  function confirmTyped() {
    if (typed != null) onAnswer(typed);
  }
  const blank = (s: string) => s.trim().length === 0;

  return (
    <View style={{ gap: 10 }}>
      <Title q={question} />
      {question.isText ? (
        <AnswerField value={draft.text} placeholder={t('Sua resposta')} minLines={2} onDone={null} onChange={(v) => edit(draft.copy({ text: v }))} />
      ) : (
        <View style={{ gap: 6 }}>
          {options.map((o, i) => {
            const on = draft.chosen.includes(i) || (!multiple && answer?.chosen?.includes(i) === true && blank(draft.other));
            return (
              <OptionRow
                key={i}
                label={o.label}
                detail={o.description}
                on={on}
                multiple={multiple}
                enabled={!sending}
                onClick={() => {
                  if (!multiple) onAnswer(new Answer({ chosen: [i] }));
                  else edit(draft.copy({ chosen: draft.chosen.includes(i) ? draft.chosen.filter((c) => c !== i) : [...draft.chosen, i] }));
                }}
              />
            );
          })}
          {writing ? (
            <View
              style={{
                alignSelf: 'stretch',
                borderRadius: 16,
                overflow: 'hidden',
                backgroundColor: !blank(draft.other) ? T.accentSoft : T.bg,
                paddingHorizontal: 14,
                paddingVertical: 12,
              }}
            >
              <Field
                value={draft.other}
                onValueChange={(v) => edit(draft.copy({ other: v }))}
                placeholder={t('Escreva sua resposta…')}
                textStyle={body(15)}
                capitalization="sentences"
                imeAction="done"
                onDone={confirmTyped}
                submitBehavior="submit"
                autoFocus={focusOther}
                style={{ alignSelf: 'stretch' }}
              />
            </View>
          ) : (
            <Pressable
              onPress={() => {
                setFocusOther(true);
                setWriting(true);
              }}
              disabled={sending}
              accessibilityRole="button"
              android_ripple={{ color: alpha(T.text, 0.12) }}
              style={{
                alignSelf: 'stretch',
                minHeight: 48,
                borderRadius: 16,
                overflow: 'hidden',
                backgroundColor: T.bg,
                paddingHorizontal: 14,
                paddingVertical: 10,
                flexDirection: 'row',
                alignItems: 'center',
              }}
            >
              <Text style={[body(15, 'semibold'), { color: T.text2, flex: 1 }]}>{t('Outra coisa…')}</Text>
              <Icon name={Icons.Edit} size={16} color={T.text3} />
            </Pressable>
          )}
        </View>
      )}
      <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
        <Text style={[body(12), { color: T.text3, flex: 1 }]}>
          {question.isText ? '' : multiple ? t('Marque quantas quiser') : t('Toque numa opção')}
        </Text>
        <PillButton title={t('Pular')} icon={null} fill={T.chip} text={T.text2} enabled={!sending} onClick={() => onAnswer(new Answer({ skipped: true }))} />
        {!question.isText && !multiple && !writing ? null : (
          <PillButton
            title={last ? t('Enviar') : t('Próxima')}
            icon={last ? Icons.AutoMirrored.Rounded.Send : null}
            fill={T.action}
            text={WHITE}
            style={{ opacity: typed != null && !sending ? 1 : 0.45 }}
            enabled={typed != null && !sending}
            onClick={confirmTyped}
          />
        )}
      </View>
    </View>
  );
}

/** One of the agent's options: a tap picks it (single) or ticks it (multiple). */
function OptionRow({
  label,
  detail,
  on,
  multiple,
  enabled,
  onClick,
}: {
  label: string;
  detail: string | null;
  on: boolean;
  multiple: boolean;
  enabled: boolean;
  onClick: () => void;
}) {
  const T = useTheme();
  const mark = multiple ? 6 : 11;
  return (
    <Pressable
      onPress={onClick}
      disabled={!enabled}
      accessibilityRole={multiple ? 'checkbox' : 'radio'}
      accessibilityState={multiple ? { checked: on, disabled: !enabled } : { selected: on, disabled: !enabled }}
      android_ripple={{ color: alpha(T.text, 0.12) }}
      style={{
        alignSelf: 'stretch',
        minHeight: 48,
        borderRadius: 16,
        overflow: 'hidden',
        backgroundColor: on ? T.accentSoft : T.bg,
        paddingHorizontal: 14,
        paddingVertical: 10,
        flexDirection: 'row',
        alignItems: 'center',
        gap: 10,
      }}
    >
      <View style={{ flex: 1, gap: 2 }}>
        <Text style={[body(15, 'semibold'), { color: on ? T.actionText : T.text }]}>{label}</Text>
        {detail != null ? <Text style={[body(13), { color: T.text2 }]}>{detail}</Text> : null}
      </View>
      <View
        style={[
          { width: 22, height: 22, borderRadius: mark, overflow: 'hidden', alignItems: 'center', justifyContent: 'center' },
          on ? { backgroundColor: T.action } : { borderWidth: 1.5, borderColor: T.track },
        ]}
      >
        {on ? <Icon name={Icons.Check} size={14} color={WHITE} /> : null}
      </View>
    </Pressable>
  );
}

function AnswerField({
  value,
  placeholder,
  minLines,
  onDone,
  onChange,
}: {
  value: string;
  placeholder: string;
  minLines: number;
  onDone: (() => void) | null;
  onChange: (v: string) => void;
}) {
  const T = useTheme();
  return (
    <View style={{ alignSelf: 'stretch', backgroundColor: T.bg, borderRadius: 16, paddingHorizontal: 14, paddingVertical: 12 }}>
      <Field
        value={value}
        onValueChange={onChange}
        placeholder={placeholder}
        textStyle={body(16)}
        minLines={minLines}
        maxLines={8}
        capitalization="sentences"
        imeAction={onDone != null ? 'done' : 'default'}
        onDone={onDone ?? undefined}
        style={{ alignSelf: 'stretch' }}
      />
    </View>
  );
}

/** Every decision answered: what goes, a tap on one to change it, and Send. */
function Review({
  questions,
  answers,
  sending,
  onEdit,
  onSend,
}: {
  questions: Decision[];
  answers: (Answer | null)[];
  sending: boolean;
  onEdit: (index: number) => void;
  onSend: () => void;
}) {
  const T = useTheme();
  return (
    <View style={{ gap: 10 }}>
      <Text accessibilityRole="header" style={[body(16, 'semibold'), { color: T.text }]}>
        {t('Confira antes de enviar')}
      </Text>
      <View style={{ gap: 6 }}>
        {questions.map((q, i) => {
          const a = answers[i] ?? null;
          const skipped = a?.skipped === true;
          return (
            <Pressable
              key={i}
              onPress={() => onEdit(i)}
              disabled={sending}
              accessibilityRole="button"
              accessibilityHint={t('Mudar esta resposta')}
              android_ripple={{ color: alpha(T.text, 0.12) }}
              style={{
                alignSelf: 'stretch',
                borderRadius: 16,
                overflow: 'hidden',
                backgroundColor: T.bg,
                paddingHorizontal: 14,
                paddingVertical: 10,
                flexDirection: 'row',
                alignItems: 'center',
                gap: 10,
              }}
            >
              <View style={{ flex: 1, gap: 2 }}>
                <Text numberOfLines={2} style={[body(13), { color: T.text2 }]}>
                  {q.isLong ? t('Pergunta') : q.question}
                </Text>
                <Text style={[skipped ? [body(15), { fontStyle: 'italic' as const }] : body(15, 'semibold'), { color: skipped ? T.text3 : T.text }]}>
                  {a != null ? Decisions.answerLabel(q, a) : ''}
                </Text>
              </View>
              <Icon name={Icons.Edit} size={16} color={T.text3} />
            </Pressable>
          );
        })}
      </View>
      <View style={{ flexDirection: 'row', alignItems: 'center' }}>
        <Text style={[body(12), { color: T.text3, flex: 1 }]}>{t('Toque numa resposta pra mudar')}</Text>
        <View style={{ width: 8, height: 8 }} />
        <PillButton
          title={t('Enviar')}
          icon={Icons.AutoMirrored.Rounded.Send}
          fill={T.action}
          text={WHITE}
          style={{ opacity: sending ? 0.45 : 1 }}
          enabled={!sending}
          onClick={onSend}
        />
      </View>
    </View>
  );
}
