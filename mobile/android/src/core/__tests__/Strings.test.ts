import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import ts from 'typescript'
import { expect, test } from 'vitest'
import catalog from '../../generated/strings.json'

// A text with no English is shown in Portuguese to everyone else, and nothing else says so: a merge
// that drops one from the iPhone's catalog leaves the app building and every other test passing.

const src = join(__dirname, '../..')
const english = catalog.en as Record<string, unknown>

/** The texts a call can say: the one written there, or either side of a choice between two. */
function texts(node: ts.Expression): string[] {
  if (ts.isStringLiteralLike(node)) return [node.text]
  if (ts.isParenthesizedExpression(node)) return texts(node.expression)
  if (ts.isConditionalExpression(node)) return [...texts(node.whenTrue), ...texts(node.whenFalse)]
  return []
}

/** What says a text: `t`, the screens' or the core's (`L.t`), and the two that count. */
const sayers = new Set(['t', 'tp', 'tpAt'])

/** Every text the code hands to one of them. */
function said(code: string, name: string): string[] {
  const found: string[] = []
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && node.arguments[0]) {
      const called = ts.isPropertyAccessExpression(node.expression) ? node.expression.name : node.expression
      if (ts.isIdentifier(called) && sayers.has(called.text)) found.push(...texts(node.arguments[0]))
    }
    ts.forEachChild(node, visit)
  }
  visit(ts.createSourceFile(name, code, ts.ScriptTarget.Latest, true))
  return found
}

test('every text the app says has its English', () => {
  const files = readdirSync(src, { recursive: true, encoding: 'utf8' })
    .filter((file) => /\.tsx?$/.test(file) && !file.includes('__tests__') && !file.startsWith('generated'))
  const all = files.flatMap((file) => said(readFileSync(join(src, file), 'utf8'), file).map((text) => ({ file, text })))
  // The reading itself: finding no text at all would pass too.
  expect(all.length).toBeGreaterThan(1000)
  expect(all.filter(({ text }) => /\p{L}/u.test(text) && !(text in english))).toEqual([])
})
