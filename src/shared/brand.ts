// A server's brand: the fields a company may set over the product's defaults (config/product.json),
// checked the same way where they are read (the server's BRAND_DIR) and where they are shown (the
// page). Only plain values pass: a name, #rrggbb colors, an https address, an e-mail. The CSS and
// the markup are made here from those values, never copied from the file, so nothing in a brand
// can write a rule, a tag or a script. The identity of the install (ids, data, sessions) is never
// a brand field.
import { displayNameProblem, PRODUCT, type ProductManifest } from './product'

export interface ThemeSide {
  accent?: string
  accentText?: string
  button?: string
  buttonText?: string
}
export interface BrandTheme {
  light?: ThemeSide
  dark?: ThemeSide
}
export const LEGAL_DOCS = ['terms', 'privacy', 'vendors'] as const
export type LegalDoc = (typeof LEGAL_DOCS)[number]

// BRAND_DIR/brand.json as written: paths are relative to BRAND_DIR.
export interface BrandFile {
  name: string
  shortName?: string
  theme?: BrandTheme
  icon?: string
  support?: { url?: string; email?: string }
  legal?: Partial<Record<LegalDoc, string>>
}

// What anyone may read of a server's brand (GET /brand.json, the page's own copy): the name and
// colors, where its icon and documents are served, and the project it builds on.
export interface PublicBrand {
  name: string
  shortName: string
  // A company's brand (BRAND_DIR) rather than the product's defaults.
  custom: boolean
  theme: BrandTheme
  icon: string | null
  support: { url?: string; email?: string }
  legal: Partial<Record<LegalDoc, string>>
  product: { name: string; basedOn: ProductManifest['basedOn'] }
}

const HEX = /^#[0-9a-f]{6}$/i
const EMAIL = /^[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+$/
const SIDE_KEYS = ['accent', 'accentText', 'button', 'buttonText'] as const
// The text over a color must stay readable: WCAG's 3:1 for the accent (badges, large controls)
// and 4.5:1 for the buttons, which carry body-size text.
const MIN_CONTRAST = { accent: 3, button: 4.5 } as const

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v)

const luminance = (hex: string): number => {
  const [r, g, b] = [1, 3, 5].map((i) => {
    const c = parseInt(hex.slice(i, i + 2), 16) / 255
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4
  }) as [number, number, number]
  return 0.2126 * r + 0.7152 * g + 0.0722 * b
}
export function contrast(a: string, b: string): number {
  const [x, y] = [luminance(a), luminance(b)].sort((m, n) => n - m) as [number, number]
  return (x + 0.05) / (y + 0.05)
}

// An https address with no credentials in it, at most 300 characters.
export function safeHttps(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length > 300 || /[\s"'<>\\`]/.test(value)) return undefined
  try {
    const url = new URL(value)
    return url.protocol === 'https:' && !url.username && !url.password && url.hostname ? url.href : undefined
  } catch {
    return undefined
  }
}

function unknownKeys(o: Record<string, unknown>, known: readonly string[], where: string, problems: string[]): void {
  for (const key of Object.keys(o)) if (!known.includes(key)) problems.push(`${where}${key} is not a brand field`)
}

function checkTheme(raw: unknown, problems: string[]): BrandTheme | undefined {
  if (raw === undefined) return undefined
  if (!isObject(raw)) return void problems.push('theme must be an object with light and dark')
  unknownKeys(raw, ['light', 'dark'], 'theme.', problems)
  const theme: BrandTheme = {}
  for (const sideName of ['light', 'dark'] as const) {
    const side = raw[sideName]
    if (side === undefined) continue
    if (!isObject(side)) {
      problems.push(`theme.${sideName} must be an object`)
      continue
    }
    unknownKeys(side, SIDE_KEYS, `theme.${sideName}.`, problems)
    const out: ThemeSide = {}
    for (const key of SIDE_KEYS) {
      const v = side[key]
      if (v === undefined) continue
      if (typeof v !== 'string' || !HEX.test(v)) problems.push(`theme.${sideName}.${key} must be a #rrggbb color`)
      else out[key] = v.toLowerCase()
    }
    for (const [fill, text] of [['accent', 'accentText'], ['button', 'buttonText']] as const) {
      if (!out[fill] !== !out[text]) problems.push(`theme.${sideName}.${fill} and theme.${sideName}.${text} go together`)
      else if (out[fill] && out[text] && contrast(out[fill]!, out[text]!) < MIN_CONTRAST[fill])
        problems.push(`theme.${sideName}.${text} on ${fill} reads at ${contrast(out[fill]!, out[text]!).toFixed(2)}:1, under ${MIN_CONTRAST[fill]}:1`)
    }
    theme[sideName] = out
  }
  return theme
}

// A path inside BRAND_DIR's `folder`, as the file names it: no way up, no absolute path, plain names.
function brandPath(value: unknown, folder: 'art' | 'legal', ext: RegExp, field: string, problems: string[]): string | undefined {
  if (typeof value !== 'string' || !new RegExp(`^${folder}/[A-Za-z0-9_-][A-Za-z0-9_.-]{0,80}$`).test(value) || value.includes('..') || !ext.test(value))
    return void problems.push(`${field} must be a file in ${folder}/ (${ext.source.replace(/[\\$()]/g, '').replace(/\|/g, ', ')})`)
  return value
}

// brand.json, checked field by field: anything unknown, misspelled or unsafe is a problem, and a
// server with problems doesn't start (src/server/brand.ts).
export function checkBrandFile(raw: unknown): { brand?: BrandFile; problems: string[] } {
  const problems: string[] = []
  if (!isObject(raw)) return { problems: ['brand.json must be a JSON object'] }
  unknownKeys(raw, ['name', 'shortName', 'theme', 'icon', 'support', 'legal'], '', problems)
  const name = displayNameProblem(raw['name'], 'name', 40)
  if (name) problems.push(name)
  if (raw['shortName'] !== undefined) {
    const short = displayNameProblem(raw['shortName'], 'shortName', 12)
    if (short) problems.push(short)
  }
  const theme = checkTheme(raw['theme'], problems)
  const icon = raw['icon'] === undefined ? undefined : brandPath(raw['icon'], 'art', /\.png$/, 'icon', problems)
  let support: BrandFile['support']
  if (raw['support'] !== undefined) {
    const s = raw['support']
    if (!isObject(s)) problems.push('support must be an object with url and/or email')
    else {
      unknownKeys(s, ['url', 'email'], 'support.', problems)
      support = {}
      if (s['url'] !== undefined) {
        const url = safeHttps(s['url'])
        if (url) support.url = url
        else problems.push('support.url must be an https address without a user or password')
      }
      if (s['email'] !== undefined) {
        if (typeof s['email'] === 'string' && s['email'].length <= 254 && EMAIL.test(s['email'])) support.email = s['email']
        else problems.push('support.email must be an e-mail address')
      }
    }
  }
  let legal: BrandFile['legal']
  if (raw['legal'] !== undefined) {
    const l = raw['legal']
    if (!isObject(l)) problems.push('legal must be an object of documents in legal/')
    else {
      unknownKeys(l, LEGAL_DOCS, 'legal.', problems)
      legal = {}
      for (const doc of LEGAL_DOCS) if (l[doc] !== undefined) legal[doc] = brandPath(l[doc], 'legal', /\.(md|txt)$/, `legal.${doc}`, problems)
    }
  }
  if (problems.length) return { problems }
  return {
    brand: {
      name: raw['name'] as string,
      ...(raw['shortName'] !== undefined ? { shortName: raw['shortName'] as string } : {}),
      ...(theme ? { theme } : {}),
      ...(icon ? { icon } : {}),
      ...(support ? { support } : {}),
      ...(legal ? { legal } : {})
    },
    problems
  }
}

// The product's own look: its name, its icon where the web build serves it, Tucano's native theme.
export function defaultBrand(product: ProductManifest = PRODUCT, icon: string | null = null): PublicBrand {
  return { name: product.displayName, shortName: product.shortName, custom: false, theme: {}, icon, support: {}, legal: {}, product: { name: product.displayName, basedOn: product.basedOn } }
}

const SERVED_ICON = /^\/brand\/icon\.png(?:\?v=[A-Za-z0-9_-]{1,64})?$/
const SERVED_LEGAL = /^\/brand\/legal\/(terms|privacy|vendors)$/

// A brand a page was handed (the server's copy in the page, or /brand.json), read with the same
// rules the server used: whatever doesn't pass leaves the product's defaults, never a mix with the
// brand shown before.
export function readPublicBrand(raw: unknown, product: ProductManifest = PRODUCT): PublicBrand {
  const fallback = defaultBrand(product)
  if (!isObject(raw)) return fallback
  if (displayNameProblem(raw['name'], 'name', 40) || displayNameProblem(raw['shortName'], 'shortName', 12)) return fallback
  const problems: string[] = []
  const theme = checkTheme(raw['theme'] ?? {}, problems) ?? {}
  if (problems.length) return fallback
  const icon = typeof raw['icon'] === 'string' && SERVED_ICON.test(raw['icon']) ? raw['icon'] : null
  const s = isObject(raw['support']) ? raw['support'] : {}
  const support: PublicBrand['support'] = {}
  const url = safeHttps(s['url'])
  if (url) support.url = url
  if (typeof s['email'] === 'string' && EMAIL.test(s['email'])) support.email = s['email']
  const l = isObject(raw['legal']) ? raw['legal'] : {}
  const legal: PublicBrand['legal'] = {}
  for (const doc of LEGAL_DOCS) if (typeof l[doc] === 'string' && SERVED_LEGAL.test(l[doc]) && l[doc].endsWith(`/${doc}`)) legal[doc] = l[doc]
  return { name: raw['name'] as string, shortName: raw['shortName'] as string, custom: raw['custom'] === true, theme, icon, support, legal, product: fallback.product }
}

// The CSS variables a side of the theme sets, for any surface: the app's (--accent, --primary)
// and the simple face's (--lv-go). Values are the checked #rrggbb colors, and the soft accent a
// tint made from them.
export const BRAND_VARS = ['--accent', '--accent-soft', '--accent-text', '--primary', '--primary-text', '--lv-go', '--lv-mark'] as const

const rgba = (hex: string, alpha: number): string => `rgba(${parseInt(hex.slice(1, 3), 16)}, ${parseInt(hex.slice(3, 5), 16)}, ${parseInt(hex.slice(5, 7), 16)}, ${alpha})`

export function brandVars(theme: BrandTheme, sideName: 'light' | 'dark'): Partial<Record<(typeof BRAND_VARS)[number], string>> {
  const side = theme[sideName]
  if (!side) return {}
  const out: Partial<Record<(typeof BRAND_VARS)[number], string>> = {}
  if (side.accent && HEX.test(side.accent) && side.accentText && HEX.test(side.accentText)) {
    out['--accent'] = side.accent
    out['--accent-soft'] = rgba(side.accent, sideName === 'light' ? 0.12 : 0.14)
    out['--accent-text'] = side.accentText
    out['--lv-go'] = side.accent
    out['--lv-mark'] = side.accent
  }
  if (side.button && HEX.test(side.button) && side.buttonText && HEX.test(side.buttonText)) {
    out['--primary'] = side.button
    out['--primary-text'] = side.buttonText
  }
  return out
}

const block = (selector: string, vars: Record<string, string>): string => {
  const body = Object.entries(vars)
    .map(([k, v]) => `${k}:${v}`)
    .join(';')
  return body ? `${selector}{${body}}` : ''
}

// The app's rules for a theme, over styles.css and leve.css on each side the brand sets. Written
// under html:root[data-brand], one step stronger than the native and the holiday rules, and on the
// same two triggers styles.css uses: the system's scheme unless the person picked one, or their pick.
// A side the brand leaves out keeps the native colors.
export function brandCss(theme: BrandTheme): string {
  const out: string[] = []
  for (const sideName of ['light', 'dark'] as const) {
    const vars = brandVars(theme, sideName)
    const { ['--lv-go']: go, ['--lv-mark']: mark, ...app } = vars
    const lv: Record<string, string> = go && mark ? { '--lv-go': go, '--lv-mark': mark } : {}
    const other = sideName === 'light' ? 'dark' : 'light'
    const auto = `html:root[data-brand]:not([data-theme='${other}'])`
    const picked = `html:root[data-brand][data-theme='${sideName}']`
    const rules = [block(auto, app), block(`${auto} .lv`, lv), go ? `${auto} .lv-btn--go{color:${vars['--accent-text']}!important}` : ''].join('')
    const pickedRules = [block(picked, app), block(`${picked} .lv`, lv), go ? `${picked} .lv-btn--go{color:${vars['--accent-text']}!important}` : ''].join('')
    if (rules) out.push(`@media (prefers-color-scheme: ${sideName}){${rules}}`, pickedRules)
  }
  return out.join('\n')
}

// The plain pages the server makes before anyone signs in (invite, pairing, errors): their button
// and accent, light and dark, from the same checked colors.
export function brandPageCss(theme: BrandTheme): string {
  const out: string[] = []
  for (const sideName of ['light', 'dark'] as const) {
    const side = theme[sideName]
    if (!side) continue
    const rules =
      (side.button ? `button{background:${side.button};color:${side.buttonText}}` : '') +
      (side.accent ? `:root{--go:${side.accent}}.wrap button{background:${side.accent};color:${side.accentText}}` : '')
    if (rules) out.push(`@media (prefers-color-scheme: ${sideName}){${rules}}`)
  }
  return out.join('')
}
