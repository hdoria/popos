// One normalized character in, one character out. Offsets into the folded
// text also locate the original spelling in the NFC copy used for snippets.
import { like, sql, type SQLWrapper } from 'drizzle-orm'
import { likeAnywhere } from './documents-rules'

const accents = 'áàâãäéèêëíìîïóòôõöúùûüçñ'
// The C locale lowercases ASCII only.
const accented = accents + accents.toUpperCase()
const plain = accented.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '')
const normalized = (text: SQLWrapper) => sql`normalize(${text}, NFC)`
const folded = (text: SQLWrapper) => sql`translate(lower(${normalized(text)}), ${accented}, ${plain})`

export const documentContains = (text: SQLWrapper, query: string) =>
  like(folded(text), folded(sql`${likeAnywhere(query)}`))

export const documentSnippet = (body: SQLWrapper, query: string) =>
  sql<string | null>`substring(${normalized(body)} from greatest(1, strpos(${folded(body)}, ${folded(sql`${query}`)}) - 60) for 200)`
