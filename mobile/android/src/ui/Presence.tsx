import type { Agent, Approval, Question } from '../core/Models';
import type { AtWork } from '../core/Replies';
import type { Store } from '../app/Store';
import { Theme, type Color } from './Theme';
import { t } from './L10n';

// What an agent is up to, in a word (the conversation list, the team's cards, its page), and the
// small things a conversation shows around a reply: the sites it cites, the
// first hello of a conversation that hasn't started. (Presence.swift)

/** Where an agent is: working (and if on the web), waiting on you, or free. */
export type Presence = { kind: 'working'; searching: boolean } | { kind: 'waiting' } | { kind: 'free' };

export const Presence = {
  Working: (searching: boolean): Presence => ({ kind: 'working', searching }),
  Waiting: { kind: 'waiting' } as Presence,
  Free: { kind: 'free' } as Presence,

  /** Kotlin's `presence.isWorking`. */
  isWorking: (p: Presence): boolean => p.kind === 'working',

  /** "Pesquisando agora", "Esperando você", "Livre": a card's status line (Kotlin's `presence.line`). */
  line(p: Presence): string {
    switch (p.kind) {
      case 'working':
        return p.searching ? t('Pesquisando agora') : t('Trabalhando agora');
      case 'waiting':
        return t('Esperando você');
      case 'free':
        return t('Livre');
    }
  },
};

export const Activity = {
  /** What it's doing, as a list says it: "pesquisando…", "trabalhando…". */
  word(work: AtWork): string {
    return work.searching ? t('pesquisando…') : t('trabalhando…');
  },
};

/** Something of this agent's waits on this person: an approval, a question. (Kotlin's `store.waitsOnMe(id)`) */
export function waitsOnMe(store: Store, agentId: string): boolean {
  return (
    store.pendingApprovals.some((a: Approval) => a.agentId === agentId) ||
    store.asked.some((q: Question) => q.agentId === agentId)
  );
}

/** Kotlin's `store.presence(id)`. */
export function presence(store: Store, agentId: string): Presence {
  const work = store.working.filter((w) => w.agentId === agentId);
  if (work.length > 0) return Presence.Working(work.some((w) => w.searching));
  return waitsOnMe(store, agentId) ? Presence.Waiting : Presence.Free;
}

/** "a Lia", "o Theo": read from the role (Pesquisadora, Redator) or else the name. (Kotlin's `agent.feminine`) */
export function feminine(agent: Agent): boolean {
  const first = (agent.role.split(' ')[0] ?? '').toLowerCase();
  if (first.endsWith('ora')) return true;
  if (first.endsWith('or') || first.endsWith('ro')) return false;
  return agent.name.toLowerCase().endsWith('a');
}

export function folded(s: string): string {
  return s.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
}

/** The first hello of an agent, in a conversation that hasn't started: what it does, from its role. */
export const Greeting = {
  line(agent: Agent, you: string | null | undefined): string {
    const what = offer(agent);
    return you ? t('Oi, %@! %@', you, what) : t('Oi! %@', what);
  },
};

function offer(agent: Agent): string {
  if (agent.kind === 'tuca') return t('Me conte que agente faria falta no seu time e eu monto com você.');
  const words = folded(`${agent.role} ${agent.name}`);
  const has = (keys: string[]) => keys.some((k) => words.includes(k));
  if (has(['pesquis', 'research', 'analis', 'estud'])) return t('Me peça uma pesquisa e eu volto com um resumo e as fontes.');
  if (has(['redat', 'escrev', 'writ', 'copy', 'conteud', 'content', 'marketing'])) return t('Me passe o assunto e eu escrevo o texto pra você.');
  if (has(['organiz', 'planej', 'plan', 'agenda', 'projet', 'project'])) return t('Me conte o que precisa organizar e eu monto o plano.');
  if (has(['atend', 'client', 'support', 'suporte', 'custom'])) return t('Me mande a mensagem do cliente e eu preparo a resposta.');
  if (has(['planilh', 'dado', 'data', 'financ', 'sheet'])) return t('Me mande a planilha e eu faço as contas e o resumo.');
  return t('Me diga no que posso ajudar hoje.');
}

const URL_RE = /https?:\/\/[^\s<>()[\]"'`]+/g;
const HOST_LABEL = /^[A-Za-z0-9]([A-Za-z0-9-]*[A-Za-z0-9])?$/;

/** The host of an address, as java.net.URI reads it (null when it has none it can read). */
function hostOf(raw: string): string | null {
  // What URI refuses: characters it doesn't allow, a % not followed by two hex digits.
  if (/[{}|\\^]/.test(raw) || /%(?![0-9A-Fa-f]{2})/.test(raw)) return null;
  const m = raw.match(/^https?:\/\/([^/?#]*)/i);
  if (!m) return null;
  let authority = m[1];
  const at = authority.lastIndexOf('@');
  if (at >= 0) authority = authority.slice(at + 1);
  if (authority.startsWith('[')) {
    const end = authority.indexOf(']');
    return end > 0 ? authority.slice(0, end + 1) : null;
  }
  const colon = authority.indexOf(':');
  const host = colon >= 0 ? authority.slice(0, colon) : authority;
  if (colon >= 0 && !/^\d*$/.test(authority.slice(colon + 1))) return null;
  if (host.length === 0) return null;
  const labels = (host.endsWith('.') ? host.slice(0, -1) : host).split('.');
  if (!labels.every((l) => HOST_LABEL.test(l))) return null;
  // The last label of a name starts with a letter (or the whole is an IPv4 address).
  const last = labels[labels.length - 1];
  if (!/^[A-Za-z]/.test(last) && !/^\d{1,3}(\.\d{1,3}){3}$/.test(host)) return null;
  return host;
}

/**
 * The sites a reply cites: one link per site, in the order they appear. A link is its address
 * (Kotlin's `URI`; `u.toString()` is the address itself).
 */
export const Sources = {
  links(text: string): string[] {
    if (!text.includes('http')) return [];
    const seen = new Set<string>();
    const out: string[] = [];
    for (const m of text.matchAll(URL_RE)) {
      const raw = m[0].replace(/[.,;:!?*_]+$/, '');
      const host = hostOf(raw)?.toLowerCase();
      if (host == null) continue;
      if (!seen.has(host)) { seen.add(host); out.push(raw); }
    }
    return out;
  },

  /** The address's host (Kotlin's `u.host`), or null. */
  host(u: string): string | null {
    return hostOf(u);
  },

  /** "atlas.com.br", without the www. */
  site(u: string): string {
    const host = hostOf(u) ?? u;
    return host.startsWith('www.') ? host.slice(4) : host;
  },

  /** A color of the eight, the same for a site every time: its dot. */
  color(u: string): Color {
    const names = ['sky', 'green', 'violet', 'amber', 'teal', 'rose', 'indigo', 'graphite'];
    const site = Sources.site(u);
    let sum = 0;
    for (let i = 0; i < site.length; i++) sum += site.charCodeAt(i);
    return Theme.agent(names[sum % names.length]);
  },
};

/** What to ask an agent, for someone who doesn't know yet: a few examples from its role. (Suggestions.swift) */
export const Suggestions = {
  examples(agent: Agent): string[] {
    const words = folded(`${agent.role} ${agent.name}`);
    const has = (keys: string[]) => keys.some((k) => words.includes(k));
    if (has(['pesquis', 'research', 'analis', 'estud'])) return [t('Quais concorrentes lançaram algo esse mês?'), t('Resume esse PDF em 5 tópicos')];
    if (has(['redat', 'escrev', 'writ', 'copy', 'conteud', 'content', 'marketing'])) return [t('Escreve um e-mail convidando o time pra reunião de sexta'), t('Transforma isso num post curto')];
    if (has(['organiz', 'planej', 'plan', 'agenda', 'projet', 'project'])) return [t('Organiza minha semana'), t('Monta um checklist pra lançar o app')];
    if (has(['atend', 'client', 'support', 'suporte', 'custom'])) return [t('Responde esse cliente com educação'), t('Quais dúvidas mais aparecem esta semana?')];
    if (has(['planilh', 'dado', 'data', 'financ', 'sheet'])) return [t('Soma as vendas por mês nessa planilha'), t('Qual produto mais cresceu?')];
    return [t('O que você consegue fazer por mim?'), t('Me ajuda com uma tarefa de hoje')];
  },
};
