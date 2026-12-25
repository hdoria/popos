import { useEffect, useRef, useState } from 'react';
import { ActivityIndicator, Pressable, ScrollView, Text, View, useWindowDimensions } from 'react-native';
import { Image } from 'expo-image';
import { Refusal, useStore } from '../app/Store';
import { type AgentFields, AgentLimits, JobDraft, agentFields, handleFrom, handleProblem, newAgent, withAvatar, withColor } from '../core/AgentForm';
import { type AiEntry, type AiOptions, choiceKey } from '../core/AiOptions';
import { at, deepEqual, obj, plain, type Agent, type JSON } from '../core/Models';
import aiCatalog from '../generated/ai-catalog.json';
import { avatars } from '../generated/avatar';
import { AvatarArt, LiveAvatar } from '../ui/Avatars';
import { Icon, Icons } from '../ui/Design';
import { t } from '../ui/L10n';
import { Confirm, Notice, Sheet } from '../ui/Scaffolds';
import { Theme, alpha, body, useTheme, type Color } from '../ui/Theme';
import { FormButton, FormColumn, FormField, FormPicker, FormSection, FormSheet, FormToggle, rememberHaptics } from './TeamKit';

const COLORS = ['sky', 'indigo', 'violet', 'rose', 'amber', 'green', 'teal', 'graphite'];

const EFFORTS = (): [string, string][] => [['low', t('Baixo')], ['medium', t('Médio')], ['high', t('Alto')]];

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
  job: said = '',
  onDismiss,
  created = () => {},
}: {
  existing: Agent | null;
  /** What the person said the new agent will do: a draft is made of it at once. */
  job?: string;
  onDismiss: () => void;
  created?: (id: string) => void;
}) {
  const store = useStore();
  const T = useTheme();
  const haptics = rememberHaptics();

  const [was] = useState<AgentFields>(() => (existing === null ? newAgent : agentFields(existing, store.conversations))); // as it opened, to know what changed
  const [f, setF] = useState(was);
  const set = (p: Partial<AgentFields>) => setF((now) => ({ ...now, ...p }));
  const [handleTyped, setHandleTyped] = useState(existing !== null);
  const [options, setOptions] = useState<AiOptions | null>(null);
  const [job, setJob] = useState(said);
  const [draft, setDraft] = useState<JobDraft | null>(null);
  const [drafting, setDrafting] = useState(false);
  const [picking, setPicking] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [archiving, setArchiving] = useState(false);
  const alive = useRef(true);

  const writeDraft = () => {
    if (drafting || !JobDraft.takes(job)) return;
    setDrafting(true);
    store.launch(async () => {
      try {
        const d = await store.draftAgent(job, f.ai);
        if (!alive.current) return;
        setDraft(d);
        set({ role: d.role, instructions: d.instructions });
      } catch (e) {
        if (!(e instanceof Refusal)) throw e;
        if (alive.current) setError(e.why);
      } finally {
        if (alive.current) setDrafting(false);
      }
    });
  };

  useEffect(() => {
    alive.current = true;
    if (store.serves('aiOptions')) {
      // Without them the model stays as it is: the rest of the form doesn't wait.
      void store.aiOptions().then((o) => { if (alive.current) setOptions(o); }, () => {});
    }
    if (store.draftsAgents) writeDraft();
    return () => { alive.current = false; };
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  // Keep the original swatch selectable, even when it overrides the same named preset.
  const custom = was.look.customColor ?? null;
  const colors = custom !== null ? [custom, ...COLORS] : COLORS;
  const color = f.look.customColor ?? f.look.color;
  const tint = color === custom ? color : Theme.hex(color);
  const avatar = f.look.avatar ?? null;

  const wrong = f.handle.length === 0 ? null : handleProblem(f.handle, existing?.id ?? null, store.agents);
  const handleError = wrong === null ? null : wrong === 'taken' ? t('@%@ já existe.', f.handle) : t('Use 2 a 32 letras minúsculas, números, - ou _.');
  const canSave = f.name.trim().length > 0 && f.handle.length > 0 && wrong === null && !drafting;

  const save = () => {
    setBusy(true);
    store.launch(async () => {
      try {
        let id: string | null = null;
        if (existing === null) id = await store.createAgent(f, handleTyped);
        else await store.updateAgent(existing, was, f);
        haptics.success();
        setBusy(false);
        onDismiss();
        if (id !== null) created(id);
      } catch (e) {
        if (!(e instanceof Refusal)) throw e;
        setBusy(false);
        setError(e.why);
      }
    });
  };

  const entries = options?.entries(aiCatalog, was.ai) ?? [];
  const takes = options?.efforts(aiCatalog, f.ai) ?? [];
  const efforts = EFFORTS().filter(([id]) => takes.includes(id) || id === f.effort);
  const channels = store.serves('setChannelMembers')
    ? store.conversations.filter((c) => store.editsChannel(c)).sort((x, y) => (x.name < y.name ? -1 : x.name > y.name ? 1 : 0))
    : [];
  const drafts = existing === null && store.draftsAgents;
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
        onConfirm={save}
      >
        <FormColumn>
          {/* How it looks: the character (tap to pick) and its color. */}
          <View style={{ alignSelf: 'stretch', alignItems: 'center', gap: 10 }}>
            <AgentPreview avatar={avatar} tint={tint} onClick={() => setPicking(true)} />
            <Text style={[body(12), { color: T.text3 }]}>{t('Toque pra escolher o personagem')}</Text>
            <ScrollView horizontal showsHorizontalScrollIndicator={false} style={{ alignSelf: 'stretch', flexGrow: 0 }} contentContainerStyle={{ paddingHorizontal: 16, gap: 10, flexGrow: 1, justifyContent: 'center' }}>
              {colors.map((c) => {
                const on = c === color;
                return (
                  <Pressable
                    key={c}
                    onPress={() => { set({ look: withColor(f.look, c) }); haptics.selection(); }}
                    accessibilityRole="radio"
                    accessibilityState={{ selected: on, checked: on }}
                    accessibilityLabel={c}
                    style={{ width: 38, height: 38, borderRadius: 19, overflow: 'hidden', alignItems: 'center', justifyContent: 'center', borderWidth: on ? 2.5 : 0, borderColor: T.text }}
                  >
                    <View style={{ width: 30, height: 30, borderRadius: 15, backgroundColor: c === custom ? c : Theme.agent(c) }} />
                  </Pressable>
                );
              })}
            </ScrollView>
          </View>
          <FormSection footer={handleError} footerColor={T.danger}>
            <FormField
              value={f.name}
              onValueChange={(v: string) => {
                const name = v.slice(0, AgentLimits.name);
                set(handleTyped ? { name } : { name, handle: handleFrom(name) });
              }}
              placeholder={t('Nome')}
              style={body(17, 'semibold')}
              capitalization="words"
            />
            <View style={{ flexDirection: 'row', alignItems: 'center' }}>
              <Text style={[body(16), { color: T.text3 }]}>@</Text>
              <View style={{ flex: 1 }}>
                <FormField
                  value={f.handle}
                  onValueChange={(v: string) => { set({ handle: v.toLowerCase() }); setHandleTyped(true); }}
                  placeholder={t('apelido')}
                  capitalization="none"
                  autoCorrect={false}
                />
              </View>
            </View>
            <FormField value={f.role} onValueChange={(v: string) => set({ role: v.slice(0, AgentLimits.role) })} placeholder={t('Papel (ex.: Revisora e QA)')} />
          </FormSection>
          {drafts ? (
            <FormSection
              header={t('O que ele vai fazer')}
              footer={
                draft === null
                  ? t('Uma IA escreve o papel e as instruções, e você ajusta antes de criar.')
                  : [t('Outro rascunho troca o papel e as instruções abaixo.'), ...(needed.length > 0 ? [t('Parece precisar de acesso a:'), ...needed] : [])].join('\n')
              }
            >
              <FormField
                value={job}
                onValueChange={(v: string) => setJob(v.slice(0, AgentLimits.jobMax))}
                placeholder={t('Ex.: responder dúvidas de clientes sobre prazos e trocas')}
                singleLine={false}
                minLines={3}
                enabled={!drafting}
              />
              <FormButton
                title={drafting ? t('Escrevendo o rascunho…') : draft === null ? t('Escrever um rascunho') : t('Escrever outro rascunho')}
                icon={Icons.AutoAwesome}
                busy={drafting}
                enabled={JobDraft.takes(job)}
                onClick={writeDraft}
              />
            </FormSection>
          ) : null}
          <FormSection header={t('Como trabalha')}>
            <FormField
              value={f.instructions}
              onValueChange={(v: string) => set({ instructions: v.slice(0, AgentLimits.instructions) })}
              placeholder={t('O que ele faz, como, o que evita…')}
              singleLine={false}
              minLines={6}
              enabled={!drafting}
            />
          </FormSection>
          {options !== null && options.offers(was.ai) ? (
            <FormSection
              header={t('Modelo')}
              footer={options.answersOne(f.ai) ? t('Essa assinatura responde só à pessoa dona dela. As outras ficam sem resposta deste agente.') : null}
              footerColor={T.warn}
            >
              <FormPicker
                title={t('Modelo')}
                selected={choiceKey(f.ai)}
                options={entries.map((e) => [e.key, modelLabel(e)])}
                onSelect={(key) => { const e = entries.find((x) => x.key === key); if (e) set({ ai: e.value }); }}
              />
              {takes.length > 1 ? <FormPicker title={t('Esforço')} selected={f.effort} options={efforts} onSelect={(effort) => set({ effort })} /> : null}
            </FormSection>
          ) : null}
          {existing !== null && store.isAdmin ? (
            <FormSection header={t('O que pode usar')}>
              <FormToggle title={t('Abrir páginas da web')} checked={f.web} onChange={(web) => set({ web })} />
            </FormSection>
          ) : null}
          {channels.length > 0 ? (
            <FormSection header={t('Canais')}>
              {channels.map((c) => (
                <FormToggle
                  key={c.id}
                  title={`# ${c.name}`}
                  checked={f.channels.has(c.id)}
                  onChange={(on: boolean) => setF((now) => { const n = new Set(now.channels); if (on) n.add(c.id); else n.delete(c.id); return { ...now, channels: n }; })}
                />
              ))}
            </FormSection>
          ) : null}
          {existing !== null && store.serves('archiveAgent') ? (
            <FormSection footer={t('Sai do time: as respostas em andamento param e as rotinas desligam. Dá pra trazer de volta.')}>
              <FormButton title={t('Arquivar %@', existing.name)} destructive onClick={() => setArchiving(true)} />
            </FormSection>
          ) : null}
        </FormColumn>
      </FormSheet>
      {/* Here, not at the bottom of a long form: a save that didn't go through has to be seen. */}
      {error != null ? <Notice title={t('Não deu certo')} message={error} onDismiss={() => setError(null)} /> : null}
      {picking ? <CharacterPicker color={tint} selected={avatar} onSelect={(a) => set({ look: withAvatar(f.look, a) })} onDismiss={() => setPicking(false)} /> : null}
      {archiving && existing !== null ? (
        <Confirm
          title={t('Arquivar %@', existing.name)}
          action={t('Arquivar')}
          destructive
          onDismiss={() => setArchiving(false)}
          onConfirm={() => {
            store.launch(async () => {
              try {
                await store.archiveAgent(existing.id, true);
                onDismiss();
              } catch (e) {
                if (!(e instanceof Refusal)) throw e;
                setError(e.why);
              }
            });
          }}
        />
      ) : null}
    </>
  );
}

/** The character as it'll look, alive, on a wash of its color; a brush to pick another. */
function AgentPreview({ avatar, tint, onClick }: { avatar: JSON | null; tint: Color; onClick: () => void }) {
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
        accessibilityRole="button"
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
export function CharacterPicker({ color, selected, onSelect, onDismiss }: { color: string; selected: JSON | null; onSelect: (def: JSON | null) => void; onDismiss: () => void }) {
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
          <CharacterTile def={null} color={color} selected={selected} onClick={() => { haptics.selection(); onSelect(null); }} />
        </View>
        {all.map((def, i) => (
          <View key={Characters.id(def) ?? String(i)} style={{ width: cell }}>
            <CharacterTile def={def} color={color} selected={selected} onClick={() => { haptics.selection(); onSelect(def); }} />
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

function CharacterTile({ def, color, selected, onClick }: { def: JSON | null; color: string; selected: JSON | null; onClick: () => void }) {
  const T = useTheme();
  const on = Characters.id(def) === Characters.id(selected);
  const name = def != null ? Characters.name(def) : t('Rosto simples');
  const img = useArt(def, color);
  return (
    <Pressable
      onPress={onClick}
      accessibilityRole="radio"
      accessibilityState={{ selected: on, checked: on }}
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
