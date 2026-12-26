import { useEffect, useState } from 'react';
import { Platform, Pressable, ScrollView, Text, View } from 'react-native';
import { Route, useNav } from '../app/Nav';
import { type Store, useStore } from '../app/Store';
import type { Agent, Skill, SkillVersion } from '../core/Models';
import { type SkillNotice, skillText } from '../core/Skills';
import { MarkdownView } from '../ui/Components';
import { card, Icon, Icons } from '../ui/Design';
import { Confirm, Screen, Sheet } from '../ui/Scaffolds';
import { body, useTheme } from '../ui/Theme';
import { L10n, t } from '../ui/L10n';
import { When } from '../ui/When';
import { LoadFailed } from './Invites';
import {
  YouBarIcon,
  YouBarMenu,
  YouDiscardAsk,
  YouDivider,
  YouField,
  YouList,
  YouLoading,
  YouMenuItem,
  YouRow,
  YouRows,
  YouSection,
  YouSmallButton,
  YouSpinner,
  YouText,
  YouToggle,
  YouUnavailable,
  youWords,
} from './YouForms';

const Mono = Platform.OS === 'ios' ? 'Menlo' : 'monospace';

/** Who follows a skill, by name; one that left the team says so. */
const followers = (store: Store, s: Skill): string =>
  s.agents.map((id) => store.agent(id)).filter((a): a is Agent => a != null).map(agentName).join(', ');
const users = (store: Store, s: Skill): string => (s.agents.length === 0 ? t('Todo o time usa') : t('Usam: %@', followers(store, s)));
const agentName = (a: Agent): string => (a.archived ? t('%@ · Arquivado', a.name) : a.name);

/** The skills: recipes the team follows. Everyone reads the ones in use; an admin writes them. (SkillScreens.swift) */
export function SkillsScreen() {
  const store = useStore();
  const nav = useNav();
  const T = useTheme();
  const [adding, setAdding] = useState(false);
  const { active, archived, admin, standing } = store.library;

  useEffect(() => void store.readSkills(), [store]);
  // Whoever stops being an admin leaves the form for good: it doesn't come back with the role.
  useEffect(() => { if (!admin) setAdding(false); }, [admin]);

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
        actions={admin ? <YouBarIcon icon={Icons.Add} label={t('Nova skill')} onClick={() => setAdding(true)} /> : null}
      >
        <YouList refresh={() => store.readSkills()}>
          {standing === 'failed' ? <LoadFailed retry={() => void store.readSkills()} /> : null}
          {standing === 'reading' ? <YouSpinner style={{ alignSelf: 'center', marginTop: 40 }} /> : null}
          {active.length > 0 ? (
            <YouSection header={t('Em uso')}>
              <YouRows items={active} row={SkillRow} />
            </YouSection>
          ) : null}
          {active.length === 0 && standing === 'here' ? (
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
      {adding && admin ? <SkillEditor existing={null} onDismiss={() => setAdding(false)} /> : null}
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
  const library = store.library;
  const { admin } = library;
  const s = library.find(id);

  const change = (go: () => Promise<boolean>, done?: () => void): void => {
    if (busy) return;
    setBusy(true);
    store.launch(async () => {
      const went = await go();
      setBusy(false);
      if (went) done?.();
    });
  };

  useEffect(() => {
    if (admin) return;
    setEditing(null);
    setRemoving(null);
  }, [admin]);

  const updatedAt = s?.updatedAt;
  const skillId = s?.id;
  useEffect(() => {
    if (skillId == null) return;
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
  if (s != null && !busy) {
    for (const action of library.actions(s)) {
      switch (action) {
        case 'edit': items.push(new YouMenuItem(t('Editar'), Icons.Edit, false, () => setEditing(s))); break;
        case 'archive': items.push(new YouMenuItem(t('Arquivar'), Icons.Archive, false, () => change(() => store.archiveSkill(s, true)))); break;
        case 'unarchive': items.push(new YouMenuItem(t('Desarquivar'), Icons.Archive, false, () => change(() => store.archiveSkill(s, false)))); break;
        case 'remove': items.push(new YouMenuItem(t('Apagar'), Icons.Delete, true, () => setRemoving(s))); break;
      }
    }
  }

  return (
    <>
      <Screen
        title=""
        onBack={() => nav.back()}
        actions={items.length > 0 ? <YouBarMenu icon={Icons.MoreHoriz} label={t('Mais')} items={items} /> : null}
      >
        {s == null ? (busy ? null : <NoSkill />) : (
          <ScrollView style={{ flex: 1 }} contentContainerStyle={{ padding: 20, gap: 16 }}>
            <View style={{ gap: 6 }}>
              <Text style={[body(22, 'bold'), { fontFamily: Mono, color: T.text }]}>{s.name}</Text>
              <Text style={[body(17), { color: T.text2 }]}>{s.description}</Text>
              <Text style={[body(12), { color: T.text3 }]}>{users(store, s)}</Text>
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
          onConfirm={() => change(() => store.removeSkill(removing), () => nav.close(Route.Skill(removing.id)))}
        />
      ) : null}
    </>
  );
}

/** Where a skill was: it is gone, or no one knows yet. */
function NoSkill() {
  const store = useStore();
  const { standing } = store.library;
  if (standing === 'reading') return <YouLoading />;
  if (standing === 'failed') return <LoadFailed retry={() => void store.readSkills()} />;
  return (
    <YouUnavailable
      title={t('Esta skill não está mais aqui')}
      icon={Icons.AutoFixHigh}
      detail={t('Ela pode ter sido apagada ou arquivada, ou você não tem mais acesso a ela.')}
    />
  );
}

/** A skill, written: its name, when to use it, the recipe, and who follows it. */
export function SkillEditor({ existing, onDismiss }: { existing: Skill | null; onDismiss: () => void }) {
  const store = useStore();
  const T = useTheme();
  const [, redraw] = useState(0);
  const [desk] = useState(() => store.skillDesk(existing, () => redraw((n) => n + 1)));
  const [asking, setAsking] = useState(false);
  const { form, busy, notice } = desk;
  const team = form.pickable(store.agents);
  const close = (save: Promise<boolean>): void => store.launch(async () => { if (await save) onDismiss(); });
  const count = (n: number): string => n.toLocaleString(L10n.locale);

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
        onConfirm={() => close(desk.save())}
      >
        {/* Above the form and not in it: it is seen from wherever the form was scrolled to. */}
        {notice != null ? <SaveNotice notice={notice} ready={form.ready} saveOver={() => close(desk.saveOver())} /> : null}
        <ScrollView keyboardShouldPersistTaps="handled" contentContainerStyle={{ paddingBottom: 24 }}>
          <YouSection>
            <YouField placeholder={t('nome-curto')} value={form.name} onChange={(name) => desk.edit((f) => f.with({ name }))} mono capitalization="none" autocorrect={false} enabled={!busy} />
            <YouDivider />
            <YouField placeholder={t('Quando usar, numa linha')} value={form.description} onChange={(description) => desk.edit((f) => f.with({ description }))} singleLine={false} enabled={!busy} />
          </YouSection>
          <YouSection header={t('A receita (Markdown)')}>
            <YouField placeholder="" value={form.body} onChange={(recipe) => desk.edit((f) => f.with({ body: recipe }))} singleLine={false} minLines={10} mono size={15} style={{ minHeight: 220 }} enabled={!busy} />
            {form.excess > 0 ? (
              <YouText
                text={t('Receita longa: %@ caracteres, %@ acima do recomendado de %@. Recomendamos encurtar; a receita inteira será mantida.', count(form.body.length), count(form.excess), count(form.body.length - form.excess))}
                color={T.warn}
                size={13}
              />
            ) : null}
          </YouSection>
          <YouSection header={t('Quem usa')} footer={form.everyone ? null : t('Pelo menos um agente usa a skill.')}>
            <YouToggle title={t('Todo o time')} checked={form.everyone} enabled={!busy && (!form.everyone || team.length > 0)} onChange={(on: boolean) => desk.edit((f) => f.forEveryone(on, store.agents))} />
            {form.everyone ? null : team.map((a) => (
              <View key={a.id}>
                <YouDivider />
                <YouToggle
                  title={agentName(a)}
                  checked={form.agents.includes(a.id)}
                  enabled={!busy && !form.isLast(a.id, store.agents)}
                  onChange={() => desk.edit((f) => f.flip(a.id, store.agents))}
                />
              </View>
            ))}
          </YouSection>
        </ScrollView>
      </Sheet>
      {asking ? <YouDiscardAsk onDiscard={onDismiss} onDismiss={() => setAsking(false)} /> : null}
    </>
  );
}

const noticeWords = (n: SkillNotice): string => {
  switch (n.kind) {
    case 'changed':
      return n.now.state === 'archived'
        ? t('Esta skill foi arquivada depois que você abriu o formulário. Nada foi salvo, e o seu texto continua aqui. Salvar por cima também coloca a skill de novo em uso.')
        : t('Esta skill mudou depois que você abriu o formulário. Nada foi salvo, e o seu texto continua aqui. Salvar por cima troca a versão atual pela sua.');
    case 'gone': return t('Esta skill foi apagada depois que você abriu o formulário. Nada foi salvo. Copie o seu texto se quiser guardar.');
    case 'lost': return t('A conexão caiu e a skill não foi salva. Tente de novo.');
    case 'unsure': return t('A conexão caiu, e não consegui conferir se a skill foi salva. Salve de novo: antes de enviar, o app confere o que ficou no servidor.');
    case 'refused': return youWords(n.error);
  }
};

/** Why the form is still open, and the way on when the skill has another version: to see it, or to save over it. */
function SaveNotice({ notice, ready, saveOver }: { notice: SkillNotice; ready: boolean; saveOver: () => void }) {
  const store = useStore();
  const T = useTheme();
  const [seeing, setSeeing] = useState(false);
  const now = notice.kind === 'changed' ? notice.now : null;
  return (
    <View accessibilityRole="alert" style={{ backgroundColor: T.panel, borderBottomWidth: 0.5, borderColor: T.border, paddingBottom: 8 }}>
      <YouText text={noticeWords(notice)} color={T.danger} />
      {now != null ? (
        <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8, paddingHorizontal: 16 }}>
          <YouSmallButton title={t('Ver a versão atual')} onClick={() => setSeeing(true)} />
          <YouSmallButton title={t('Salvar por cima')} enabled={ready} color={T.danger} onClick={saveOver} />
        </View>
      ) : null}
      {seeing && now != null ? (
        <Sheet onDismiss={() => setSeeing(false)} title={t('Versão atual')} cancel={t('Fechar')}>
          <ScrollView contentContainerStyle={{ padding: 20, gap: 12 }}>
            <Text style={[body(12), { color: T.text3 }]}>{users(store, now)}</Text>
            <Text selectable style={[body(15), { color: T.text }]}>{skillText(now)}</Text>
          </ScrollView>
        </Sheet>
      ) : null}
    </View>
  );
}
