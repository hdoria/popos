import { type ComponentRef, useEffect, useRef, useState } from 'react';
import { ActivityIndicator, Pressable, ScrollView, Text, type TextInput, View, useWindowDimensions } from 'react-native';
import { Image } from 'expo-image';
import { NameTaken, Refusal, useStore } from '../app/Store';
import {
  type AgentFields, AgentLimits, JobDraft, type SentField, agentFields, agreed, askDraft, clip, dropDraft, firstAsked, formProblem, handleFrom, inTest, openForm, overwritten, readsWiki, savesForm, takeDraft, wikiChoices, wikiKnown, withAvatar, withColor, withWiki,
} from '../core/AgentForm';
import { type AiEntry, type AiNote, type AiOptions, choiceKey } from '../core/AiOptions';
import { at, deepEqual, obj, plain, type Agent, type JSON } from '../core/Models';
import aiCatalog from '../generated/ai-catalog.json';
import { avatars } from '../generated/avatar';
import { AvatarArt, LiveAvatar } from '../ui/Avatars';
import { Icon, Icons } from '../ui/Design';
import { t } from '../ui/L10n';
import { Confirm, Notice, Sheet } from '../ui/Scaffolds';
import { Theme, alpha, body, useTheme, type Color } from '../ui/Theme';
import { TestFirst } from './AgentTest';
import { FormButton, FormColumn, FormField, FormPicker, FormSection, FormSheet, FormToggle, rememberHaptics } from './TeamKit';

/** The team's colors, each by its name. */
const COLORS = (): [string, string][] => [
  ['sky', t('Azul')], ['indigo', t('Índigo')], ['violet', t('Violeta')], ['rose', t('Rosa')],
  ['amber', t('Âmbar')], ['green', t('Verde')], ['teal', t('Verde-água')], ['graphite', t('Grafite')],
];

const EFFORTS = (): [string, string][] => [['low', t('Baixo')], ['medium', t('Médio')], ['high', t('Alto')]];
export const effortName = (id: string): string => EFFORTS().find(([x]) => x === id)?.[1] ?? id;

/** What the form calls a field that someone else changed too. */
function fieldName(field: SentField): string {
  switch (field) {
    case 'name': return t('Nome');
    case 'handle': return t('Apelido');
    case 'role': return t('Papel');
    case 'instructions': return t('Instruções');
    case 'look': return t('Aparência');
    case 'effort': return t('Esforço');
    case 'web': return t('Web');
    case 'wiki': return t('Wiki');
    case 'ai': return t('Modelo');
  }
}

/** The drawn characters an agent can take (Open Bot Avatar's starters and gallery, MIT), as the desktop offers them. */
export const Characters = {
  all(): JSON[] {
    return avatars as JSON[];
  },

  id(def: JSON | null | undefined): string | null {
    return plain(at(obj(def), 'id')) ?? null;
  },

  name(def: JSON): string {
    return plain(at(obj(def), 'name')) ?? '';
  },
};

/** What a draft says the job seems to need, by kind. It gives access to nothing. */
function needs(kind: string, what: string): string {
  if (kind === 'wiki') return t('Wiki: %@', what);
  return kind === 'documents' ? t('Documentos: %@', what) : t('Conectores: %@', what);
}

/** Why someone gets no answer from the model chosen, as the page says it. */
function noteText({ kind, name }: AiNote): string {
  switch (kind) {
    case 'gone': return t('O provedor deste agente não está conectado, então ele não responde. Escolha outro modelo ou peça a um administrador para conectar.');
    case 'nobody': return t('%@ não está respondendo a ninguém agora, então este agente não responde. Escolha outro modelo.', name);
    case 'signedOut': return t('%@ precisa que quem conectou a conta entre de novo, então este agente não responde. Você também pode escolher outro modelo.', name);
    case 'onlyYou': return t('%@ responde só a você. As outras pessoas ficam sem resposta deste agente.', name);
    case 'onlyOne': return t('%@ responde só à pessoa que conectou a conta. Todas as outras ficam sem resposta deste agente, inclusive você.', name);
    case 'unset': return t('Nenhum modelo padrão foi definido aqui, então este agente não responde. Escolha um modelo.');
  }
}

function modelLabel(e: AiEntry): string {
  if (e.value === null) return e.name.length === 0 ? t('Padrão') : t('Padrão (%@)', e.name);
  return e.gone ? t('%@ · não conectado', e.name) : `${e.name} · ${e.from}`;
}

/**
 * Making an agent, or changing one: who it is, how it looks, what it runs on, where it talks. Only
 * what the server keeps of an agent, and only what changed is sent. (AgentEditor)
 */
export function AgentEditor({
  existing,
  first = false,
  job: said = '',
  onDismiss,
  created = () => {},
}: {
  existing: Agent | null;
  /** The installation's first agent. */
  first?: boolean;
  /** What the person said the new agent will do: a draft is made of it at once. */
  job?: string;
  onDismiss: () => void;
  /** Made: its id, or null when this person doesn't see it yet. */
  created?: (id: string | null) => void;
}) {
  const store = useStore();
  const T = useTheme();
  const haptics = rememberHaptics();

  const [was] = useState<AgentFields>(() => (existing === null ? firstAsked : agentFields(existing, store.conversations))); // as it opened, to know what changed
  const [form, setForm] = useState(() => openForm(was));
  const { fields: f, draft } = form;
  const drafting = form.asked !== null;
  const [handleTyped, setHandleTyped] = useState(existing !== null);
  const [options, setOptions] = useState<AiOptions | null>(null);
  const [unread, setUnread] = useState(false); // what is connected here couldn't be read
  const [job, setJob] = useState(said);
  const [picking, setPicking] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [archiving, setArchiving] = useState(false);
  const [replacing, setReplacing] = useState<{ fields: SentField[]; theirs: AgentFields } | null>(null); // what someone else changed too, as it is now
  const known = useRef<Partial<AgentFields>[]>([]); // what the person chose to replace, and what this form saved itself, or may have
  const [taken, setTaken] = useState<{ why: string; name: string; handle: string } | null>(null); // the server refused this name or handle
  const nameField = useRef<ComponentRef<typeof TextInput>>(null);
  const alive = useRef(true);
  const sending = useRef(false); // at once, before the next drawing: two quick taps save it once
  /** What the person does in the form. While it is saved nothing moves: what isn't sent would be lost when it closes. */
  const unlessSending = <A extends unknown[]>(change: (...args: A) => void) => (...args: A): void => { if (!sending.current) change(...args); };
  const set = unlessSending((p: Partial<AgentFields>) => setForm((s) => ({ ...s, fields: { ...s.fields, ...p } })));

  const turns = useRef(0);
  const waiting = useRef<number | null>(null); // the draft waited for, at once like `sending`
  const writeDraft = unlessSending(() => {
    if (waiting.current !== null || !JobDraft.takes(job)) return;
    const turn = ++turns.current;
    waiting.current = turn;
    setForm((s) => askDraft(s, turn));
    store.launch(async () => {
      try {
        const d = await store.draftAgent(job, f.ai);
        setForm((s) => takeDraft(s, turn, d));
      } catch (e) {
        setForm((s) => dropDraft(s, turn));
        if (!(e instanceof Refusal)) throw e;
        if (alive.current && waiting.current === turn) setError(e.why);
      } finally {
        if (waiting.current === turn) waiting.current = null;
      }
    });
  });
  /** The server may still be writing it: what it brings changes nothing here. */
  const leaveDraft = () => {
    waiting.current = null;
    setForm((s) => dropDraft(s));
  };

  useEffect(() => {
    alive.current = true;
    if (store.draftsAgents) writeDraft();
    return () => { alive.current = false; };
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  // Who may no longer do this, or was signed out, stops seeing the form.
  const allowed = existing === null ? store.managesAgents : store.offers(existing) === 'edit';
  useEffect(() => {
    if (!allowed) onDismiss();
  }, [allowed]); // eslint-disable-line react-hooks/exhaustive-deps

  // Without them the model stays as it is: the rest of the form doesn't wait.
  useEffect(() => {
    if (!store.serves('aiOptions')) return;
    let latest = true;
    void store.aiOptions().then(
      (o) => { if (latest) { setOptions(o); setUnread(false); } },
      () => { if (latest) setUnread(true); },
    );
    return () => { latest = false; };
  }, [store.aiRevision, store.phase === 'live']); // eslint-disable-line react-hooks/exhaustive-deps

  // Keep the original swatch selectable, even when it overrides the same named preset.
  const custom = was.look.customColor ?? null;
  const colors: [string, string][] = custom !== null ? [[custom, t('Cor própria')], ...COLORS()] : COLORS();
  const color = f.look.customColor ?? f.look.color;
  const tint = color === custom ? color : Theme.hex(color);
  const avatar = f.look.avatar ?? null;

  // One made by a call whose answer never came is this same agent: saving again goes on with it.
  const id = existing?.id ?? store.madeBefore(f.name)?.id ?? null;
  const wrong = formProblem(f, was, id, store.agents);
  // While it is being made, the agent that already arrived isn't another one with this name.
  const whoError =
    busy ? null
    : wrong === null ? (taken !== null && taken.name === f.name && taken.handle === f.handle ? taken.why : null)
    : wrong === 'name-taken' ? t('Já existe um agente com esse nome.')
    : wrong === 'handle-taken' ? t('@%@ já existe.', f.handle)
    : t('Escolha um apelido com 2 a 32 letras minúsculas, números, - ou _.');
  const canSave = savesForm(form, was, id, store.agents);
  const tests = existing === null && store.testsAgents(first);
  const testing = existing === null ? tests && f.testing : inTest(existing);

  const save = () => {
    if (sending.current || waiting.current !== null) return;
    if (existing !== null) {
      const now = store.agent(existing.id) ?? existing;
      const fields = overwritten(was, f, now, ...known.current);
      if (fields.length > 0) {
        setReplacing({ fields, theirs: agentFields(now, []) });
        return;
      }
    }
    sending.current = true;
    setTaken(null);
    setBusy(true);
    store.launch(async () => {
      try {
        let made: string | null = null;
        if (existing === null) made = await store.createAgent(f, handleTyped, first);
        else await store.updateAgent(existing, was, f, () => known.current.push(f));
        // Closed meanwhile: the person stays where they are.
        if (!alive.current) return;
        haptics.success();
        onDismiss();
        if (existing === null) created(made);
      } catch (e) {
        if (!(e instanceof Refusal)) throw e;
        if (e instanceof NameTaken) setTaken({ why: e.why, name: f.name, handle: f.handle });
        else setError(e.why);
      } finally {
        sending.current = false;
        setBusy(false);
      }
    });
  };

  // Brings what is said of the name into view, once its field takes the cursor again.
  useEffect(() => {
    if (taken !== null) nameField.current?.focus();
  }, [taken]);

  const note = options?.note(f.ai) ?? null;
  const entries = options?.entries(aiCatalog, was.ai) ?? [];
  const takes = options?.efforts(aiCatalog, f.ai) ?? [];
  const efforts = EFFORTS().filter(([id]) => takes.includes(id) || id === f.effort);
  const channels = store.serves('setChannelMembers')
    ? store.conversations.filter((c) => store.editsChannel(c)).sort((x, y) => (x.name < y.name ? -1 : x.name > y.name ? 1 : 0))
    : [];
  const wikis = wikiChoices(was);
  const drafts = existing === null && store.draftsAgents;
  // Everything the form has open goes with it.
  if (!allowed) return null;
  const needed = draft?.access.map((a) => needs(a.kind, a.what)) ?? [];

  return (
    <>
      <FormSheet
        onDismiss={onDismiss}
        title={existing === null ? t('Novo agente') : t('Editar %@', existing.name)}
        dirty={!deepEqual(f, was) || job !== said}
        busy={busy}
        confirm={existing === null ? t('Criar') : t('Salvar')}
        confirmEnabled={canSave}
        onConfirm={() => save()}
      >
        <FormColumn>
          {/* How it looks: the character (tap to pick) and its color. */}
          <View style={{ alignSelf: 'stretch', alignItems: 'center', gap: 10 }}>
            <AgentPreview avatar={avatar} tint={tint} enabled={!busy} onClick={unlessSending(() => setPicking(true))} />
            <Text style={[body(12), { color: T.text3 }]}>{t('Toque pra escolher o personagem')}</Text>
            <ScrollView horizontal showsHorizontalScrollIndicator={false} style={{ alignSelf: 'stretch', flexGrow: 0 }} contentContainerStyle={{ paddingHorizontal: 16, gap: 10, flexGrow: 1, justifyContent: 'center' }}>
              {colors.map(([c, name]) => {
                const on = c === color;
                return (
                  <Pressable
                    key={c}
                    onPress={() => { set({ look: withColor(f.look, c) }); haptics.selection(); }}
                    disabled={busy}
                    accessibilityRole="radio"
                    accessibilityState={{ selected: on, checked: on, disabled: busy }}
                    accessibilityLabel={name}
                    style={{ width: 38, height: 38, borderRadius: 19, overflow: 'hidden', alignItems: 'center', justifyContent: 'center', borderWidth: on ? 2.5 : 0, borderColor: T.text }}
                  >
                    <View style={{ width: 30, height: 30, borderRadius: 15, backgroundColor: c === custom ? c : Theme.agent(c) }} />
                  </Pressable>
                );
              })}
            </ScrollView>
          </View>
          <FormSection footer={whoError} footerColor={T.danger}>
            <FormField
              value={f.name}
              inputRef={nameField}
              onValueChange={(v: string) => {
                const name = clip(v, AgentLimits.name);
                set(handleTyped ? { name } : { name, handle: handleFrom(name) });
              }}
              placeholder={t('Nome')}
              style={body(17, 'semibold')}
              capitalization="words"
              enabled={!busy}
            />
            <View style={{ flexDirection: 'row', alignItems: 'center' }}>
              <Text style={[body(16), { color: T.text3 }]}>@</Text>
              <View style={{ flex: 1 }}>
                <FormField
                  value={f.handle}
                  onValueChange={unlessSending((v: string) => { set({ handle: v.toLowerCase() }); setHandleTyped(true); })}
                  placeholder={t('apelido')}
                  capitalization="none"
                  autoCorrect={false}
                  enabled={!busy}
                />
              </View>
            </View>
            <FormField value={f.role} onValueChange={(v: string) => set({ role: clip(v, AgentLimits.role) })} placeholder={t('Papel (ex.: Revisora e QA)')} enabled={!busy} />
          </FormSection>
          {drafts ? (
            <FormSection
              header={t('O que ele vai fazer')}
              footer={
                [
                  ...(draft === null ? [t('Uma IA escreve o papel e as instruções, e você ajusta antes de criar.')] : []),
                  ...(form.kept ? [t('O que você escreveu enquanto isso ficou no lugar do rascunho.')] : []),
                  ...(!drafting && f.role.length + f.instructions.length > 0 ? [t('Um novo rascunho troca o papel e as instruções abaixo.')] : []),
                  ...(needed.length > 0 ? [t('Parece precisar de acesso a:'), ...needed] : []),
                ].join('\n')
              }
            >
              <FormField
                value={job}
                onValueChange={unlessSending((v: string) => setJob(clip(v, AgentLimits.jobMax)))}
                placeholder={t('Ex.: responder dúvidas de clientes sobre prazos e trocas')}
                singleLine={false}
                minLines={3}
                enabled={!drafting && !busy}
              />
              <FormButton
                title={drafting ? t('Escrevendo o rascunho…') : draft === null ? t('Escrever um rascunho') : t('Escrever outro rascunho')}
                icon={Icons.AutoAwesome}
                busy={drafting}
                enabled={JobDraft.takes(job) && !busy}
                onClick={writeDraft}
              />
              {drafting ? <FormButton title={t('Parar de esperar')} onClick={leaveDraft} /> : null}
            </FormSection>
          ) : null}
          <FormSection header={t('Como trabalha')}>
            <FormField
              value={f.instructions}
              onValueChange={(v: string) => set({ instructions: clip(v, AgentLimits.instructions) })}
              placeholder={t('O que ele faz, como, o que evita…')}
              singleLine={false}
              minLines={6}
              enabled={!busy}
            />
          </FormSection>
          {options !== null && options.offers(was.ai) ? (
            <FormSection
              header={t('Modelo')}
              footer={note === null ? null : noteText(note)}
              footerColor={T.warn}
            >
              <FormPicker
                title={t('Modelo')}
                selected={choiceKey(f.ai)}
                options={entries.map((e) => [e.key, modelLabel(e)])}
                onSelect={(key) => { const e = entries.find((x) => x.key === key); if (e) set({ ai: e.value }); }}
                enabled={!busy}
              />
              {takes.length > 1 ? <FormPicker title={t('Esforço')} selected={f.effort} options={efforts} enabled={!busy} onSelect={(effort) => set({ effort })} /> : null}
            </FormSection>
          ) : unread && options === null ? (
            <FormSection header={t('Modelo')}>
              <Text style={[body(15), { color: T.text2, paddingVertical: 12 }]}>{t('Não consegui carregar os modelos. O agente continua com o que tem.')}</Text>
            </FormSection>
          ) : null}
          {store.serves('wiki') || (existing !== null && store.isAdmin) ? (
            <FormSection
              header={t('O que pode usar')}
              footer={store.serves('wiki') && !wikiKnown(f) ? t('O app não conhece a escolha atual deste agente sobre a wiki. Ela fica como está até você mudar aqui.') : null}
            >
              {!store.serves('wiki') ? null : wikis.length > 0 ? (
                <FormPicker
                  title={t('Wiki da equipe')}
                  selected={f.wiki}
                  options={wikis.map((x) => [x, x === 'none' ? t('Não consulta') : x === 'read' ? t('Consulta') : t('Fica como está')])}
                  onSelect={(wiki) => set({ wiki })}
                  enabled={!busy}
                />
              ) : (
                <FormToggle title={t('Permitir que este agente consulte a wiki da equipe pelo serviço de IA')} checked={readsWiki(f)} enabled={!busy} onChange={unlessSending((on: boolean) => setForm((s) => ({ ...s, fields: withWiki(s.fields, on) })))} />
              )}
              {existing !== null && store.isAdmin ? <FormToggle title={t('Abrir páginas da web')} checked={f.web} enabled={!busy} onChange={(web) => set({ web })} /> : null}
            </FormSection>
          ) : null}
          {tests ? <TestFirst testing={f.testing} enabled={!busy} onChange={(on) => set({ testing: on })} /> : null}
          {channels.length > 0 ? (
            <FormSection header={t('Canais')} footer={testing ? t('Este agente está em teste. Ele só entra em canais depois de liberado para a equipe.') : null}>
              {channels.map((c) => (
                <FormToggle
                  key={c.id}
                  title={`# ${c.name}`}
                  checked={!testing && f.channels.has(c.id)}
                  enabled={!testing && !busy}
                  onChange={(on: boolean) => { const channels = new Set(f.channels); if (on) channels.add(c.id); else channels.delete(c.id); set({ channels }); }}
                />
              ))}
            </FormSection>
          ) : null}
          {existing !== null && store.serves('archiveAgent') ? (
            <FormSection footer={t('Sai do time: as respostas em andamento param e as rotinas desligam. Dá pra trazer de volta.')}>
              <FormButton title={t('Arquivar %@', existing.name)} destructive enabled={!busy} onClick={unlessSending(() => setArchiving(true))} />
            </FormSection>
          ) : null}
        </FormColumn>
      </FormSheet>
      {/* Here, not at the bottom of a long form: a save that didn't go through has to be seen. */}
      {error != null ? <Notice title={t('Não deu certo')} message={error} onDismiss={() => setError(null)} /> : null}
      {replacing !== null ? (
        <Confirm
          title={t('Este agente mudou')}
          message={t('Alguém mudou isto enquanto você editava: %@. Salvar troca o da outra pessoa pelo seu.', replacing.fields.map(fieldName).join(', '))}
          action={t('Salvar o meu')}
          destructive
          onDismiss={() => setReplacing(null)}
          onConfirm={() => { known.current.push(agreed(replacing.theirs, replacing.fields)); save(); }}
        />
      ) : null}
      {picking ? <CharacterPicker color={tint} selected={avatar} enabled={!busy} onSelect={(a) => set({ look: withAvatar(f.look, a) })} onDismiss={() => setPicking(false)} /> : null}
      {archiving && existing !== null ? (
        <Confirm
          title={t('Arquivar %@', existing.name)}
          action={t('Arquivar')}
          destructive
          onDismiss={() => setArchiving(false)}
          onConfirm={unlessSending(() => {
            store.launch(async () => {
              try {
                await store.archiveAgent(existing.id, true);
                onDismiss();
              } catch (e) {
                if (!(e instanceof Refusal)) throw e;
                setError(e.why);
              }
            });
          })}
        />
      ) : null}
    </>
  );
}

/** The character as it'll look, alive, on a wash of its color; a brush to pick another. */
function AgentPreview({ avatar, tint, enabled, onClick }: { avatar: JSON | null; tint: Color; enabled: boolean; onClick: () => void }) {
  const T = useTheme();
  const label = t('Toque pra escolher o personagem');
  return (
    <View style={{ width: 130, height: 130 }}>
      <View
        style={{
          position: 'absolute', left: 0, top: 0, right: 0, bottom: 0, borderRadius: 65, overflow: 'hidden', alignItems: 'center', justifyContent: 'center',
          backgroundImage: `linear-gradient(to bottom, ${alpha(tint, 0.35)}, ${alpha(tint, 0.1)})`,
        }}
      >
        {avatar != null ? (
          <LiveAvatar key={(Characters.id(avatar) ?? 'null') + tint} definition={avatar} color={tint} style={{ position: 'absolute', left: 14, top: 14, right: 14, bottom: 14 }} />
        ) : (
          <SimpleFace tint={tint} side={70} corner={21} />
        )}
      </View>
      {/* Over the character: the whole circle picks (the character itself doesn't take the touch). */}
      <Pressable
        onPress={onClick}
        disabled={!enabled}
        accessibilityRole="button"
        accessibilityState={{ disabled: !enabled }}
        accessibilityLabel={label}
        style={{ position: 'absolute', left: 0, top: 0, right: 0, bottom: 0, borderRadius: 65, overflow: 'hidden' }}
      />
      <View pointerEvents="none" style={{ position: 'absolute', right: 0, bottom: 0, width: 34, height: 34, borderRadius: 17, backgroundColor: T.bg, padding: 3 }}>
        <View style={{ flex: 1, borderRadius: 14, backgroundColor: T.accent, alignItems: 'center', justifyContent: 'center' }}>
          <Icon name={Icons.Brush} size={15} color="#ffffff" />
        </View>
      </View>
    </View>
  );
}

/** Tucano's own face: two eyes on its color. */
function SimpleFace({ tint, side, corner }: { tint: Color; side: number; corner: number }) {
  const eyeW = Math.trunc((side * 9) / 70);
  const eyeH = Math.trunc((side * 15) / 70);
  return (
    <View style={{ width: side, height: side, backgroundColor: tint, borderRadius: corner, alignItems: 'center', justifyContent: 'center' }}>
      <View style={{ flexDirection: 'row', gap: Math.trunc((side * 11) / 70), transform: [{ translateY: Math.trunc((-side * 3) / 70) }] }}>
        {[0, 1].map((i) => (
          <View key={i} style={{ width: eyeW, height: eyeH, backgroundColor: '#ffffff', borderRadius: Math.trunc((side * 4) / 70) }} />
        ))}
      </View>
    </View>
  );
}

/** The characters, in the agent's color: tap one to take it. (CharacterPicker) */
export function CharacterPicker({ color, selected, enabled, onSelect, onDismiss }: { color: string; selected: JSON | null; enabled: boolean; onSelect: (def: JSON | null) => void; onDismiss: () => void }) {
  const haptics = rememberHaptics();
  const { width } = useWindowDimensions();
  const [all] = useState(() => Characters.all());
  // GridCells.Adaptive(92): as many columns of at least 92 as fit, sharing the width.
  const inner = width - 32;
  const columns = Math.max(1, Math.floor((inner + 12) / (92 + 12)));
  // Rounded down: cells that fill the row exactly can wrap the last one to the next line on pixel rounding.
  const cell = Math.floor((inner - (columns - 1) * 12) / columns) - 0.5;
  return (
    <Sheet onDismiss={onDismiss} title={t('Personagem')} cancel={null} confirm={t('Pronto')} onConfirm={onDismiss}>
      <ScrollView contentContainerStyle={{ padding: 16, flexDirection: 'row', flexWrap: 'wrap', gap: 12 }}>
        <View style={{ width: cell }}>
          <CharacterTile def={null} color={color} selected={selected} enabled={enabled} onClick={() => { haptics.selection(); onSelect(null); }} />
        </View>
        {all.map((def, i) => (
          <View key={Characters.id(def) ?? String(i)} style={{ width: cell }}>
            <CharacterTile def={def} color={color} selected={selected} enabled={enabled} onClick={() => { haptics.selection(); onSelect(def); }} />
          </View>
        ))}
      </ScrollView>
    </Sheet>
  );
}

/** The still picture of a character, redrawn once it comes in (AvatarArt draws it off screen). */
function useArt(def: JSON | null, color: string): string | null {
  const [, redraw] = useState(0);
  const img = def != null ? AvatarArt.image(def, color) : null;
  useEffect(() => {
    if (def == null || img != null) return;
    const timer = setInterval(() => {
      if (AvatarArt.image(def, color) != null) { clearInterval(timer); redraw((n) => n + 1); }
    }, 200);
    return () => clearInterval(timer);
  }, [def, color, img]);
  return img;
}

function CharacterTile({ def, color, selected, enabled, onClick }: { def: JSON | null; color: string; selected: JSON | null; enabled: boolean; onClick: () => void }) {
  const T = useTheme();
  const on = Characters.id(def) === Characters.id(selected);
  const name = def != null ? Characters.name(def) : t('Rosto simples');
  const img = useArt(def, color);
  return (
    <Pressable
      onPress={onClick}
      disabled={!enabled}
      accessibilityRole="radio"
      accessibilityState={{ selected: on, checked: on, disabled: !enabled }}
      style={{
        alignSelf: 'stretch', borderRadius: 18, overflow: 'hidden', backgroundColor: on ? T.accentSoft : T.panel,
        borderWidth: on ? 2 : 1, borderColor: on ? T.accent : T.border, paddingVertical: 10 - (on ? 2 : 1) /* the border takes room in RN, not in Compose */, alignItems: 'center', gap: 4,
      }}
    >
      <View style={{ width: 64, height: 64, alignItems: 'center', justifyContent: 'center' }}>
        {def == null ? (
          <Icon name={Icons.SentimentSatisfied} size={40} color={T.text3} />
        ) : img != null ? (
          <Image source={{ uri: img }} contentFit="contain" style={{ width: 64, height: 64 }} />
        ) : (
          <ActivityIndicator size={20} color={T.text3} />
        )}
      </View>
      <Text numberOfLines={1} ellipsizeMode="tail" style={[body(11), { color: T.text2 }]}>{name}</Text>
    </Pressable>
  );
}
