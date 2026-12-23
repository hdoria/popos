import type { Memory } from '../shared/types'

// Older memories one message brings back on its own: each costs its text on that reply.
export const RECALL_MAX = 3
// Of a long message, the first words that say something.
const RECALL_TERMS = 60

// Lowercase, no accents, words of letters and digits.
const words = (text: string): string[] => text.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []

// A light stem for Portuguese, both ways: "preferências" finds "prefere" and
// "deploys" finds "deploy" (a shared start of 5 letters, or all of a 4-letter
// word). Shorter words (PR, CI, v2) must match whole.
function matches(term: string, word: string): boolean {
  if (word === term) return true
  if (term.length < 4 || word.length < 4) return false
  let common = 0
  while (common < term.length && term[common] === word[common]) common++
  return common >= Math.min(5, term.length, word.length)
}

// BM25 over the memories given, best first; ties go to the most recently confirmed.
export function rankMemories(memories: Memory[], query: string, limit = 5): Memory[] {
  return rank(memories, (m) => m.text, query, limit, (x, y) => y.confirmedAt - x.confirmedAt)
}

// Words that say nothing about the subject of a message, without accents (Portuguese, English, Turkish).
const FILLER = new Set(
  (
    'a o as os ao aos um uma uns umas de da do das dos em no na nos nas num numa para pra pro pras pros por pelo pela com sem sobre e ou mas que se me te lhe eu voce voces ele ela eles elas nos isso isto esse essa este esta aquele aquela meu minha seu sua qual quais quem quando onde como porque quanto quantos ' +
    'ja nao sim so tambem mais menos muito bem aqui ali agora hoje ontem amanha depois antes ainda entao oi ola obrigado obrigada favor e foi ser era sao esta estao tem ter tinha ha vai vou vamos ir pode posso poderia quero queria preciso precisa fazer faz faca fez ver veja diz dizer sabe acha coisa ' +
    'the an of to for in on at by with about and or but if then so this that these those it its i you he she we they my your his her our their what which who when where how why is are was were be been am do does did done have has had can could will would should may must not no yes just also more some any all there here now today tomorrow yesterday please thanks hi hello ok need want make get let know think thing ' +
    'bir bu su ve veya ile icin ama de da ki mi ne nasil neden kim nerede hangi var yok ben sen biz siz onlar cok daha simdi bugun yarin dun lutfen tesekkurler merhaba evet hayir gibi kadar' +
    // Time and order: in most memories' text, and seldom what the message is about.
    ' dia dias hora horas minuto minutos semana semanas mes meses ano anos vez vezes primeiro primeira ultimo ultima novo nova principal quer querem manda mandar ' +
    'day days hour hours minute minutes week weeks month months year years time times first last new main wants send ' +
    'gun gunler saat dakika hafta ay yil kez ilk son yeni ana istiyor gonder'
  ).split(' ')
)

// Which of the `older` memories a message is about, best first. Stricter than a search someone asked for:
// a word many memories have says little (`others` count too), and one word in common with a long message is chance.
export function recallMemories(older: Memory[], others: Memory[], message: string, limit = RECALL_MAX): Memory[] {
  if (older.length === 0) {
    return []
  }
  const terms = [...new Set(words(message))].filter((t) => t.length > 1 && !FILLER.has(t)).slice(0, RECALL_TERMS)
  if (terms.length === 0) {
    return []
  }
  const all = [...older, ...others].map((m) => words(m.text))
  const common = Math.max(2, all.length / 10)
  const telling = terms.filter((t) => all.filter((ws) => ws.some((w) => matches(t, w))).length <= common)
  const need = terms.length > 8 ? 2 : 1
  const about = older.filter((m) => {
    const ws = words(m.text)
    return telling.filter((t) => ws.some((w) => matches(t, w))).length >= need
  })
  return rankMemories(about, telling.join(' '), limit)
}

// BM25 over any items, by their text, best first (at most 10); `tie` orders equal scores.
export function rank<T>(items: T[], text: (t: T) => string, query: string, limit: number, tie: (x: T, y: T) => number): T[] {
  const terms = [...new Set(words(query))]
  if (!terms.length || !items.length) return []
  const docs = items.map((m) => ({ m, w: words(text(m)) }))
  const avg = docs.reduce((n, d) => n + d.w.length, 0) / docs.length || 1
  const k1 = 1.2
  const b = 0.75
  const idf = new Map(terms.map((t) => {
    const n = docs.filter((d) => d.w.some((w) => matches(t, w))).length
    return [t, Math.log(1 + (docs.length - n + 0.5) / (n + 0.5))]
  }))
  return docs
    .map((d) => ({
      m: d.m,
      score: terms.reduce((sum, t) => {
        const tf = d.w.filter((w) => matches(t, w)).length
        return tf ? sum + idf.get(t)! * ((tf * (k1 + 1)) / (tf + k1 * (1 - b + (b * d.w.length) / avg))) : sum
      }, 0)
    }))
    .filter((r) => r.score > 0)
    .sort((x, y) => y.score - x.score || tie(x.m, y.m))
    .slice(0, Math.min(Math.max(1, Math.floor(limit)), 10))
    .map((r) => r.m)
}
