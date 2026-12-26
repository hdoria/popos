import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import ts from 'typescript'
import { expect, test } from 'vitest'
import catalog from '../../generated/strings.json'

const src = join(import.meta.dirname, '../..')

/** The texts a call of `t` can be given, written there: one, or both sides of a choice. */
const written = (node: ts.Expression | undefined): string[] => {
  if (node === undefined) return []
  if (ts.isStringLiteralLike(node)) return [node.text]
  if (ts.isConditionalExpression(node)) return [...written(node.whenTrue), ...written(node.whenFalse)]
  return ts.isParenthesizedExpression(node) ? written(node.expression) : []
}

const saidIn = (file: string): string[] => {
  const said: string[] = []
  const look = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 't') said.push(...written(node.arguments[0]))
    ts.forEachChild(node, look)
  }
  look(ts.createSourceFile(file, readFileSync(join(src, file), 'utf8'), ts.ScriptTarget.Latest, true, file.endsWith('x') ? ts.ScriptKind.TSX : ts.ScriptKind.TS))
  return said
}

/** The text in the code is the Portuguese, and it is what shows in English too when nobody translated it. */
test('every text the app says has its English', () => {
  const said = readdirSync(src, { recursive: true, encoding: 'utf8' })
    .filter((file) => /\.tsx?$/.test(file) && !/__tests__|generated/.test(file))
    .flatMap((file) => saidIn(file).map((text) => ({ file, text })))
  expect(said.length).toBeGreaterThan(1000)
  // A sign with no word in it is the same in both.
  expect(said.filter(({ text }) => /\p{L}/u.test(text.replace(/%(lld|@)/g, '')) && !Object.hasOwn(catalog.en, text))).toEqual([])
})
