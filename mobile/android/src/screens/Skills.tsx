import { useEffect, useRef, useState } from 'react';
import { Platform, Pressable, ScrollView, Text, View } from 'react-native';
import { Route, useNav } from '../app/Nav';
import { type Store, useStore } from '../app/Store';
import type { Agent, Skill, SkillVersion } from '../core/Models';
import { SkillForm, skillText } from '../core/Skills';
import { MarkdownView } from '../ui/Components';
import { card, Icon, Icons } from '../ui/Design';
import { Confirm, Screen, Sheet } from '../ui/Scaffolds';
import { body, useTheme } from '../ui/Theme';
import { t } from '../ui/L10n';
import { When } from '../ui/When';
import {
  YouBarIcon,
  YouBarMenu,
  YouDiscardAsk,
  YouDivider,
  YouField,
  YouList,
  YouMenuItem,
  YouRow,
  YouRows,
  YouSection,
  YouSmallButton,
  YouText,
  YouToggle,
  YouUnavailable,
  youWords,
} from './YouForms';

const Mono = Platform.OS === 'ios' ? 'Menlo' : 'monospace';

/** Kotlin's `sortedBy { it.name }`: the strings' natural order. */
const byName = (a: Skill, b: Skill): number => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0);

/** Who follows a skill, by name; one that left the team says so. */
const followers = (store: Store, s: Skill): string =>
  s.agents.map((id) => store.agent(id)).filter((a): a is Agent => a != null).map(agentName).join(', ');
const agentName = (a: Agent): string => (a.archived ? t('%@ · Arquivado', a.name) : a.name);

/** The skills: recipes the team follows. Everyone reads the ones in use; an admin writes them. (SkillScreens.swift) */
export function SkillsScreen() {
  const store = useStore();
  const nav = useNav();
  const T = useTheme();
  const [adding, setAdding] = useState(false);
  const active = store.skills.filter((s) => s.state === 'active').sort(byName);
  const archived = store.isAdmin ? store.skills.filter((s) => s.state === 'archived').sort(byName) : [];

  useEffect(() => void store.readSkills(), [store]);

  const SkillRow = (s: Skill) => (
    <YouRow onClick={() => nav.open(Route.Skill(s.id))}>
      <View style={{ flex: 1, gap: 3 }}>
        <Text style={[body(16, 'semibold'), { fontFamily: Mono, color: T.text }]}>{s.name}</Text>
        <Text numberOfLines={2} style={[body(12), { color: T.text2 }]}>{s.description}</Text>
        <Text style={[body(11), { color: T.text3 }]}>{s.agents.length === 0 ? t('Todo o time') : followers(store, s)}</Text>
      </View>
      <Icon name={Icons.ChevronRight} size={18} color={T.text3} />
    </YouRow>
  );

  return (
    <>
      <Screen
        title={t('Skills')}
        onBack={() => nav.back()}
        actions={store.isAdmin ? <YouBarIcon icon={Icons.Add} label={t('Nova skill')} onClick={() => setAdding(true)} /> : null}
      >
        <YouList refresh={() => store.readSkills()}>
          {active.length > 0 ? (
            <YouSection header={t('Em uso')}>
              <YouRows items={active} row={SkillRow} />
            </YouSection>
          ) : null}
          {active.length === 0 ? (
            <View style={{ paddingTop: 40 }}>
              <YouUnavailable
                title={t('Nenhuma skill')}
                icon={Icons.AutoFixHigh}
                detail={t('Uma skill é uma receita pra um tipo de tarefa ("como rodar os testes"). Os agentes leem quando precisam.')}
              />
            </View>
          ) : null}
          {archived.length > 0 ? (
            <YouSection header={t('Arquivadas')}>
              <YouRows items={archived} row={SkillRow} />
            </YouSection>
          ) : null}
        </YouList>
      </Screen>
      {adding && store.isAdmin ? <SkillEditor existing={null} onDismiss={() => setAdding(false)} /> : null}
    </>
  );
}

/** One skill: when to use it, who uses it, the recipe; its versions. */
export function SkillScreen({ id }: { id: string }) {
  const store = useStore();
  const nav = useNav();
  const T = useTheme();
  // As they were when the person asked: what arrives meanwhile doesn't change what is saved over or deleted.
  const [editing, setEditing] = useState<Skill | null>(null);
  const [removing, setRemoving] = useState<Skill | null>(null);
  const [failed, setFailed] = useState(false);
  const [attempt, retry] = useState(0);
  const [compare, setCompare] = useState<number | null>(null);
  const [versions, setVersions] = useState<SkillVersion[]>([]);
  const [busy, setBusy] = useState(false);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  const admin = store.isAdmin;
  const s = store.skills.find((x) => x.id === id && (admin || x.state === 'active')) ?? null;

  const change = (go: () => Promise<boolean>, done?: () => void): void => {
    if (busy) return;
    setBusy(true);
    store.launch(async () => {
      const went = await go();
      if (!mounted.current) return;
      setBusy(false);
      if (went) done?.();
    });
  };

  const updatedAt = s?.updatedAt;
  const skillId = s?.id;
  useEffect(() => {
    // Its history is the admins'.
    if (skillId == null || !admin) {
      setVersions([]);
      setFailed(false);
      return;
    }
    let alive = true;
    void (async () => {
      let list: SkillVersion[] = [];
      try {
        list = await store.skillVersions(skillId);
        if (alive) setFailed(false);
      } catch {
        if (alive) setFailed(true);
      }
      if (alive) setVersions(list);
    })();
    return () => { alive = false; };
    // Again when the skill changes (LaunchedEffect(s?.updatedAt)).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [updatedAt, attempt, skillId, admin]);

  const items: YouMenuItem[] = [];
  if (s != null && admin && !busy) {
    // Saving brings an archived one back: that is asked for by its own name.
    if (s.state !== 'archived') items.push(new YouMenuItem(t('Editar'), Icons.Edit, false, () => setEditing(s)));
    items.push(new YouMenuItem(s.state === 'archived' ? t('Desarquivar') : t('Arquivar'), Icons.Archive, false, () => {
      change(() => store.archiveSkill(s, s.state !== 'archived'));
    }));
    items.push(new YouMenuItem(t('Apagar'), Icons.Delete, true, () => setRemoving(s)));
  }

  return (
    <>
      <Screen
        title=""
        onBack={() => nav.back()}
        actions={items.length > 0 ? <YouBarMenu icon={Icons.MoreHoriz} label={t('Mais')} items={items} /> : null}
      >
        {s == null ? null : (
          <ScrollView style={{ flex: 1 }} contentContainerStyle={{ padding: 20, gap: 16 }}>
            <View style={{ gap: 6 }}>
              <Text style={[body(22, 'bold'), { fontFamily: Mono, color: T.text }]}>{s.name}</Text>
              <Text style={[body(17), { color: T.text2 }]}>{s.description}</Text>
              <Text style={[body(12), { color: T.text3 }]}>
                {s.agents.length === 0
                  ? t('Todo o time usa')
                  : t('Usam: %@', followers(store, s))}
              </Text>
            </View>
            <View style={[card(T), { alignSelf: 'stretch' }]}>
              <MarkdownView text={s.body} size={15} />
            </View>
            {failed && <Pressable accessibilityRole="button" onPress={()=>retry(n=>n+1)}>
              <Text style={{color:T.actionText}}>{t('Não consegui carregar as versões. Tentar novamente')}</Text>
            </Pressable>}
            {versions.length > 0 ? (
              <View style={[card(T), { alignSelf: 'stretch', gap: 8 }]}>
                <Text style={[body(17, 'semibold'), { color: T.text }]}>{t('Versões')}</Text>
                {versions.map((v) => (
                  <View key={v.id}>
                  <View style={{ alignSelf: 'stretch', flexDirection: 'row', alignItems: 'center', paddingVertical: 4 }}>
                    <View style={{ flex: 1, gap: 2 }}>
                      <Text style={[body(15, 'medium'), { color: T.text }]}>{When.ago(v.at)}</Text>
                      <Text style={[body(12), { color: T.text3 }]}>{store.name(v.by)}</Text>
                    </View>
                    {skillText(v) !== skillText(s) ? (
                      <YouSmallButton
                        title={t('Voltar a esta')}
                        enabled={!busy}
                        onClick={() => change(() => store.restoreSkill(s, v))}
                      />
                    ) : null}
                  </View>
                  {skillText(v) !== skillText(s) && <Pressable accessibilityRole="button" onPress={()=>setCompare(compare === v.id ? null : v.id)}>
                    <Text style={[body(14,'semibold'),{color:T.actionText}]}>{t('Comparar com a atual')}</Text>
                  </Pressable>}
                  {compare === v.id && <View style={{gap:8, marginVertical:10}}>
                    <Text style={[body(14,'bold'),{color:T.text}]}>{t('Versão anterior')}</Text>
                    <Text selectable style={[body(14),{color:T.text2}]}>{skillText(v)}</Text>
                    <Text style={[body(14,'bold'),{color:T.text}]}>{t('Versão atual')}</Text>
                    <Text selectable style={[body(14),{color:T.text2}]}>{skillText(s)}</Text>
                  </View>}
                  </View>
                ))}
              </View>
            ) : null}
          </ScrollView>
        )}
      </Screen>
      {editing != null && admin ? <SkillEditor existing={editing} onDismiss={() => setEditing(null)} /> : null}
      {removing != null && admin ? (
        <Confirm
          title={t('Apagar %@?', removing.name)}
          action={t('Apagar')}
          destructive
          onDismiss={() => setRemoving(null)}
          onConfirm={() => change(() => store.removeSkill(removing), () => nav.back())}
        />
      ) : null}
    </>
  );
}

/** A skill, written: its name, when to use it, the recipe, and who follows it. */
export function SkillEditor({ existing, onDismiss }: { existing: Skill | null; onDismiss: () => void }) {
  const store = useStore();
  const T = useTheme();
  const [form, setForm] = useState(() => SkillForm.of(existing));
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const busyNow = useRef(false); // the same, at once (two taps in one frame)
  const [asking, setAsking] = useState(false);
  const team = form.pickable(store.agents);

  return (
    <>
      <Sheet
        onDismiss={onDismiss}
        title={existing == null ? t('Nova skill') : t('Editar skill')}
        confirm={t('Salvar')}
        confirmEnabled={form.ready}
        busy={busy}
        dismissable={!form.dirty && !busy}
        onCancel={() => { if (!busy) { if (form.dirty) setAsking(true); else onDismiss(); } }}
        onConfirm={() => {
          if (busyNow.current) return;
          busyNow.current = true;
          setBusy(true);
          setError(null);
          store.launch(async () => {
            try {
              await store.saveSkill(form);
              onDismiss();
            } catch (e) {
              setError(youWords(e));
              busyNow.current = false;
            } finally {
              setBusy(false);
            }
          });
        }}
      >
        <ScrollView keyboardShouldPersistTaps="handled" contentContainerStyle={{ paddingBottom: 24 }}>
          <YouSection>
            <YouField placeholder={t('nome-curto')} value={form.name} onChange={(name) => setForm((f) => f.with({ name }))} mono capitalization="none" autocorrect={false} />
            <YouDivider />
            <YouField placeholder={t('Quando usar, numa linha')} value={form.description} onChange={(description) => setForm((f) => f.with({ description }))} singleLine={false} />
          </YouSection>
          <YouSection header={t('A receita (Markdown)')}>
            <YouField placeholder="" value={form.body} onChange={(recipe) => setForm((f) => f.with({ body: recipe }))} singleLine={false} minLines={10} mono size={15} style={{ minHeight: 220 }} />
          </YouSection>
          <YouSection header={t('Quem usa')} footer={form.everyone ? null : t('Pelo menos um agente usa a skill.')}>
            <YouToggle title={t('Todo o time')} checked={form.everyone} enabled={!form.everyone || team.length > 0} onChange={(on: boolean) => setForm((f) => f.forEveryone(on, store.agents))} />
            {form.everyone ? null : team.map((a) => (
              <View key={a.id}>
                <YouDivider />
                <YouToggle
                  title={agentName(a)}
                  checked={form.agents.includes(a.id)}
                  enabled={!form.isLast(a.id, store.agents)}
                  onChange={() => setForm((f) => f.flip(a.id, store.agents))}
                />
              </View>
            ))}
          </YouSection>
          {error != null ? (
            <YouSection>
              <YouText text={error} color={T.danger} />
            </YouSection>
          ) : null}
        </ScrollView>
      </Sheet>
      {asking ? <YouDiscardAsk onDiscard={onDismiss} onDismiss={() => setAsking(false)} /> : null}
    </>
  );
}
