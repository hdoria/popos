import { useEffect, useRef, useState } from 'react';
import { ScrollView, Text, View } from 'react-native';
import { useNav, Route } from '../app/Nav';
import { useStore, type Store } from '../app/Store';
import {
  type Connection,
  type ConnectionLevel,
  type ConnectionStatus,
  type ConnectionTool,
  type OwnAppGuide,
  type CatalogService,
  type ServiceTarget,
  type SignInWait,
  type Typed,
  ServiceCatalog,
  ServiceForm,
  checks,
  connectionStatus,
  ownAppFields,
  reconnects,
  serviceFields,
  signInPage,
  signInWait,
} from '../core/Connections';
import type { JSON } from '../core/Models';
import catalogJson from '../generated/connector-catalog.json';
import { Icon, Icons, Pill } from '../ui/Design';
import { Confirm, Screen, Sheet } from '../ui/Scaffolds';
import { alpha, body, display, Theme, useTheme, type Color, type Palette } from '../ui/Theme';
import { L10n, t } from '../ui/L10n';
import {
  YouAction,
  YouBarMenu,
  YouDivider,
  YouErrorLine,
  YouField,
  YouList,
  YouLoading,
  YouMenuItem,
  YouPicker,
  YouRow,
  YouRows,
  YouSearchField,
  YouSection,
  YouSpinner,
  YouText,
  YouUnavailable,
  youCopy,
  youOpenOutside,
  youWords,
} from './YouForms';
import { HarnessMcpsSheet } from './Advanced';

/** The services that can be connected, in the app's language. */
const catalogs = new Map<string, ServiceCatalog>();
function catalog(): ServiceCatalog {
  const language = L10n.isEnglish ? 'en' : 'pt';
  const known = catalogs.get(language) ?? ServiceCatalog.decode(catalogJson as unknown as JSON, language);
  catalogs.set(language, known);
  return known;
}

const statusWord = (s: ConnectionStatus): string => {
  switch (s) {
    case 'ready': return t('Conectado');
    case 'review': return t('Aguardando conferência');
    case 'blocked': return t('Bloqueado');
    case 'renewalBlocked': return t('Renovação bloqueada');
    case 'signin':
    case 'unreadable':
    case 'nowSignsIn': return t('Conectar de novo');
    case 'unknown': return t('Estado desconhecido');
  }
};

const statusHint = (c: Connection): string | null => {
  const places = (c.blocked ?? []).join(', ');
  switch (connectionStatus(c)) {
    case 'ready': return null;
    case 'review': return t('Esta instalação foi restaurada de um backup. Confira o conector e dê de novo o acesso aos agentes.');
    case 'blocked': return t('Fora dos destinos permitidos: %@. Nenhum agente usa o conector até a lista incluir.', places);
    case 'renewalBlocked': return t('A entrada deste conector é renovada em %@, fora dos destinos permitidos. Os agentes usam o conector até a entrada precisar ser renovada.', places);
    case 'signin': return t('O serviço não aceita mais esta entrada. Nenhum agente usa o conector até você conectar de novo.');
    case 'unreadable': return t('A chave do próprio servidor mudou e a entrada salva não pode ser lida. Nenhum agente usa o conector até você conectar de novo.');
    case 'nowSignsIn': return t('O serviço passou a pedir uma entrada, e este conector foi feito sem nenhuma. Remova o conector e conecte o serviço de novo, com um token ou pela página dele.');
    case 'unknown': return t('O servidor diz deste conector algo que esta versão do app não conhece. Atualize o app ou veja o conector pelo navegador.');
  }
};

const statusColor = (T: Palette, s: ConnectionStatus): Color =>
  s === 'ready' ? T.good : s === 'unknown' || s === 'review' || s === 'blocked' || s === 'renewalBlocked' ? T.warn : T.danger;

/** The connected services: how each one is and how many agents use it. (ConnectorScreens.swift) */
export function ConnectorsScreen() {
  const store = useStore();
  const nav = useNav();
  const [connecting, setConnecting] = useState(false);
  const [importing, setImporting] = useState(false);
  const read = store.connections;
  const connects = store.serves('connectService') && store.managesConnections;

  return (
    <>
      <Screen
        title={t('Conectores')}
        onBack={() => nav.back()}
        actions={
          connects ? (
            <YouBarMenu
              icon={Icons.Add}
              label={t('Conectar um serviço')}
              items={[
                new YouMenuItem(t('Conectar um serviço'), Icons.Apps, false, () => setConnecting(true)),
                ...(store.serves('harnessMcps', 'importHarnessMcp') ? [new YouMenuItem(t('Trazer do Claude Code ou Codex'), Icons.Download, false, () => setImporting(true))] : []),
              ]}
              onTap={() => setConnecting(true)}
            />
          ) : null
        }
      >
        {!store.managesConnections ? (
          <NotYours />
        ) : read === null ? (
          <Unread store={store} />
        ) : (
          <YouList>
            {store.connectionsUnread ? (
              <YouSection>
                <YouErrorLine text={t('Não consegui atualizar a lista: ela pode estar velha.')} />
                <YouAction title={t('Tentar de novo')} icon={Icons.Refresh} onClick={() => store.launch(() => store.readConnections())} />
              </YouSection>
            ) : null}
            {read.list.length > 0 ? (
              <YouSection footer={t('Cada serviço é conectado uma vez, para todos, e cada agente só tem o acesso que receber.')}>
                <YouRows items={read.list} keyOf={(c: Connection) => c.id} row={(c: Connection) => <ConnectionRow store={store} c={c} onClick={() => nav.open(Route.Connector(c.id))} />} />
              </YouSection>
            ) : (
              <View style={{ paddingTop: 40 }}>
                <YouUnavailable
                  title={t('Nenhum serviço está conectado ainda.')}
                  icon={Icons.Extension}
                  detail={t('Conectores dão ao time acesso a outros serviços: Gmail, Agenda, Notion, GitHub…')}
                  action={connects ? t('Conectar um serviço') : null}
                  onAction={() => setConnecting(true)}
                />
              </View>
            )}
          </YouList>
        )}
      </Screen>
      {connecting && connects ? <ServiceSheet onDismiss={() => setConnecting(false)} /> : null}
      {importing ? <HarnessMcpsSheet onDismiss={() => setImporting(false)} /> : null}
    </>
  );
}

function NotYours() {
  return (
    <View style={{ paddingTop: 40 }}>
      <YouUnavailable title={t('Só quem administra vê os conectores.')} icon={Icons.Lock} />
    </View>
  );
}

/** Before the first read ends, or when it failed: nothing says yet what is connected. */
function Unread({ store }: { store: Store }) {
  if (!store.connectionsUnread) return <YouLoading />;
  return (
    <View style={{ paddingTop: 40 }}>
      <YouUnavailable title={t('Não consegui carregar os conectores.')} icon={Icons.LinkOff} action={t('Tentar de novo')} onAction={() => store.launch(() => store.readConnections())} />
    </View>
  );
}

function ConnectionRow({ store, c, onClick }: { store: Store; c: Connection; onClick: () => void }) {
  const T = useTheme();
  const status = connectionStatus(c);
  const using = store.agents.filter((a) => !a.archived && c.access[a.id] !== undefined).length;
  return (
    <YouRow onClick={onClick}>
      <ServiceMark name={c.name} category={catalog().entry(c.catalog)?.category ?? ''} />
      <View style={{ flex: 1, gap: 2 }}>
        <Text style={[body(16, 'medium'), { color: T.text }]}>{c.name}</Text>
        <Text style={[body(12), { color: T.text3 }]}>{using === 0 ? t('Nenhum agente usa ainda') : t('Agentes com acesso: %lld', using)}</Text>
      </View>
      <Pill text={statusWord(status)} color={statusColor(T, status)} />
      <Icon name={Icons.ChevronRight} size={18} color={T.text3} />
    </YouRow>
  );
}

/** One service: how it is, what each agent may do with it, its tools, and what keeps it working. */
export function ConnectorScreen({ id }: { id: string }) {
  const store = useStore();
  const nav = useNav();
  const T = useTheme();
  const [again, setAgain] = useState<Connection | null>(null);
  const [removing, setRemoving] = useState(false);
  const c = store.connections?.find(id) ?? null;
  const busy = store.changingConnection(id);
  const agents = store.agents.filter((a) => !a.archived);
  const hint = c === null ? null : statusHint(c);

  return (
    <>
      <Screen title={c?.name ?? t('Conector')} onBack={() => nav.back()}>
        {!store.managesConnections ? (
          <NotYours />
        ) : store.connections === null ? (
          <Unread store={store} />
        ) : c === null ? (
          <View style={{ paddingTop: 40 }}>
            <YouUnavailable title={t('Este conector foi removido.')} icon={Icons.LinkOff} />
          </View>
        ) : (
          <YouList>
            <YouSection footer={t('Conferido em %@', new Date(c.checkedAt).toLocaleDateString(L10n.locale, { day: 'numeric', month: 'short', year: 'numeric' }))}>
              <YouRow>
                <Text style={[body(15), { color: T.text2, flex: 1 }]} selectable>{c.origin}</Text>
                <Pill text={statusWord(connectionStatus(c))} color={statusColor(T, connectionStatus(c))} />
              </YouRow>
              {hint !== null ? <YouText text={hint} /> : null}
              {reconnects(c) && store.serves('reconnectService') ? (
                <>
                  <YouDivider />
                  <YouAction title={t('Conectar de novo')} icon={Icons.VpnKey} enabled={!busy} onClick={() => setAgain(c)} />
                </>
              ) : null}
              {checks(c) && store.serves('checkConnection') ? (
                <>
                  <YouDivider />
                  <YouAction title={busy ? t('Conferindo…') : t('Conferir')} icon={Icons.Refresh} enabled={!busy} onClick={() => store.launch(() => store.checkConnection(c))} />
                </>
              ) : null}
            </YouSection>
            <YouSection
              header={t('O que cada agente pode fazer')}
              footer={t('Nenhum agente tem acesso até você dar. Leitura vale só para as ferramentas que não alteram nada. As rotinas do agente usam esse acesso só para ler, e leem sozinhas.')}
            >
              {agents.length === 0 ? (
                <YouText text={t('Ainda não há agentes.')} />
              ) : (
                <YouRows
                  items={agents}
                  keyOf={(a) => a.id}
                  row={(a) => (
                    <YouPicker
                      title={a.name}
                      options={[['none', t('Sem acesso')], ['read', t('Leitura')], ['write', t('Leitura e escrita')]]}
                      selected={c.access[a.id] ?? 'none'}
                      enabled={store.serves('setConnectionAccess') && !store.changingConnection(c.id, a.id)}
                      onSelect={(level) => store.launch(() => store.setConnectionAccess(c, a.id, level as ConnectionLevel))}
                    />
                  )}
                />
              )}
            </YouSection>
            {store.serves('connectionTools') ? <Tools store={store} c={c} /> : null}
            {store.serves('renameConnection') ? <Rename key={`${c.id} ${c.name}`} store={store} c={c} /> : null}
            {store.serves('removeConnection') ? (
              <YouSection>
                <YouAction title={t('Remover conector')} color={T.danger} enabled={!busy} onClick={() => setRemoving(true)} />
              </YouSection>
            ) : null}
          </YouList>
        )}
      </Screen>
      {again !== null && c !== null && store.managesConnections ? <ServiceSheet again={again} onDismiss={() => setAgain(null)} /> : null}
      {removing && c !== null ? (
        <Confirm
          title={t('Remover %@?', c.name)}
          message={t('O que permite entrar em %@ é apagado deste servidor, e todos os agentes perdem o acesso. Nada muda no próprio serviço.', c.name)}
          action={t('Remover')}
          destructive
          onDismiss={() => setRemoving(false)}
          onConfirm={() =>
            store.launch(async () => {
              if (await store.removeConnection(c)) nav.back();
            })
          }
        />
      ) : null}
    </>
  );
}

/** What the service offers, read again after each check. */
function Tools({ store, c }: { store: Store; c: Connection }) {
  const T = useTheme();
  const [tools, setTools] = useState<ConnectionTool[] | null>(null);
  const [unread, setUnread] = useState(false);
  const [tries, setTries] = useState(0);
  const { id, checkedAt } = c;
  useEffect(() => {
    let live = true;
    store.connectionTools(id).then(
      (found) => {
        if (!live) return;
        setTools(found);
        setUnread(false);
      },
      () => {
        if (live) setUnread(true);
      },
    );
    return () => {
      live = false;
    };
  }, [store, id, checkedAt, tries]);
  return (
    <YouSection
      header={t('Ferramentas')}
      footer={
        t('Uma ferramenta só conta como leitura quando o serviço declara isso ou quando o catálogo já sabe. Todo o resto conta como escrita.') +
        (c.leftOut > 0 ? '\n\n' + t('Ficaram de fora: %lld. Têm erro, são grandes demais ou passam do limite.', c.leftOut) : '')
      }
    >
      <YouText text={t('De leitura: %lld. De escrita: %lld.', c.reads, c.writes)} />
      {unread ? (
        <>
          <YouErrorLine text={t('Não consegui carregar as ferramentas.')} />
          <YouAction title={t('Tentar de novo')} icon={Icons.Refresh} onClick={() => setTries((n) => n + 1)} />
        </>
      ) : null}
      {tools === null && !unread ? <YouRow><YouSpinner size={18} /></YouRow> : null}
      <YouRows
        items={tools ?? []}
        keyOf={(x) => x.name}
        row={(x) => (
          <View style={{ alignSelf: 'stretch', paddingHorizontal: 16, paddingVertical: 10, gap: 4 }}>
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
              <Text style={[body(15, 'medium'), { color: T.text, flex: 1 }]}>{x.name}</Text>
              <Pill text={x.reads ? t('Lê') : t('Altera')} color={x.reads ? T.good : T.warn} />
            </View>
            {x.description.length > 0 ? <Text numberOfLines={3} style={[body(12), { color: T.text3 }]}>{x.description}</Text> : null}
          </View>
        )}
      />
    </YouSection>
  );
}

function Rename({ store, c }: { store: Store; c: Connection }) {
  const [name, setName] = useState(c.name);
  const next = name.trim();
  return (
    <YouSection header={t('Nome aqui')}>
      <YouField placeholder={c.name} value={name} onChange={setName} autocorrect={false} />
      <YouDivider />
      <YouAction
        title={t('Mudar nome')}
        enabled={!store.changingConnection(c.id) && next !== '' && next !== c.name}
        onClick={() => store.launch(() => store.renameConnection(c, name))}
      />
    </YouSection>
  );
}

/** A service's mark: its initial, in a color of its kind. */
function ServiceMark({ name, category }: { name: string; category: string }) {
  const T = useTheme();
  const color = (() => {
    switch (category) {
      case 'google': return Theme.agent('sky');
      case 'dev': return Theme.agent('indigo');
      case 'work': return Theme.agent('amber');
      case 'business': return Theme.agent('teal');
      case 'design': return Theme.agent('rose');
      case 'research': return Theme.agent('violet');
      case 'finance': return Theme.agent('green');
      default: return T.accent;
    }
  })();
  return (
    <View
      accessible={false}
      importantForAccessibility="no-hide-descendants"
      style={{ width: 36, height: 36, borderRadius: 10, backgroundColor: alpha(color, 0.13), alignItems: 'center', justifyContent: 'center' }}
    >
      <Text style={[display(17, 'bold'), { color }]}>{name.slice(0, 1)}</Text>
    </View>
  );
}

const targetTitle = (target: ServiceTarget | null): string => {
  if (target === null) return t('Conectar um serviço');
  if (target.kind === 'address') return t('Conectar pelo endereço');
  return target.kind === 'service' ? t('Conectar %@', target.entry.name) : t('Conectar %@ de novo', target.connection.name);
};

/**
 * Connects a service: which one, what it asks for, and its own page when it wants a sign-in there. With `again`,
 * signs in again to one that is connected. What is typed goes up and nowhere else, and leaves with the sheet.
 */
export function ServiceSheet({ again, onDismiss }: { again?: Connection; onDismiss: () => void }) {
  const store = useStore();
  const [form, setForm] = useState(() => ServiceForm.open(again === undefined ? null : { kind: 'again', connection: again, entry: catalog().entry(again.catalog) }));
  const { target, typed, waited } = form;
  const app = target?.kind === 'service' ? target.entry.app : target?.kind === 'again' ? (target.entry?.app ?? null) : null;
  const [failed, setFailed] = useState<string | null>(null);
  const error = failed ?? (form.missingApp ? t('Preencha o Client ID do aplicativo para continuar.') : null);
  const live = useRef(true);
  useEffect(() => {
    live.current = true;
    return () => {
      live.current = false;
    };
  }, []);

  // By the clock and not by a timer of ten minutes: the phone sleeps while the person is in the browser.
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (waited === null) return;
    const tick = setInterval(() => setNow(Date.now()), 5000);
    return () => clearInterval(tick);
  }, [waited]);
  const wait = waited === null ? null : signInWait(waited, { now, signedIn: store.connections?.signedIn ?? [], refused: store.refusedSignIn });
  // The server says that this sign-in ended, however the person came back.
  const ended = wait?.kind === 'connected';
  const close = useRef(onDismiss);
  close.current = onDismiss;
  useEffect(() => {
    if (ended) close.current();
  }, [ended]);

  const start = (to: ServiceTarget | null) => {
    setForm(ServiceForm.open(to));
    setFailed(null);
  };
  const busy = store.changingConnection(again?.id ?? '');
  const go = async () => {
    if (target === null) return;
    setFailed(null);
    try {
      const out = await store.connect(target, typed);
      if (out === null || !live.current) return;
      setNow(Date.now());
      setForm((asked) => ServiceForm.answered(asked, out, Date.now()));
      if (out.kind === 'connected') onDismiss();
    } catch (e) {
      if (live.current) setFailed(youWords(e));
    }
  };
  const set = (id: string) => (v: string) => setForm((was) => ServiceForm.typing(was, id, v));

  const back = waited === null && again === undefined && target !== null;
  return (
    <Sheet
      onDismiss={onDismiss}
      title={targetTitle(target)}
      cancel={waited !== null ? t('Fechar') : back ? t('Voltar') : undefined}
      onCancel={back ? () => { if (!busy) start(null); } : undefined}
      confirm={target !== null && waited === null ? t('Continuar') : null}
      confirmEnabled={!busy}
      busy={busy}
      onConfirm={() => store.launch(go)}
    >
      {target === null ? (
        <Catalog onPick={start} />
      ) : (
        <ScrollView keyboardShouldPersistTaps="handled" contentContainerStyle={{ paddingBottom: 24 }}>
          {waited !== null && wait !== null ? (
            <SignInStep page={waited.page} wait={wait} onAgain={() => start(target)} />
          ) : (
            <>
              <About entry={target.kind === 'address' ? null : target.entry} />
              {target.kind === 'address' ? <AddressFields typed={typed} set={set} busy={busy} /> : null}
              {serviceFields(target, typed).map((f) => (
                <YouSection key={f.id} header={f.label ?? t('Token')} footer={f.hint}>
                  <Asked placeholder={f.placeholder} value={typed[f.id] ?? ''} onChange={set(f.id)} secret={f.secret} enabled={!busy} />
                </YouSection>
              ))}
              {form.asksApp ? <OwnApp guide={catalog().guide(app, store.connections?.callback ?? '')} callback={store.connections?.callback ?? ''} typed={typed} set={set} busy={busy} /> : null}
              {error !== null ? (
                <YouSection>
                  <YouErrorLine text={error} />
                </YouSection>
              ) : null}
              <YouSection>
                <YouText text={t('Tudo o que os agentes fizerem lá sai na conta usada para entrar. O que dá acesso a ela fica criptografado e não aparece de novo.')} size={13} />
              </YouSection>
            </>
          )}
        </ScrollView>
      )}
    </Sheet>
  );
}

/** What is asked here is an address, a name of theirs or a key: nothing to correct, to suggest or to fill in. */
function Asked({ placeholder, value, onChange, secret, enabled }: { placeholder: string; value: string; onChange: (v: string) => void; secret: boolean; enabled: boolean }) {
  return <YouField placeholder={placeholder} value={value} onChange={onChange} secret={secret} enabled={enabled} capitalization="none" autocorrect={false} suggestions={false} />;
}

function About({ entry }: { entry: CatalogService | null }) {
  const T = useTheme();
  if (entry === null) return null;
  return (
    <>
      <YouSection>
        <YouRow>
          <ServiceMark name={entry.name} category={entry.category} />
          <Text style={[body(15), { color: T.text2, flex: 1 }]}>{entry.about}</Text>
        </YouRow>
      </YouSection>
      {[entry.warning, entry.note].map((words) =>
        words === null ? null : (
          <YouSection key={words}>
            <YouText text={words} color={T.text} />
          </YouSection>
        ),
      )}
    </>
  );
}

type SetTyped = (id: string) => (v: string) => void;

function AddressFields({ typed, set, busy }: { typed: Typed; set: SetTyped; busy: boolean }) {
  const auth = typed.auth ?? 'oauth';
  return (
    <>
      <YouSection header={t('Endereço do servidor MCP')} footer={t('O endereço MCP remoto do serviço, começando com https://.')}>
        <Asked placeholder="https://mcp.example.com/mcp" value={typed.url ?? ''} onChange={set('url')} secret={false} enabled={!busy} />
      </YouSection>
      <YouSection header={t('Nome aqui')}>
        <Asked placeholder="" value={typed.name ?? ''} onChange={set('name')} secret={false} enabled={!busy} />
      </YouSection>
      <YouSection>
        <YouPicker
          title={t('Como entrar')}
          options={[['oauth', t('Na página do serviço (OAuth)')], ['token', t('Com um token')], ['none', t('Não pede entrada')]]}
          selected={auth}
          enabled={!busy}
          onSelect={set('auth')}
        />
      </YouSection>
    </>
  );
}

/** The company's own app at the service, for one that signs in no app it hasn't met: how to make it, and what it gave. */
function OwnApp({ guide, callback, typed, set, busy }: { guide: OwnAppGuide | null; callback: string; typed: Typed; set: SetTyped; busy: boolean }) {
  const T = useTheme();
  const store = useStore();
  return (
    <>
      <YouSection header={guide?.title ?? t('Um aplicativo da sua empresa')}>
        <YouText text={guide?.lead ?? t('Este serviço não cadastra aplicativos novos sozinho. Crie um nas configurações de desenvolvedor dele, com o endereço de retorno abaixo, e cole aqui o que ele der.')} />
        {(guide?.steps ?? []).map((step, i) => (
          <Text key={step.text} style={[body(15), { color: T.text, paddingHorizontal: 16, paddingVertical: 8 }]}>
            {`${i + 1}. `}
            {step.link !== null ? (
              <Text accessibilityRole="link" onPress={() => youOpenOutside(step.link!)} style={[body(15, 'semibold'), { color: T.actionText }]}>{step.linkText}</Text>
            ) : null}
            {step.text}
          </Text>
        ))}
      </YouSection>
      <YouSection header={t('Endereço de retorno')}>
        <YouText text={callback} color={T.text} mono selectable />
        <YouDivider />
        <YouAction title={t('Copiar endereço')} icon={Icons.ContentCopy} onClick={() => { youCopy(callback); store.notice = t('Endereço copiado'); }} />
      </YouSection>
      {ownAppFields(guide).map((f) => (
        <YouSection key={f.id} header={f.label} footer={f.hint}>
          <Asked placeholder={f.placeholder} value={typed[f.id] ?? ''} onChange={set(f.id)} secret={f.secret} enabled={!busy} />
        </YouSection>
      ))}
    </>
  );
}

/** The service's own page, in the phone's browser. Only on https: with any other there is no button, and why is said. */
function SignInStep({ page, wait, onAgain }: { page: string; wait: SignInWait; onAgain: () => void }) {
  const T = useTheme();
  if (wait.kind === 'over') {
    return (
      <YouSection>
        <YouText text={wait.why ?? t('O prazo de 10 minutos para entrar passou.')} color={T.danger} />
        <YouDivider />
        <YouAction title={t('Começar de novo')} icon={Icons.Refresh} onClick={onAgain} />
      </YouSection>
    );
  }
  const safe = signInPage(page);
  if (safe === null) {
    return (
      <YouSection>
        <YouText text={t('O serviço deu uma página de entrada que não é um endereço https seguro, então o app não abre. Nada foi conectado.')} color={T.danger} />
      </YouSection>
    );
  }
  return (
    <YouSection footer={t('Abre no navegador do celular. Se a página do servidor pedir, no fim, toque em “Abrir no app”. Quando a entrada terminar, esta tela fecha sozinha. O link vale por 10 minutos. Se o serviço recusar, feche e comece de novo.')}>
      <YouText text={t('O serviço pede que você entre na página dele, em %@. Use uma conta que tenha só o que os agentes precisam.', safe.host)} color={T.text} />
      <YouDivider />
      <YouAction title={t('Abrir a página de entrada')} icon={Icons.OpenInNew} onClick={() => youOpenOutside(safe.url)} />
      <YouRow>
        <YouSpinner size={18} />
        <Text style={[body(13), { color: T.text3, flex: 1 }]}>{t('Esperando você entrar…')}</Text>
      </YouRow>
    </YouSection>
  );
}

function Catalog({ onPick }: { onPick: (target: ServiceTarget) => void }) {
  const T = useTheme();
  const [query, setQuery] = useState('');
  const all = catalog();
  const found = all.search(query);
  return (
    <ScrollView keyboardShouldPersistTaps="handled" contentContainerStyle={{ paddingBottom: 24 }}>
      <YouSearchField placeholder={t('Buscar conectores')} value={query} onChange={setQuery} style={{ marginHorizontal: 16, marginVertical: 8, alignSelf: 'auto' }} />
      <YouSection>
        <YouAction title={t('Conectar pelo endereço')} icon={Icons.Link} onClick={() => onPick({ kind: 'address' })} />
      </YouSection>
      {found.length === 0 ? (
        <YouSection>
          <YouText text={t('Nada com “%@” aqui. Se o serviço tem um servidor MCP, conecte pelo endereço.', query.trim())} />
        </YouSection>
      ) : null}
      {all.categories.map((k) => {
        const items = found.filter((s) => s.category === k.id);
        return items.length === 0 ? null : (
          <YouSection key={k.id} header={k.name}>
            <YouRows
              items={items}
              keyOf={(s) => s.id}
              row={(s) => (
                <YouRow onClick={() => onPick({ kind: 'service', entry: s })}>
                  <ServiceMark name={s.name} category={s.category} />
                  <View style={{ flex: 1, gap: 2 }}>
                    <Text style={[body(16, 'medium'), { color: T.text }]}>{s.name}</Text>
                    <Text numberOfLines={2} style={[body(12), { color: T.text3 }]}>{s.about}</Text>
                  </View>
                  <Icon name={Icons.ChevronRight} size={18} color={T.text3} />
                </YouRow>
              )}
            />
          </YouSection>
        );
      })}
    </ScrollView>
  );
}
