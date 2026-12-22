// Case and Portuguese accents aside. Only the query is rewritten, into a pattern that accepts each letter with or
// without its accent, composed or decomposed: folding the texts themselves took 20 times longer. pg_c_utf8 lowercases
// every letter to exactly one character whatever the database's locale (ICU turns İ into two), so a position in the
// lowercased text is the same position in the text as written.
import { sql, type SQLWrapper } from 'drizzle-orm'

const MARKS: Record<string, string> = {
  a: '\u0300\u0301\u0302\u0303\u0308', e: '\u0300\u0301\u0302\u0308', i: '\u0300\u0301\u0302\u0307\u0308',
  o: '\u0300\u0301\u0302\u0303\u0308', u: '\u0300\u0301\u0302\u0308', c: '\u0327', n: '\u0303'
}
const literal = (s: string) => s.replace(/[!-/:-@[-`{-~]/g, '\\$&')

// Everything but those accents is literal, regular expression syntax included. A letter with another mark (å, ấ)
// matches only itself, so the match may not stop between a letter and a mark of its own either.
export function searchPattern(query: string): string {
  const letters = query.normalize('NFD').match(/\P{M}\p{M}*|\p{M}+/gu) ?? []
  return letters.map((written) => {
    const letter = written.toLowerCase()
    // One letter, two shapes: JavaScript lowercases a last Σ to ς, PostgreSQL always to σ.
    if (letter === 'σ' || letter === 'ς') return '[σς]'
    const base = letter[0]!
    const marks = MARKS[base]
    if (!marks || letter.length > 2 || (letter[1] && !marks.includes(letter[1]))) {
      const composed = letter.normalize('NFC')
      return composed === letter ? literal(letter) : `(?:${literal(composed)}|${literal(letter)})`
    }
    const accented = [...marks].map((m) => (base + m).normalize('NFC')).filter((c) => c.length === 1).join('')
    return `(?:[${accented}]|${base}[${marks}]?)`
  }).join('') + '(?![\u0300-\u036f])'
}

const lowered = (text: SQLWrapper) => sql`lower(${text} COLLATE "pg_c_utf8")`

export const documentContains = (text: SQLWrapper, query: string) => sql`${lowered(text)} ~ ${searchPattern(query)}`

// About 200 characters around the first match, or the text's start when only the name matched. strpos of the matched
// text, since regexp_instr goes through every match of a long text before it answers with the first. The character after
// the match goes with it (the added space, at the end of a text): that is what tells it from the same letters earlier
// that did not match, because a mark followed them.
export const documentSnippet = (body: SQLWrapper, query: string) => {
  const text = lowered(sql`(${body} || ' ')`)
  return sql<string | null>`substring(${body} from greatest(1, strpos(${text}, substring(${text} from ${searchPattern(query) + '.'})) - 60) for 200)`
}
