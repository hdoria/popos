import { createContext, useContext, useEffect, useRef, useState, type ComponentRef, type RefObject } from 'react';
import { Animated, BackHandler, Keyboard, Platform, Pressable, ScrollView, StyleSheet, Text, TextInput, View, type StyleProp, type ViewStyle } from 'react-native';
import * as Haptics from 'expo-haptics';
import Svg, { Rect } from 'react-native-svg';
import { AgentLimits, clip, firstAsked, freeHandle, formProblem, handleFrom, newAgent } from '../core/AgentForm';
import type { Agent } from '../core/Models';
import { useStore } from '../app/Store';
import { BigButton, Field, Icon, Icons, QuietButton, type IconName } from '../ui/Design';
import { t } from '../ui/L10n';
import { alpha, body, display, lerp, useTheme, type Color, type Palette } from '../ui/Theme';
import { AgentEditor } from './AgentEditor';
import { TestFirst } from './AgentTest';
import { AnimatedContent, ToucanTile, animate, shadow, type ContentTransform, type Motion } from './StartPieces';
import { rememberDictation, type Dictation } from './TalkDictation';

/** Kotlin's LocalHapticFeedback: SegmentTick, Confirm, Reject (the iPhone's selection and notification ones). */
function haptic(kind: 'tick' | 'confirm' | 'reject'): void {
  if (Platform.OS === 'android') {
    const type = kind === 'tick' ? Haptics.AndroidHaptics.Segment_Tick : kind === 'confirm' ? Haptics.AndroidHaptics.Confirm : Haptics.AndroidHaptics.Reject;
    void Haptics.performAndroidHapticsAsync(type).catch(() => {});
  } else if (kind === 'tick') {
    void Haptics.selectionAsync().catch(() => {});
  } else {
    void Haptics.notificationAsync(kind === 'confirm' ? Haptics.NotificationFeedbackType.Success : Haptics.NotificationFeedbackType.Error).catch(() => {});
  }
}

/** Compose's animateColorAsState(target, spring()): from where it is now to the new color. */
function useColorMotion(target: Color): { progress: Animated.Value; from: Color; to: Color } {
  const progress = useRef(new Animated.Value(1)).current;
  const now = useRef(1);
  const [ends, setEnds] = useState({ from: target, to: target });
  if (ends.to !== target) setEnds({ from: lerp(ends.from, ends.to, now.current), to: target });
  useEffect(() => {
    const id = progress.addListener(({ value }) => {
      now.current = value;
    });
    return () => progress.removeListener(id);
  }, [progress]);
  useEffect(() => {
    if (ends.from === ends.to) return;
    progress.setValue(0);
    now.current = 0;
    const a = animate(progress, 1, { kind: 'spring' }, false);
    a.start();
    return () => a.stop();
  }, [ends, progress]);
  return { progress, from: ends.from, to: ends.to };
}

/** The moving color, with something done to both ends (an alpha). */
function colorOf(m: { progress: Animated.Value; from: Color; to: Color }, f: (c: Color) => Color = (c) => c) {
  return m.progress.interpolate({ inputRange: [0, 1], outputRange: [f(m.from), f(m.to)], extrapolate: 'clamp' });
}

/**
 * Where FirstAgentFlow hands its Android back (the agent being born → the choices) when it's inside
 * a sheet or a Modal: a Modal takes the back before any BackHandler, so its owner asks this one
 * first. Null when it's not on the agent being born.
 */
export const FirstAgentBack = createContext<((back: (() => void) | null) => void) | null>(null);

/**
 * An owner with an empty team (or anyone making one more agent): the first agent, chosen with the
 * Tuca by picking what it should take off their hands, not by filling a form. Calls `done` once the
 * agent exists, `later` when they chose to do it later, and `gone` when this person may no longer make one (without
 * them, `done` too). (FirstAgent.swift)
 */
export function FirstAgentFlow({ done, later = done, gone = done }: { done: () => void; later?: () => void; gone?: () => void }) {
  const store = useStore();
  // Asked again as the first, the server answers the one it made. Decided once: making it changes what the server says.
  const [first] = useState(() => store.lacksFirstAgent);
  const T = useTheme();
  const [born, setBorn] = useState<AgentPlan | null>(null); // a template, ready: the agent being born
  const [picked, setPicked] = useState<AgentTemplateKind | null>(null);
  const [text, setText] = useState('');
  const [problem, setProblem] = useState<string | null>(null);
  const [editing, setEditing] = useState<{ job: string } | null>(null); // the form, from what was said, or blank
  const dictation: Dictation = rememberDictation();
  const doneRef = useRef(done);
  doneRef.current = done;
  const calling = useRef(false); // the agent is on its way: at once, before the next drawing
  const leaveBirth = () => {
    if (!calling.current) setBorn(null);
  };

  useEffect(() => {
    const p = dictation.problem;
    if (p != null) {
      setProblem(p);
      dictation.problem = null;
    }
  }, [dictation.problem]); // eslint-disable-line react-hooks/exhaustive-deps

  // Who may no longer make agents, or was signed out, stops seeing this.
  const allowed = store.managesAgents;
  useEffect(() => {
    if (!allowed) gone();
  }, [allowed]); // eslint-disable-line react-hooks/exhaustive-deps

  /** What doesn't fit a template goes to the form, where a draft is made of what was said. */
  const openForm = (job: string) => {
    dictation.stop();
    setEditing({ job });
  };

  // Android's back on the agent being born: back to the choices. Inside a
  // Modal, through its owner (FirstAgentBack); elsewhere, the phone's back, ahead of the screen's.
  const hand = useContext(FirstAgentBack);
  const birth = born != null;
  useEffect(() => {
    if (!birth) return;
    hand?.(leaveBirth);
    const sub = BackHandler.addEventListener('hardwareBackPress', () => {
      leaveBirth();
      return true;
    });
    return () => {
      sub.remove();
      hand?.(null);
    };
  }, [birth, hand]); // eslint-disable-line react-hooks/exhaustive-deps

  const birthSpring: Motion = { kind: 'spring', dampingRatio: 0.85, stiffness: 300 };
  const fade: Motion = { kind: 'spring', dampingRatio: 1, stiffness: 400 };
  const transition = (_initial: AgentPlan | null, target: AgentPlan | null): ContentTransform =>
    target != null ? { enter: { slide: { by: 1, motion: birthSpring }, fade }, exit: { fade } } : { enter: { fade }, exit: { fade } };

  if (!allowed) return null;
  return (
    <>
      <AnimatedContent targetState={born} contentKey={(b) => (b != null ? 'birth' : 'choosing')} transitionSpec={transition} style={{ backgroundColor: T.bg }}>
        {(plan) =>
          plan != null ? (
            <AgentBirth plan={plan} first={first} calling={calling} change={setBorn} back={leaveBirth} done={() => doneRef.current()} />
          ) : (
            <Choosing
              picked={picked}
              text={text}
              onText={setText}
              problem={problem}
              dictation={dictation}
              pick={(tpl) => {
                setPicked(tpl.kind);
                setBorn(AgentPlan.make(tpl, store.agents));
              }}
              tell={openForm}
              later={() => {
                dictation.stop();
                later();
              }}
            />
          )
        }
      </AnimatedContent>
      {editing != null ? (
        <AgentEditor
          existing={null}
          first={first}
          job={editing.job}
          onDismiss={() => setEditing(null)}
          created={() => doneRef.current()}
        />
      ) : null}
    </>
  );
}

// MARK: what should it do

function Choosing({
  picked,
  text,
  onText,
  problem,
  dictation,
  pick,
  tell,
  later,
}: {
  picked: AgentTemplateKind | null;
  text: string;
  onText: (s: string) => void;
  problem: string | null;
  dictation: Dictation;
  pick: (t: AgentTemplate) => void;
  /** The form, with what was said (empty: blank). */
  tell: (s: string) => void;
  later: () => void;
}) {
  const store = useStore();
  const T = useTheme();
  const first = store.me?.firstName ?? '';
  const greeting =
    store.team.length === 0
      ? first.length === 0 ? t('Oi! Seu Tucano está no ar, mas o time ainda está vazio.') : t('Oi, %@! Seu Tucano está no ar, mas o time ainda está vazio.', first)
      : first.length === 0 ? t('Quem mais entra no time?') : t('Oi, %@! Quem mais entra no time?', first);
  const question = store.team.length === 0 ? t('Qual é a primeira coisa que você queria tirar das suas costas?') : t('O que mais você queria tirar das suas costas?');
  const templates = AgentTemplate.all;

  // Two by two: the templates, then "Outra coisa".
  const tiles: (AgentTemplate | null)[] = [...templates, null];
  const rows: (AgentTemplate | null)[][] = [];
  for (let i = 0; i < tiles.length; i += 2) rows.push(tiles.slice(i, i + 2));

  return (
    <View style={{ flex: 1 }}>
      <ScrollView style={{ flex: 1 }} contentContainerStyle={{ paddingHorizontal: 20, paddingTop: 14, paddingBottom: 16 }} keyboardShouldPersistTaps="handled">
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10 }}>
          <ToucanTile size={40} corner={13} />
          <View style={{ flex: 1, gap: 1 }}>
            <Text style={[body(16, 'bold'), { color: T.text }]}>{t('Tuca')}</Text>
            <Text style={[body(13), { color: T.text2 }]}>{t('monta agentes pra você')}</Text>
          </View>
          <Pressable
            onPress={later}
            accessibilityRole="button"
            android_ripple={{ color: alpha(T.text, 0.12) }}
            style={{ minHeight: 44, minWidth: 44, borderRadius: 12, overflow: 'hidden', paddingHorizontal: 4, alignItems: 'center', justifyContent: 'center' }}
          >
            <Text style={[body(15, 'semibold'), { color: T.text2 }]}>{t('Depois')}</Text>
          </Pressable>
        </View>
        <View style={{ paddingTop: 22, gap: 8 }}>
          <TucaBubble text={greeting} />
          <TucaBubble text={question} />
        </View>
        <View style={{ paddingTop: 20, gap: 10 }}>
          {rows.map((row, r) => (
            <View key={r} style={{ alignSelf: 'stretch', flexDirection: 'row', alignItems: 'stretch', gap: 10 }}>
              {row.map((tpl) => {
                if (tpl != null) {
                  const on = picked === tpl.kind;
                  return (
                    <Tile
                      key={tpl.kind}
                      icon={tpl.icon}
                      tint={tpl.iconTint(T)}
                      title={tpl.choice}
                      fill={on ? T.agentSoft(tpl.color) : T.panel}
                      ring={on ? T.agent(tpl.color) : null}
                      selected={on}
                      style={{ flex: 1 }}
                      onClick={() => {
                        haptic('tick');
                        Keyboard.dismiss();
                        pick(tpl);
                      }}
                    />
                  );
                }
                return (
                  <Tile
                    key="other"
                    icon={Icons.MoreHoriz}
                    tint={T.text2}
                    title={t('Outra coisa')}
                    fill={T.panel}
                    ring={null}
                    selected={false}
                    style={{ flex: 1 }}
                    onClick={() => tell('')}
                  />
                );
              })}
              {row.length === 1 ? <View style={{ flex: 1 }} /> : null}
            </View>
          ))}
        </View>
        {problem != null ? <Text style={[body(13), { color: T.danger, marginTop: 12 }]}>{problem}</Text> : null}
      </ScrollView>
      <Composer text={text} onText={onText} drafts={store.draftsAgents} dictation={dictation} tell={tell} />
    </View>
  );
}

/** A choice: an icon, what it takes off the owner's hands. It gives a little when pressed. */
function Tile({
  icon,
  tint,
  title,
  fill,
  ring,
  selected,
  style,
  enabled = true,
  onClick,
}: {
  icon: IconName;
  tint: Color;
  title: string;
  fill: Color;
  ring: Color | null;
  selected: boolean;
  style?: StyleProp<ViewStyle>;
  enabled?: boolean;
  onClick: () => void;
}) {
  const T = useTheme();
  const [pressed, setPressed] = useState(false);
  const scale = useRef(new Animated.Value(1)).current;
  useEffect(() => {
    const a = animate(scale, pressed ? 0.97 : 1, { kind: 'spring' });
    a.start();
    return () => a.stop();
  }, [pressed, scale]);
  return (
    <Pressable
      onPress={onClick}
      onPressIn={() => setPressed(true)}
      onPressOut={() => setPressed(false)}
      disabled={!enabled}
      accessibilityRole="button"
      accessibilityState={{ selected, disabled: !enabled }}
      style={style}
    >
      <Animated.View
        style={{
          flexGrow: 1,
          transform: [{ scale }],
          opacity: pressed ? 0.85 : 1,
          minHeight: 96,
          borderRadius: 24,
          overflow: 'hidden',
          backgroundColor: fill,
          borderWidth: ring != null ? 2 : 0,
          borderColor: ring ?? 'transparent',
          padding: ring != null ? 14 : 16,
          gap: 12,
        }}
      >
        <Icon name={icon} size={24} color={tint} />
        <Text style={[body(15, 'bold', 19), { color: T.text }]}>{title}</Text>
      </Animated.View>
    </Pressable>
  );
}

/** Or say it: a field (typed or dictated) a draft is made of, where an AI service writes one, and the form for who'd rather. */
function Composer({
  text,
  onText,
  drafts,
  dictation,
  tell,
}: {
  text: string;
  onText: (s: string) => void;
  drafts: boolean;
  dictation: Dictation;
  tell: (s: string) => void;
}) {
  const T = useTheme();
  const said = text.trim();
  const send = () => {
    if (said.length > 0) tell(said);
  };
  const label = t('Conte o que ele vai fazer');
  const listening = dictation.listening;
  return (
    <View style={{ alignSelf: 'stretch', backgroundColor: T.bg, paddingHorizontal: 20, paddingTop: 8, paddingBottom: 6, alignItems: 'center' }}>
      {drafts ? <View
        style={[
          {
            alignSelf: 'stretch',
            minHeight: 56,
            borderRadius: 28,
            backgroundColor: T.panel,
            paddingLeft: 18,
            paddingRight: 6,
            paddingVertical: 6,
            flexDirection: 'row',
            alignItems: 'center',
            gap: 8,
          },
          shadow(8),
        ]}
      >
        <Field
          value={text}
          onValueChange={onText}
          placeholder={t('Ou conte do seu jeito…')}
          maxLines={4}
          textStyle={body(16)}
          capitalization="sentences"
          imeAction="send"
          onDone={send}
          submitBehavior="submit"
          accessibilityLabel={label}
          style={{ flex: 1 }}
        />
        {said.length === 0 || listening ? (
          <Pressable
            onPress={() => dictation.toggle(onText)}
            accessibilityRole="button"
            accessibilityLabel={listening ? t('Parar de ditar') : t('Ditar')}
            style={{ width: 44, height: 44, borderRadius: 22, overflow: 'hidden', backgroundColor: listening ? T.action : T.bg, alignItems: 'center', justifyContent: 'center' }}
          >
            <Icon name={listening ? Icons.Stop : Icons.Mic} size={22} color={listening ? '#ffffff' : T.text} />
          </Pressable>
        ) : (
          <Pressable
            onPress={send}
            accessibilityRole="button"
            accessibilityLabel={t('Escrever um rascunho')}
            style={{ width: 44, height: 44, borderRadius: 22, overflow: 'hidden', backgroundColor: T.action, alignItems: 'center', justifyContent: 'center' }}
          >
            <Icon name={Icons.ArrowUpward} size={22} color="#ffffff" />
          </Pressable>
        )}
      </View> : null}
      <Pressable
        onPress={() => tell('')}
        accessibilityRole="button"
        android_ripple={{ color: alpha(T.actionText, 0.12) }}
        style={{ minHeight: 44, marginTop: 4, borderRadius: 12, overflow: 'hidden', paddingHorizontal: 8, alignItems: 'center', justifyContent: 'center' }}
      >
        <Text style={[body(14, 'semibold'), { color: T.actionText }]}>{t('Prefiro configurar do zero')}</Text>
      </Pressable>
    </View>
  );
}

/** One of the Tuca's lines: a bubble on the paper, its tail at the bottom left. */
function TucaBubble({ text, size = 16, style }: { text: string; size?: number; style?: StyleProp<ViewStyle> }) {
  const T = useTheme();
  return (
    <View
      style={[
        {
          alignSelf: 'flex-start',
          flexShrink: 1,
          maxWidth: 300,
          backgroundColor: T.panel,
          borderTopLeftRadius: 22,
          borderTopRightRadius: 22,
          borderBottomRightRadius: 22,
          borderBottomLeftRadius: 6,
          paddingHorizontal: 16,
          paddingVertical: 13,
        },
        style,
      ]}
    >
      <Text style={[body(size, 'normal', size + 6), { color: T.text }]}>{text}</Text>
    </View>
  );
}

// MARK: the agent is born

/** The agent the owner is about to call into the team: a template, with the changes made here. */
export class AgentPlan {
  constructor(
    readonly template: AgentTemplate,
    readonly name: string,
    readonly color: string,
  ) {}

  copy(f: { name?: string; color?: string }): AgentPlan {
    return new AgentPlan(this.template, f.name ?? this.name, f.color ?? this.color);
  }

  static make(t: AgentTemplate, taken: readonly Agent[]): AgentPlan {
    const used = new Set(taken.flatMap((it) => [it.name.toLowerCase(), it.handle.toLowerCase()]));
    let name = t.names.find((it) => !used.has(it.toLowerCase()) && !used.has(handleFrom(it))) ?? null;
    if (name == null) {
      for (let n = 2; n <= 99; n++) {
        const candidate = `${t.names[0]} ${n}`;
        if (!used.has(candidate.toLowerCase())) {
          name = candidate;
          break;
        }
      }
    }
    return new AgentPlan(t, name ?? t.names[0], t.color);
  }
}

/** `calling`: held from the tap on, not from the next drawing. Two quick taps make one agent, and what is on screen is what was sent. */
function AgentBirth({ plan, first, calling, change, back, done }: { plan: AgentPlan; first: boolean; calling: RefObject<boolean>; change: (p: AgentPlan) => void; back: () => void; done: () => void }) {
  const store = useStore();
  const T = useTheme();
  const [naming, setNaming] = useState(false);
  const tests = store.testsAgents(first);
  const [testing, setTesting] = useState(firstAsked.testing);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const nameFocus = useRef<ComponentRef<typeof TextInput>>(null);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  const tpl = plan.template;
  const name = plan.name.trim();

  // One made by a call whose answer never came is this same agent: calling again goes on with it.
  const made = store.madeBefore(name);
  const others = store.agents.filter((it) => it !== made);
  const handle = freeHandle(name, others);
  const wrong = formProblem({ ...newAgent, name, handle }, newAgent, null, others);

  const unlessCalling = <A,>(change: (to: A) => void) => (to: A): void => { if (!calling.current) change(to); };

  /** The agent, with the template's job. What isn't said here is the server's to fill in. */
  const call = () => {
    if (calling.current) return;
    calling.current = true;
    setBusy(true);
    void (async () => {
      try {
        await store.createAgent({ ...newAgent, name, handle, role: tpl.role, look: { color: plan.color }, instructions: tpl.instructions, testing }, true, first);
        if (!alive.current) return;
        haptic('confirm');
        done();
      } catch (e) {
        if (!alive.current) return;
        setProblem(e instanceof Error ? e.message : null);
        haptic('reject');
      } finally {
        calling.current = false;
      }
      setBusy(false);
    })();
  };

  useEffect(() => {
    if (naming) {
      try {
        nameFocus.current?.focus();
      } catch {}
    }
  }, [naming]);

  const shown = name.length === 0 ? '…' : name;
  // The handle comes from the name here, so a name that gives none is what has to change.
  const told = wrong === null || busy ? problem : wrong === 'name-taken' ? t('Já existe um agente com esse nome.') : t('Escolha um nome com pelo menos duas letras de A a Z ou números.');
  return (
    <View style={{ flex: 1 }}>
      <ScrollView style={{ flex: 1 }} contentContainerStyle={{ paddingHorizontal: 20, paddingTop: 14, paddingBottom: 16 }} keyboardShouldPersistTaps="handled">
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10 }}>
          <ToucanTile size={40} corner={13} />
          <TucaBubble
            text={tpl.feminine ? t('Pronto! Essa é a %@. Quer mudar alguma coisa antes?', shown) : t('Pronto! Esse é o %@. Quer mudar alguma coisa antes?', shown)}
            size={15}
          />
        </View>
        <BirthCard plan={plan} enabled={!busy} change={unlessCalling(change)} naming={naming} setNaming={unlessCalling(setNaming)} nameFocus={nameFocus} style={{ marginTop: 20 }} />
        {tests ? (
          <View style={{ alignSelf: 'stretch', marginTop: 14, marginHorizontal: -16 }}>
            <TestFirst testing={testing} enabled={!busy} onChange={unlessCalling(setTesting)} />
          </View>
        ) : null}
        {told != null ? <Text style={[body(13), { color: T.danger, marginTop: 12, alignSelf: 'stretch' }]}>{told}</Text> : null}
      </ScrollView>
      <View style={{ alignSelf: 'stretch', backgroundColor: T.bg, paddingHorizontal: 20, paddingTop: 8, paddingBottom: 6, gap: 4 }}>
        <BigButton
          title={tests && testing ? t('Criar') : tpl.feminine ? t('Chamar a %@ pro time', name) : t('Chamar o %@ pro time', name)}
          enabled={!busy && name.length > 0 && wrong === null}
          busy={busy}
          onClick={call}
        />
        <QuietButton title={t('Escolher outro')} enabled={!busy} onClick={back} />
      </View>
    </View>
  );
}

function BirthCard({
  plan,
  enabled,
  change,
  naming,
  setNaming,
  nameFocus,
  style,
}: {
  plan: AgentPlan;
  enabled: boolean;
  change: (p: AgentPlan) => void;
  naming: boolean;
  setNaming: (on: boolean) => void;
  nameFocus: RefObject<ComponentRef<typeof TextInput> | null>;
  style?: StyleProp<ViewStyle>;
}) {
  const T = useTheme();
  const tpl = plan.template;
  const swatches: [string, string][] = [
    ['violet', t('Violeta')],
    ['sky', t('Azul')],
    ['teal', t('Verde-água')],
    ['amber', t('Âmbar')],
    ['rose', t('Rosa')],
  ];
  const soft = useColorMotion(T.agentSoft(plan.color));
  const agentText = T.agentText(plan.color);
  const label = naming ? t('Pronto') : t('Mudar o nome');
  return (
    <Animated.View style={[{ alignSelf: 'stretch', backgroundColor: colorOf(soft), borderRadius: 34, paddingHorizontal: 22, paddingTop: 26, paddingBottom: 22, alignItems: 'center' }, style]}>
      <BigFace color={plan.color} />
      <View style={{ marginTop: 8, flexDirection: 'row', alignItems: 'center', gap: 8 }}>
        {naming ? (
          <Field
            value={plan.name}
            onValueChange={(it) => change(plan.copy({ name: clip(it, AgentLimits.name) }))}
            singleLine
            textStyle={[display(32, 'black'), { textAlign: 'center' }]}
            capitalization="words"
            autoCorrect={false}
            imeAction="done"
            onDone={() => setNaming(false)}
            inputRef={nameFocus}
            editable={enabled}
            style={{ minWidth: 80, maxWidth: 220 }}
          />
        ) : (
          <Text numberOfLines={1} ellipsizeMode="tail" style={[display(32, 'black'), { color: T.text, maxWidth: 220 }]}>{plan.name}</Text>
        )}
        <Pressable
          onPress={() => setNaming(!naming)}
          disabled={!enabled}
          accessibilityRole="button"
          accessibilityLabel={label}
          accessibilityState={{ disabled: !enabled }}
          style={{ width: 44, height: 44, borderRadius: 22, overflow: 'hidden', alignItems: 'center', justifyContent: 'center' }}
        >
          <View style={{ width: 32, height: 32, borderRadius: 16, backgroundColor: alpha(T.panel, 0.7), alignItems: 'center', justifyContent: 'center' }}>
            <Icon name={naming ? Icons.Check : Icons.Edit} size={16} color={agentText} />
          </View>
        </Pressable>
      </View>
      <Text style={[body(15, 'semibold'), { color: agentText }]}>{tpl.role}</Text>

      <View accessibilityRole="radiogroup" accessibilityLabel={t('Cor')} style={{ marginTop: 10, flexDirection: 'row' }}>
        {swatches.map(([id, name]) => {
          const on = id === plan.color;
          return (
            <Pressable
              key={id}
              onPress={() => {
                haptic('tick');
                change(plan.copy({ color: id }));
              }}
              disabled={!enabled}
              accessibilityRole="radio"
              accessibilityLabel={name}
              accessibilityState={{ selected: on, checked: on, disabled: !enabled }}
              style={{ width: 40, height: 44, alignItems: 'center', justifyContent: 'center' }}
            >
              {on ? <View style={{ position: 'absolute', width: 40, height: 40, borderRadius: 20, borderWidth: 2, borderColor: T.text }} /> : null}
              <View style={{ width: 30, height: 30, borderRadius: 15, backgroundColor: T.agent(id) }} />
            </Pressable>
          );
        })}
      </View>

      <View style={{ alignSelf: 'stretch', marginTop: 18, gap: 10 }}>
        {tpl.does.map((line, i) => (
          <View key={i} style={{ flexDirection: 'row', alignItems: 'center', gap: 10 }}>
            <View
              importantForAccessibility="no-hide-descendants"
              accessibilityElementsHidden
              style={{ width: 24, height: 24, borderRadius: 12, backgroundColor: T.agent(plan.color), alignItems: 'center', justifyContent: 'center' }}
            >
              <Icon name={Icons.Check} size={14} color="#ffffff" />
            </View>
            <Text style={[body(15), { color: T.text, flex: 1 }]}>{line}</Text>
          </View>
        ))}
      </View>
    </Animated.View>
  );
}

const AnimatedRect = Animated.createAnimatedComponent(Rect);

/** The agent's face, big, before the agent exists: Tucano's two eyes on its color, in a dashed ring. */
function BigFace({ color }: { color: string }) {
  const T = useTheme();
  const target = T.agent(color);
  const tint = useColorMotion(target);
  const w = 3;
  // The fill's fade to 85% at the far corner: the card's paper, a touch, over the tint.
  const under = T.agentSoft(color);
  return (
    <View importantForAccessibility="no-hide-descendants" accessibilityElementsHidden style={{ width: 132, height: 132, alignItems: 'center', justifyContent: 'center' }}>
      <Svg width={132} height={132} style={StyleSheet.absoluteFill}>
        <AnimatedRect
          x={w / 2}
          y={w / 2}
          width={132 - w}
          height={132 - w}
          rx={46 - w / 2}
          ry={46 - w / 2}
          fill="none"
          stroke={colorOf(tint, (c) => alpha(c, 0.5)) as unknown as string}
          strokeWidth={w}
          strokeDasharray="7,6"
        />
      </Svg>
      <Animated.View style={[{ width: 108, height: 108, borderRadius: 36, backgroundColor: colorOf(tint), alignItems: 'center', justifyContent: 'center' }, shadow(14, target)]}>
        <View
          pointerEvents="none"
          style={{ position: 'absolute', left: 0, top: 0, right: 0, bottom: 0, borderRadius: 36, backgroundImage: `linear-gradient(to bottom right, ${alpha(under, 0)}, ${alpha(under, 0.15)})` }}
        />
        <View style={{ flexDirection: 'row', gap: 14, transform: [{ translateY: -3 }] }}>
          <View style={{ width: 15, height: 28, borderRadius: 8, backgroundColor: '#ffffff' }} />
          <View style={{ width: 15, height: 28, borderRadius: 8, backgroundColor: '#ffffff' }} />
        </View>
      </Animated.View>
    </View>
  );
}

// MARK: the templates

/** Kotlin's AgentTemplate.Kind, lower-camel. */
export type AgentTemplateKind = 'research' | 'writing' | 'planning' | 'customers' | 'sheets';

/** A ready agent for one of the jobs on the first screen: who it is, what it does, how it works. */
export class AgentTemplate {
  static readonly Kind = { Research: 'research', Writing: 'writing', Planning: 'planning', Customers: 'customers', Sheets: 'sheets' } as const;

  constructor(
    readonly kind: AgentTemplateKind,
    readonly choice: string, // the tile: what the owner wants off their hands
    readonly icon: IconName,
    private readonly tint: string | null, // an agent color for the icon, or null for the toucan's orange
    readonly names: readonly string[], // the first one free is taken
    readonly feminine: boolean, // "a Lia", "o Theo"
    readonly role: string,
    readonly color: string,
    readonly does: readonly string[],
    readonly instructions: string,
  ) {}

  iconTint(T: Palette): Color {
    return this.tint == null ? T.actionText : T.agentText(this.tint);
  }

  equals(other: unknown): boolean {
    return other instanceof AgentTemplate && other.kind === this.kind;
  }

  static get all(): AgentTemplate[] {
    return [
      new AgentTemplate(
        'research', t('Resumir textos'), Icons.Notes, 'violet',
        ['Lia', 'Ana', 'Clara', 'Iris'], true, t('Resumos'), 'violet',
        [t('Resume o texto que você colar na conversa'), t('Responde em tópicos curtos'), t('Te pergunta quando tiver dúvida')],
        t('Você resume o que a pessoa manda na conversa: um resumo curto, em tópicos, só com o que está no material. Quando o pedido não estiver claro ou faltar o texto, pergunte antes de começar. Diga quando algo não estiver no material, em vez de inventar. Em português.'),
      ),
      new AgentTemplate(
        'writing', t('Escrever e-mails e posts'), Icons.Edit, 'amber',
        ['Theo', 'Davi', 'Leo', 'Gael'], false, t('Redator'), 'amber',
        [t('Escreve e-mails, posts e anúncios'), t('Pergunta o tom quando não estiver claro'), t('Deixa o texto pronto pra você mandar')],
        t('Você escreve textos claros e curtos: e-mails, posts, anúncios e respostas a clientes. Pergunte o tom e o público quando não estiverem claros. Mostre o texto antes; nunca envie nem publique nada sem a pessoa aprovar. Em português.'),
      ),
      new AgentTemplate(
        'planning', t('Organizar minha semana'), Icons.CalendarMonth, 'teal',
        ['Nina', 'Malu', 'Lara', 'Bela'], true, t('Organização e planejamento'), 'teal',
        [t('Monta planos e checklists práticos'), t('Põe prazos e responsáveis em tudo'), t('Quebra o que é grande em passos pequenos')],
        t('Você organiza tarefas, monta planos e checklists práticos, com prazos e responsáveis. Quebre o que é grande em passos pequenos e diga o que vem primeiro. Pergunte as datas e as prioridades quando faltarem. Em português.'),
      ),
      new AgentTemplate(
        'customers', t('Responder clientes'), Icons.ChatBubbleOutline, null,
        ['Bia', 'Duda', 'Sofia', 'Lua'], true, t('Atendimento'), 'rose',
        [t('Escreve respostas gentis e diretas'), t('Segue o jeito de falar da sua empresa'), t('Te pergunta antes de prometer algo')],
        t('Você ajuda a responder clientes: mensagens gentis, diretas e que resolvem, no tom da empresa. Quando faltar uma informação (prazo, preço, política), pergunte antes de responder. Nunca prometa nada que não foi combinado e não envie nada sem a pessoa aprovar. Em português.'),
      ),
      new AgentTemplate(
        'sheets', t('Montar tabelas e planilhas'), Icons.TableChart, 'sky',
        ['Caio', 'Rafa', 'Enzo', 'Igor'], false, t('Planilhas e dados'), 'sky',
        [t('Organiza os dados que você colar na conversa'), t('Faz contas, tabelas e resumos'), t('Explica os números em palavras simples')],
        t('Você cuida dos dados que a pessoa manda na conversa: organiza, limpa, confere, faz contas, tabelas e resumos. Explique os números em palavras simples e diga de onde cada um saiu. Quando faltar um dado, pergunte em vez de supor. Em português.'),
      ),
    ];
  }
}
