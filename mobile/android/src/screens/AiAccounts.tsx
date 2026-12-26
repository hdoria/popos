import { useEffect, useRef, useState } from 'react';
import { ScrollView, Text, View } from 'react-native';
import { Route, useNav } from '../app/Nav';
import { type Store, useStore } from '../app/Store';
import {
  ACCOUNT_NAME,
  type AiHere,
  type Audience,
  type DefaultNote,
  PLAN_PROVIDERS,
  PLANS,
  type PlanProvider,
  type ProviderKey,
  SIGN_IN_CODE,
  type Subscription,
  type SubscriptionStatus,
  audienceOf,
  defaultNote,
  defaultPicks,
  hintOf,
  keyBody,
  keysLeft,
  ofCompany,
  signsInAgain,
  statusOf,
  usageOf,
} from '../core/AiAccounts';
import { type AiCatalog, type AiEntry, choiceKey } from '../core/AiOptions';
import { signInPage } from '../core/Connections';
import { SignInDesk, type SignInFailure } from '../core/SignInDesk';
import aiCatalog from '../generated/ai-catalog.json';
import { Icon, Icons, Pill } from '../ui/Design';
import { L10n, t } from '../ui/L10n';
import { Confirm, Screen, Sheet } from '../ui/Scaffolds';
import { alpha, body, display, useTheme, type Color, type Palette } from '../ui/Theme';
import {
  YouAction,
  YouBarIcon,
  YouDivider,
  YouErrorLine,
  YouField,
  YouList,
  YouLoading,
  YouPicker,
  YouRow,
  YouRows,
  YouSection,
  YouSpinner,
  YouText,
  YouUnavailable,
  youCopy,
  youOpenOutside,
  youWords,
} from './YouForms';

/** A provider's name, as the app's list of models has it. */
const providerName = (id: string): string => new Map(Object.entries(aiCatalog as AiCatalog)).get(id)?.name ?? id;
const moment = (at: number): string => new Date(at).toLocaleString(L10n.locale, { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
const day = (at: number): string => new Date(at).toLocaleDateString(L10n.locale, { day: 'numeric', month: 'short', year: 'numeric' });

const statusWord = (s: SubscriptionStatus): string => {
  switch (s) {
    case 'signingIn': return t('Entrando');
    case 'paused': return t('Parada');
    case 'ready': return t('Pronta');
    case 'limited': return t('No limite');
    case 'signed-out': return t('Precisa entrar de novo');
  }
};
const statusColor = (T: Palette, s: SubscriptionStatus): Color =>
  s === 'ready' ? T.good : s === 'signed-out' ? T.danger : s === 'signingIn' ? T.text3 : T.warn;

const hintWords = (a: Subscription, runs: boolean): string | null => {
  const hint = hintOf(a, runs);
  switch (hint?.kind) {
    case undefined: return null;
    case 'nobody': return t('Não responde a ninguém enquanto o acesso de %@ estiver suspenso.', a.owner);
    case 'signIn': return t('Os agentes desta assinatura respondem quando você entrar nela.');
    case 'onlyOwner': return t('Só %@ pode entrar nela de novo, enquanto administrar a instalação.', a.owner);
    case 'onlyAdmin': return t('Ela precisa de uma nova entrada, que só quem administra a instalação pode fazer. Você pode remover a sua.');
    case 'limited':
      return hint.until === null
        ? t('O plano chegou ao limite. Os agentes dela voltam a responder depois que ele renovar.')
        : t('O plano chegou ao limite. Ele renova em %@.', moment(hint.until));
  }
};
const companyWords = (): string => t('Conta de empresa: as regras do Claude definidas pelo administrador dela podem valer aqui, menos as que rodam comandos, e ele pode ter acesso às conversas.');

const rule = (p: PlanProvider): string => ({
  anthropic: t('Use só a sua própria assinatura. A Anthropic não permite que uma assinatura atenda várias pessoas.'),
  openai: t('Use só a sua própria assinatura. A OpenAI não deixa pôr a sua conta à disposição de outras pessoas.'),
  xai: t('Use só a sua própria assinatura. Os termos da xAI podem não permitir este uso.'),
})[p];
const rules = (p: PlanProvider): string => ({
  anthropic: t('Entre com a sua própria assinatura. As regras da Anthropic não permitem que uma assinatura atenda várias pessoas, e ela pode bloquear a conta sem aviso. Para uma equipe, use uma chave de API. O e-mail da conta chega ao modelo a cada resposta, e quem conversa com o agente pode acabar sabendo qual é. Cada conta responde a uma chamada por vez, e as outras esperam.'),
  openai: t('Entre com a sua própria assinatura. Os termos da OpenAI não deixam pôr a sua conta à disposição de outras pessoas, e ela pode suspender a conta. Para automação, ela recomenda uma chave de API, que é a escolha segura para uma equipe. Cada conta ChatGPT responde a uma chamada por vez, e as outras esperam.'),
  xai: t('Entre com a sua própria assinatura. Leia antes os termos da xAI: eles podem não permitir este uso, nem uma conta respondendo por várias pessoas. Para uma equipe, a escolha segura é uma chave de API.'),
})[p];
const everyoneRule = (p: PlanProvider): string => ({
  anthropic: t('O Claude Code envia o e-mail da sua conta ao modelo em cada resposta, e ele pode aparecer no que o agente escreve. As regras da Anthropic não permitem que uma assinatura atenda várias pessoas.'),
  openai: t('Os termos da OpenAI não deixam pôr a sua conta à disposição de outras pessoas.'),
  xai: t('Os termos da xAI podem não deixar a sua conta responder por outras pessoas. Leia antes.'),
})[p];

const failureWords = (reason: SignInFailure, p: PlanProvider): string => {
  const { program, company } = PLANS[p];
  switch (reason) {
    case 'refused': return t('O código não foi aceito. Comece de novo para receber outro.');
    case 'expired': return t('A entrada terminou antes de ser concluída. Comece de novo.');
    case 'unsure': return t('Não deu para confirmar a entrada, e a conta ficou como estava. Comece de novo.');
    case 'managed': return t('O workspace dessa conta impõe configurações próprias ao programa, e por isso ela não pode ser usada aqui. Entre com uma conta fora desse workspace ou use uma chave de API.');
    case 'missing': return t('O %@ não pôde ser preparado neste servidor. Confira a conexão do servidor e tente de novo. Se continuar, quem cuida do servidor vê na documentação o que ele precisa.', program);
    case 'declined': return t('A %@ não deu um código para entrar. Tente de novo em alguns minutos. Se continuar, o servidor pode não estar alcançando a %@.', company, company);
  }
};

/**
 * The accounts agents answer through: the subscriptions, the providers' keys and the default model, for who
 * runs the installation; for everyone else, the subscriptions they once connected. (AiAccounts.swift)
 */
export function AiAccountsScreen() {
  const store = useStore();
  const nav = useNav();
  const T = useTheme();
  const [adding, setAdding] = useState(false);
  const here = store.ai;
  const runs = store.aiReach === 'installation';
  const adds = runs && here !== null;
  const subscriptions = here !== null && here.accounts.length > 0 ? (
    <YouSection header={runs ? t('Assinaturas') : null} footer={runs ? null : t('Você as conectou quando administrava a instalação. Elas respondem só a você, e só você e os administradores podem removê-las.')}>
      <YouRows
        items={here.accounts}
        keyOf={(a) => a.id}
        row={(a) => (
          <YouRow onClick={() => nav.open(Route.AiAccount(a.id))}>
            <Mark name={PLANS[a.provider].name} />
            <View style={{ flex: 1, gap: 2 }}>
              <Text style={[body(16, 'medium'), { color: T.text }]}>{a.name}</Text>
              <Text style={[body(12), { color: T.text3 }]}>{[a.mine ? t('Sua') : t('Assinatura de %@', a.owner), ...(a.agents > 0 ? [t('Agentes que a escolheram: %lld', a.agents)] : [])].join(' · ')}</Text>
            </View>
            <Pill text={statusWord(statusOf(a))} color={statusColor(T, statusOf(a))} />
            <Icon name={Icons.ChevronRight} size={18} color={T.text3} />
          </YouRow>
        )}
      />
    </YouSection>
  ) : null;

  return (
    <>
      <Screen
        title={runs || store.aiReach === null ? t('Contas de IA') : t('Suas assinaturas')}
        onBack={() => nav.back()}
        actions={adds ? <YouBarIcon icon={Icons.Add} label={t('Adicionar conta')} onClick={() => setAdding(true)} /> : null}
      >
        {store.aiReach === null ? (
          <NotYours />
        ) : here === null ? (
          <Unread store={store} />
        ) : (
          <YouList>
            {store.aiUnread ? (
              <YouSection>
                <YouErrorLine text={t('Não consegui atualizar a lista: ela pode estar velha.')} />
                <YouAction title={t('Tentar de novo')} icon={Icons.Refresh} onClick={() => store.launch(() => store.readAi())} />
              </YouSection>
            ) : null}
            {here.accounts.length === 0 && here.keys.length === 0 && here.leftOut === 0 ? (
              <View style={{ paddingTop: 40 }}>
                <YouUnavailable
                  title={runs ? t('Nenhuma conta de IA está conectada ainda, então os agentes não respondem.') : t('Você não tem assinaturas conectadas aqui.')}
                  icon={Icons.AutoAwesome}
                  detail={runs ? null : t('Só quem administra a instalação conecta uma conta de IA.')}
                  action={adds ? t('Adicionar conta') : null}
                  onAction={() => setAdding(true)}
                />
              </View>
            ) : null}
            {subscriptions}
            {here.leftOut > 0 ? <YouSection><YouText text={t('De fora desta lista, por serem de um tipo que este app não conhece: %lld. Atualize o app.', here.leftOut)} /></YouSection> : null}
            {here.keys.length > 0 ? <Keys store={store} here={here} /> : null}
            {runs && here.choosesDefault ? <DefaultModel store={store} here={here} /> : null}
            {runs ? (
              <YouSection>
                <YouText text={t('Os agentes respondem por uma assinatura (Claude, ChatGPT ou Grok), que conta nos limites do plano, ou por uma chave de API, que o provedor cobra por uso. O que um agente lê para responder vai para o provedor da conta.')} size={13} />
              </YouSection>
            ) : null}
          </YouList>
        )}
      </Screen>
      {adding && adds ? <AddSheet onDismiss={() => setAdding(false)} /> : null}
    </>
  );
}

function NotYours() {
  return (
    <View style={{ paddingTop: 40 }}>
      <YouUnavailable title={t('Só quem administra a instalação cuida das contas de IA.')} icon={Icons.Lock} />
    </View>
  );
}

/** Before the first read ends, or when it failed: nothing says yet what is connected. */
function Unread({ store }: { store: Store }) {
  if (!store.aiUnread) return <YouLoading />;
  return (
    <View style={{ paddingTop: 40 }}>
      <YouUnavailable title={t('Não consegui carregar as contas de IA.')} icon={Icons.LinkOff} action={t('Tentar de novo')} onAction={() => store.launch(() => store.readAi())} />
    </View>
  );
}

function Mark({ name }: { name: string }) {
  const T = useTheme();
  return (
    <View
      accessible={false}
      importantForAccessibility="no-hide-descendants"
      style={{ width: 36, height: 36, borderRadius: 10, backgroundColor: alpha(T.accent, 0.13), alignItems: 'center', justifyContent: 'center' }}
    >
      <Text style={[display(17, 'bold'), { color: T.accent }]}>{name.slice(0, 1)}</Text>
    </View>
  );
}

/** One subscription: how it is, whom it answers, and what its person may do with it. */
export function AiAccountScreen({ id }: { id: string }) {
  const store = useStore();
  const nav = useNav();
  const T = useTheme();
  const [again, setAgain] = useState(false);
  const [removing, setRemoving] = useState(false);
  const [opening, setOpening] = useState(false); // to everyone: asked first
  const runs = store.aiReach === 'installation';
  const a = store.aiReach === null ? null : (store.ai?.find(id) ?? null);
  const busy = store.changingAi(id);
  const hint = a === null ? null : hintWords(a, runs);
  const alone = a === null ? '' : a.mine ? t('Só para mim') : t('Só para %@', a.owner);

  return (
    <>
      <Screen title={a?.name ?? t('Assinatura')} onBack={() => nav.back()}>
        {store.aiReach === null ? (
          <NotYours />
        ) : store.ai === null ? (
          <Unread store={store} />
        ) : a === null ? (
          <View style={{ paddingTop: 40 }}>
            <YouUnavailable title={t('Esta assinatura foi removida.')} icon={Icons.LinkOff} />
          </View>
        ) : (
          <YouList>
            <YouSection footer={ofCompany(a.provider, a.plan) ? companyWords() : null}>
              <YouRow>
                <Mark name={PLANS[a.provider].name} />
                <View style={{ flex: 1, gap: 2 }}>
                  <Text style={[body(16, 'medium'), { color: T.text }]}>{PLANS[a.provider].name}</Text>
                  <Text style={[body(12), { color: T.text3 }]}>{[a.mine ? t('Sua') : t('Assinatura de %@', a.owner), ...(a.plan === null ? [] : [a.plan])].join(' · ')}</Text>
                </View>
                <Pill text={statusWord(statusOf(a))} color={statusColor(T, statusOf(a))} />
              </YouRow>
              {hint !== null ? <YouText text={hint} /> : null}
              {usageOf(a, Date.now()).map((u) => (
                <YouText
                  key={u.window}
                  size={13}
                  text={u.window === 'session' ? t('Janela de 5 horas: %@ usado, renova em %@', `${u.percent}%`, moment(u.resetsAt)) : t('Semana: %@ usado, renova em %@', `${u.percent}%`, moment(u.resetsAt))}
                />
              ))}
              {signsInAgain(a, runs) ? (
                <>
                  <YouDivider />
                  <YouAction title={t('Entrar de novo')} icon={Icons.VpnKey} enabled={!busy} onClick={() => setAgain(true)} />
                </>
              ) : null}
            </YouSection>
            {audienceOf(a, runs) === 'fixed' ? (
              <YouSection>
                <YouRow>
                  <Text style={[body(16), { color: T.text, flex: 1 }]}>{t('Responde')}</Text>
                  <Text style={[body(15), { color: T.text2, flexShrink: 1 }]}>{alone}</Text>
                </YouRow>
              </YouSection>
            ) : audienceOf(a, runs) === 'pick' ? (
              <YouSection>
                <YouPicker
                  title={t('Responde')}
                  options={[['owner', alone], ['everyone', t('Para todos que falam com o agente')]]}
                  selected={a.answers}
                  enabled={!busy}
                  onSelect={(to) => {
                    const audience: Audience = to === 'everyone' ? 'everyone' : 'owner';
                    if (audience === 'everyone') setOpening(true);
                    else store.launch(() => store.setAiAudience(a, audience));
                  }}
                />
              </YouSection>
            ) : null}
            <Rename key={`${a.id} ${a.name}`} store={store} a={a} />
            <YouSection>
              <YouAction title={t('Remover')} color={T.danger} enabled={!busy} onClick={() => setRemoving(true)} />
            </YouSection>
          </YouList>
        )}
      </Screen>
      {again && a !== null && runs && a.mine ? <AddSheet again={a} onDismiss={() => setAgain(false)} /> : null}
      {opening && a !== null ? (
        <Confirm
          title={t('Deixar %@ responder a todos?', a.name)}
          message={t('Todos que falarem com um agente que usa esta conta vão gastar o seu plano. %@ A %@ pode bloquear a sua conta. Para uma equipe, a escolha segura é uma chave de API.', everyoneRule(a.provider), PLANS[a.provider].company)}
          action={t('Responder a todos')}
          onDismiss={() => setOpening(false)}
          onConfirm={() => store.launch(() => store.setAiAudience(a, 'everyone'))}
        />
      ) : null}
      {removing && a !== null ? (
        <Confirm
          title={t('Remover %@?', a.name)}
          message={t('O servidor sai da conta %@ e apaga a pasta dela. Os agentes que a usam param de responder até receberem outro modelo. Nenhum agente muda de conta sozinho.', a.name)}
          action={t('Remover')}
          destructive
          onDismiss={() => setRemoving(false)}
          onConfirm={() =>
            store.launch(async () => {
              if (await store.removeAiAccount(a)) nav.back();
            })
          }
        />
      ) : null}
    </>
  );
}

function Rename({ store, a }: { store: Store; a: Subscription }) {
  const [name, setName] = useState(a.name);
  const next = name.trim();
  return (
    <YouSection header={t('Nome aqui')}>
      <YouField placeholder={a.name} value={name} onChange={(v) => setName(v.slice(0, ACCOUNT_NAME))} autocorrect={false} />
      <YouDivider />
      <YouAction title={t('Mudar nome')} enabled={!store.changingAi(a.id) && next !== '' && next !== a.name} onClick={() => store.launch(() => store.renameAiAccount(a, name))} />
    </YouSection>
  );
}

/** The providers that answer by a key. */
function Keys({ store, here }: { store: Store; here: AiHere }) {
  const T = useTheme();
  const [typing, setTyping] = useState<string | null>(null);
  const [removing, setRemoving] = useState<string | null>(null);
  const detail = (k: ProviderKey): string =>
    [
      k.source === 'server' ? t('Chave das configurações do servidor') : k.last4 === null ? null : t('Chave terminada em %@', k.last4),
      k.checkedAt === null ? null : t('conferida em %@', day(k.checkedAt)),
      k.agents > 0 ? t('Agentes que a escolheram: %lld', k.agents) : null,
    ].filter((x) => x !== null).join(' · ');
  return (
    <>
      {here.keys.map((k, i) => {
        const name = providerName(k.provider);
        const busy = store.changingAi(k.provider);
        return (
          <YouSection key={k.provider} header={i === 0 ? t('Chaves de API') : null}>
            <YouRow>
              <Mark name={name} />
              <View style={{ flex: 1, gap: 2 }}>
                <Text style={[body(16, 'medium'), { color: T.text }]}>{name}</Text>
                <Text style={[body(12), { color: T.text3 }]}>{detail(k)}</Text>
              </View>
              <Pill
                text={k.state === 'ready' ? t('Conectado') : k.state === 'review' ? t('Aguardando conferência') : t('Precisa de chave nova')}
                color={k.state === 'ready' ? T.good : k.state === 'review' ? T.warn : T.danger}
              />
            </YouRow>
            {k.state === 'review' ? <YouText text={t('Esta instalação foi restaurada de um backup. Os agentes deste provedor voltam a responder quando você conferir a chave.')} /> : null}
            {k.state === 'unreadable' ? <YouText text={t('A chave do próprio servidor mudou e a chave salva não pode ser lida. Os agentes deste provedor voltam a responder quando você trocar a chave.')} /> : null}
            <YouDivider />
            {k.state !== 'unreadable' ? (
              <>
                <YouAction title={busy ? t('Conferindo…') : t('Conferir chave')} icon={Icons.Refresh} enabled={!busy} onClick={() => store.launch(() => store.checkAiKey(k.provider, name))} />
                <YouDivider />
              </>
            ) : null}
            <YouAction title={k.source === 'server' ? t('Usar outra chave') : t('Trocar chave')} icon={Icons.Key} enabled={!busy} onClick={() => setTyping(k.provider)} />
            {k.source === 'settings' ? (
              <>
                <YouDivider />
                <YouAction title={t('Remover')} color={T.danger} enabled={!busy} onClick={() => setRemoving(k.provider)} />
              </>
            ) : null}
          </YouSection>
        );
      })}
      {typing !== null ? <AddSheet replacing={typing} onDismiss={() => setTyping(null)} /> : null}
      {removing !== null ? (
        <Confirm
          title={t('Remover %@?', providerName(removing))}
          message={
            keyBody(here, removing) === 'server'
              ? t('A chave salva aqui é apagada. %@ passa a usar a chave das configurações do servidor.', providerName(removing))
              : t('A chave é apagada deste servidor. Os agentes que usam %@ param de responder até receberem outro provedor ou você conectar de novo. Nenhum agente muda de provedor sozinho.', providerName(removing))
          }
          action={t('Remover')}
          destructive
          onDismiss={() => setRemoving(null)}
          onConfirm={() => store.launch(() => store.removeAiKey(removing))}
        />
      ) : null}
    </>
  );
}

const noteWords = (n: DefaultNote): string => {
  switch (n.kind) {
    case 'missing': return t('Nenhum modelo padrão foi escolhido. Os agentes sem escolha própria não respondem até você escolher um.');
    case 'keyStopped': return t('O provedor padrão não está respondendo. Confira a chave dele ou escolha outro modelo.');
    case 'stopped': return t('A assinatura padrão não está respondendo. Entre nela de novo ou escolha outro modelo.');
    case 'stoppedOther': return t('A assinatura padrão não está respondendo. Só %@ pode entrar nela de novo, enquanto administrar a instalação. Você pode escolher outro modelo.', n.person);
    case 'nobody': return t('A assinatura padrão não responde a ninguém enquanto o acesso de %@ estiver suspenso. Escolha outro modelo.', n.person);
    case 'onlyYou': return t('A assinatura padrão responde só a você. Para as outras pessoas, os agentes sem escolha própria, os resumos, a wiki, os documentos e os rascunhos de agentes recusam.');
    case 'onlyOne': return t('A assinatura padrão responde só a %@. Para as outras pessoas, os agentes sem escolha própria, os resumos, a wiki, os documentos e os rascunhos de agentes recusam.', n.person);
  }
};

/** What agents with no choice of their own answer with. */
function DefaultModel({ store, here }: { store: Store; here: AiHere }) {
  const T = useTheme();
  const picks = defaultPicks(aiCatalog, here);
  const note = defaultNote(here);
  const label = (e: AiEntry): string => {
    if (e.value === null) return t('Configurações do servidor (%@)', here.serverModel ?? '');
    return e.gone ? t('%@ · não conectado', e.name) : `${e.name} · ${e.from}`;
  };
  // Nothing chosen, and no model of the server's: the picker says so instead of showing one.
  const options: [string, string][] = picks.map((e) => [e.key, label(e)]);
  if (here.standard === null && here.serverModel === null) options.unshift(['', t('Escolha um modelo')]);
  return (
    <YouSection footer={t('Usado pelos agentes sem escolha própria e pelos resumos de canais, pela wiki, pelos documentos e pelos rascunhos de agentes.')}>
      <YouPicker
        title={t('Modelo padrão')}
        options={options}
        selected={choiceKey(here.standard)}
        enabled={!store.changingAi('default')}
        onSelect={(key) => {
          const to = picks.find((e) => e.key === key);
          if (to !== undefined) store.launch(() => store.setAiDefault(to.value));
        }}
      />
      {note !== null ? <YouText text={noteWords(note)} color={note.kind === 'onlyYou' || note.kind === 'onlyOne' ? T.text2 : T.danger} /> : null}
    </YouSection>
  );
}

/**
 * Adds an account agents answer through: which kind, then the provider's own page or its key. With `again`,
 * signs in again to a subscription; with `replacing`, takes another key for that provider. What is typed goes
 * up and nowhere else, and leaves with the sheet.
 */
function AddSheet({ again, replacing, onDismiss }: { again?: Subscription; replacing?: string; onDismiss: () => void }) {
  const store = useStore();
  const [, redraw] = useState(0);
  const [desk] = useState(() => new SignInDesk(store, () => redraw((n) => n + 1)));
  const [kind, setKind] = useState<'choose' | 'key' | 'plan'>(again !== undefined ? 'plan' : replacing !== undefined ? 'key' : 'choose');
  const left = keysLeft(store.ai ?? NOTHING);
  const [provider, setProvider] = useState(replacing ?? left[0] ?? '');
  const [typed, setTyped] = useState(''); // the key, or the page's code
  const [error, setError] = useState<string | null>(null);
  const live = useRef(true);
  const { step } = desk;

  // Closing it, however it closes, lets the sign-in go.
  const first = useRef(again);
  useEffect(() => {
    live.current = true;
    if (first.current !== undefined) void desk.again(first.current);
    return () => {
      live.current = false;
      void desk.leave();
    };
  }, [desk]);

  const close = useRef(onDismiss);
  close.current = onDismiss;
  // Whoever signed out, or no longer runs the installation, is told nothing of how it ended.
  const out = store.phase === 'signedOut' || store.aiReach !== 'installation';
  const signedIn = !out && step.kind === 'connected' ? [t('Assinatura conectada.'), ...(ofCompany(desk.provider, step.plan) ? [companyWords()] : [])].join(' ') : null;
  useEffect(() => {
    if (signedIn === null) return;
    store.notice = signedIn;
    close.current();
  }, [store, signedIn]);
  useEffect(() => {
    if (out) close.current();
  }, [out]);

  const pick = (p: PlanProvider) => {
    const person = (store.me?.name ?? '').trim().split(/\s+/)[0]!.slice(0, 20);
    const plan = PLANS[p].name;
    setKind('plan');
    void desk.connect(p, person === '' ? plan : t('%@ de %@', plan, person));
  };
  const back = () => {
    setTyped('');
    setError(null);
    setKind('choose');
    void desk.leave();
  };
  const save = async () => {
    setError(null);
    try {
      if ((await store.connectAiKey(provider, typed)) && live.current) onDismiss();
    } catch (e) {
      if (live.current) setError(youWords(e));
    }
  };

  const asksCode = kind === 'plan' && step.kind === 'waiting' && step.userCode === null && signInPage(step.url) !== null;
  const busy = kind === 'key' ? store.changingAi(provider) : desk.finishing;
  const goesBack = again === undefined && replacing === undefined && kind !== 'choose';
  const title =
    kind === 'choose' ? t('Adicionar uma conta de IA')
    : kind === 'key' ? (replacing === undefined ? t('Conectar um provedor de IA') : t('Nova chave de %@', providerName(replacing)))
    : again === undefined ? t('Conectar uma assinatura %@', PLANS[desk.provider].name) : t('Entrar em %@', again.name);
  return (
    <Sheet
      onDismiss={onDismiss}
      title={title}
      cancel={goesBack ? t('Voltar') : undefined}
      onCancel={goesBack ? () => { if (kind !== 'key' || !busy) back(); } : undefined}
      confirm={kind === 'key' ? t('Conferir e salvar') : asksCode ? t('Concluir') : null}
      confirmEnabled={typed.trim() !== '' && !busy && (kind !== 'key' || provider !== '')}
      busy={busy}
      onConfirm={() => {
        if (kind === 'key') store.launch(save);
        else {
          void desk.finish(typed);
          setTyped('');
        }
      }}
    >
      <ScrollView keyboardShouldPersistTaps="handled" contentContainerStyle={{ paddingBottom: 24 }}>
        {kind === 'choose' ? (
          <Choose onPlan={pick} onKey={left.length > 0 ? () => setKind('key') : null} />
        ) : kind === 'key' ? (
          <>
            {replacing === undefined ? (
              <YouSection>
                <YouPicker title={t('Provedor')} options={left.map((p) => [p, providerName(p)] as const)} selected={provider} enabled={!busy} onSelect={(p) => { setProvider(p); setTyped(''); setError(null); }} />
              </YouSection>
            ) : null}
            <YouSection header={t('Chave de API')} footer={t('O provedor confere antes de salvar. Ela fica criptografada e não aparece de novo.')}>
              <Secret value={typed} onChange={setTyped} enabled={!busy} />
            </YouSection>
            {error !== null ? <YouSection><YouErrorLine text={error} /></YouSection> : null}
          </>
        ) : (
          <SignIn desk={desk} asksCode={asksCode} typed={typed} onType={setTyped} isNew={again === undefined} onRetry={() => { setTyped(''); void desk.retry(); }} />
        )}
      </ScrollView>
    </Sheet>
  );
}
const NOTHING: Pick<AiHere, 'taken'> = { taken: [] };

/** A key or a code: hidden, and nothing to correct, to suggest or to fill in. */
function Secret({ value, onChange, enabled }: { value: string; onChange: (v: string) => void; enabled: boolean }) {
  return <YouField placeholder="" value={value} onChange={onChange} secret enabled={enabled} capitalization="none" autocorrect={false} suggestions={false} />;
}

function Choose({ onPlan, onKey }: { onPlan: (p: PlanProvider) => void; onKey: (() => void) | null }) {
  const T = useTheme();
  const row = (name: string, about: string, onClick: () => void) => (
    <YouRow onClick={onClick}>
      <Mark name={name} />
      <View style={{ flex: 1, gap: 2 }}>
        <Text style={[body(16, 'medium'), { color: T.text }]}>{name}</Text>
        <Text style={[body(12), { color: T.text3 }]}>{about}</Text>
      </View>
      <Icon name={Icons.ChevronRight} size={18} color={T.text3} />
    </YouRow>
  );
  return (
    <>
      <YouSection>
        <YouRows items={PLAN_PROVIDERS} keyOf={(p) => p} row={(p) => row(PLANS[p].name, t('Assinatura da %@, usada pelo %@', PLANS[p].company, PLANS[p].program), () => onPlan(p))} />
      </YouSection>
      {onKey !== null ? <YouSection>{row(t('Chave de API'), t('Anthropic, OpenAI, Gemini e outros, cobrados por uso'), onKey)}</YouSection> : null}
    </>
  );
}

/** A sign-in at the provider's own page, in the phone's browser, and how it stands on the server. */
function SignIn({ desk, asksCode, typed, onType, isNew, onRetry }: { desk: SignInDesk; asksCode: boolean; typed: string; onType: (v: string) => void; isNew: boolean; onRetry: () => void }) {
  const T = useTheme();
  const [whole, setWhole] = useState(false);
  const { step, provider } = desk;
  const plan = PLANS[provider];
  const wait = (words: string) => (
    <YouRow>
      <YouSpinner size={18} />
      <Text style={[body(14), { color: T.text2, flex: 1 }]}>{words}</Text>
    </YouRow>
  );
  const over = (words: string) => (
    <YouSection>
      <YouErrorLine text={words} />
      <YouAction title={t('Começar de novo')} icon={Icons.Refresh} onClick={onRetry} />
    </YouSection>
  );
  const shown = () => {
    switch (step.kind) {
      case 'idle':
      case 'connected': return null;
      case 'preparing':
        return (
          <YouSection footer={t('Na primeira vez, o servidor baixa o programa da %@. Pode levar alguns minutos.', plan.company)}>
            {wait(t('Preparando o %@ no servidor…', plan.program))}
          </YouSection>
        );
      case 'refused': return over(step.why);
      case 'failed': return over(step.said ?? failureWords(step.reason, provider));
      case 'inDoubt': return over(t('Não sei se a entrada foi concluída. Confira a lista antes de começar de novo.'));
      case 'waiting': {
        const page = signInPage(step.url);
        if (page === null) return over(t('O servidor deu uma página de entrada que não é um endereço https seguro, então o app não abre. Nada foi conectado.'));
        return (
          <>
            <YouSection footer={t('Abre no navegador do celular, em %@. A entrada vale por 10 minutos, e fechar esta tela a cancela.', page.host)}>
              <YouText text={step.userCode === null ? t('Entre na sua conta e autorize o acesso. Depois, cole aqui o código que a página mostrar.') : t('Entre na sua conta e digite na página o código abaixo.')} color={T.text} />
              <YouDivider />
              <YouAction title={t('Entrar com %@', plan.name)} icon={Icons.OpenInNew} onClick={() => youOpenOutside(step.url)} />
              <YouDivider />
              <Copy what={step.url} title={t('Copiar link')} done={t('Link copiado')} />
            </YouSection>
            {step.userCode !== null ? (
              <YouSection
                header={t('Código para digitar na página')}
                footer={
                  provider === 'openai' ? t('Se a página não aceitar códigos, ligue a entrada por código de dispositivo nas configurações de segurança do ChatGPT. Num workspace, quem o administra precisa permitir.')
                  : provider === 'xai' ? t('A página pode abrir com o código já preenchido. Só autorize o acesso se for este.') : null
                }
              >
                <YouText text={step.userCode} color={T.text} mono selectable size={20} />
                <YouDivider />
                <Copy what={step.userCode} title={t('Copiar')} done={t('Copiado')} />
                <YouDivider />
                {wait(t('Esperando você autorizar na página…'))}
              </YouSection>
            ) : null}
            {asksCode ? (
              <YouSection header={t('Código da página')}>
                {desk.finishing ? wait(t('Conferindo…')) : <Secret value={typed} onChange={(v) => onType(v.slice(0, SIGN_IN_CODE))} enabled />}
              </YouSection>
            ) : null}
            {desk.unanswered ? over(t('A resposta do servidor não chegou, e o app continua conferindo. Se demorar, comece de novo.')) : null}
          </>
        );
      }
    }
  };
  return (
    <>
      <YouSection>
        <YouText text={whole ? rules(provider) : rule(provider)} size={14} />
        {whole ? null : (
          <>
            <YouDivider />
            <YouAction title={t('Ver as regras completas')} icon={Icons.Info} onClick={() => setWhole(true)} />
          </>
        )}
      </YouSection>
      {shown()}
      {isNew && desk.name !== '' && (step.kind === 'preparing' || step.kind === 'waiting') ? (
        <YouSection>
          <YouText text={`${t('Vai aparecer como %@.', desk.name)} ${t('Ela vai responder só a você. Quem mais falar com um agente que a usa recebe uma recusa, até você mudar isso na lista.')}`} size={13} />
        </YouSection>
      ) : null}
    </>
  );
}

/** Copies, and says so in its own place: the app's notice is under the sheet. */
function Copy({ what, title, done }: { what: string; title: string; done: string }) {
  const [copied, setCopied] = useState(false);
  return <YouAction title={copied ? done : title} icon={copied ? Icons.Check : Icons.ContentCopy} onClick={() => { youCopy(what); setCopied(true); }} />;
}
