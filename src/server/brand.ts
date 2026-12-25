// The brand this server shows: the product's defaults (config/product.json) with the fields its
// company sets in BRAND_DIR over them, read once when the server starts.
//
//   BRAND_DIR/brand.json      name, shortName, theme (light/dark accent and button), icon, support, legal
//   BRAND_DIR/art/<icon>.png  the icon: a square PNG, 192 to 1024 px, up to 256 KB
//   BRAND_DIR/legal/<doc>.md  terms, privacy, vendors: the company's own text, served as plain text
//
// A brand.json with anything unknown, unsafe or missing stops the server with every problem listed:
// a server never shows half a brand, or another company's. Files must be plain files inside BRAND_DIR
// (no links, nothing that resolves outside it). What anyone may read (the name, the colors, the icon,
// the documents) is served before sign-in, so an invite and the pairing pages can show it.
import { createHash } from 'node:crypto'
import { existsSync, lstatSync, readFileSync, realpathSync, statSync } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { isAbsolute, join, sep } from 'node:path'
import { brandCss, brandPageCss, checkBrandFile, defaultBrand, LEGAL_DOCS, type LegalDoc, type PublicBrand } from '../shared/brand'
import { parseProduct, PRODUCT, publicIconName, type ProductManifest } from '../shared/product'
import { BASE_HEADERS } from './guard'

export class BrandError extends Error {
  constructor(readonly problems: string[]) {
    super(`the brand in BRAND_DIR was refused: ${problems.join('; ')}`)
  }
}

const MAX_BRAND_JSON = 16 * 1024
const MAX_ICON = 256 * 1024
const MAX_LEGAL = 64 * 1024

interface Icon {
  body: Buffer
  size: number
  etag: string
}

export interface ServerBrand {
  public: PublicBrand
  // styles.css's variables for this brand (src/shared/brand.ts brandCss), '' for the native theme.
  appCss: string
  page: PageBrand
  icon?: Icon
  legal: ReadonlyMap<LegalDoc, Buffer>
  // The folder this server answers in (src/shared/base-path.ts); the root when unset.
  base?: string
}

// What a page made by the server (invite, pairing, errors) takes of the brand.
export interface PageBrand {
  name: string
  css: string
  icon?: string
}

export const DEFAULT_PAGE_BRAND: PageBrand = { name: PRODUCT.displayName, css: '' }

const escape = (t: string): string => t.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!)

// The head of a server-made page: its icon (inline: those pages load nothing) and the brand's colors.
export const pageHead = (b: PageBrand): string => (b.icon ? `<link rel="icon" href="${b.icon}"><style>${MARK_STYLE}</style>` : '') + (b.css ? `<style>${b.css}</style>` : '')

// The brand's icon on a light plate, in light and dark alike: a dark logo stays visible on the dark
// page and the invite's dark panel, a light one keeps its edge.
const MARK_STYLE =
  '.brand-mark{display:block;box-sizing:border-box;width:56px;height:56px;margin:0 0 16px;padding:6px;border-radius:14px;background:#fff;object-fit:contain;box-shadow:0 0 0 1px rgba(0,0,0,.12)}' +
  '.mark.brand{box-sizing:border-box;padding:6px;background:#fff;object-fit:contain}'

// The icon at the top of a page's body (pairing, no access).
export const pageMark = (b: PageBrand): string => (b.icon ? `<img class="brand-mark" src="${b.icon}" alt="" width="56" height="56">` : '')

// The manifest this build ships with: config/product.json beside it when there (a renamed build
// reads its own), else the copy bundled at build time.
export function productAt(root: string): ProductManifest {
  const file = join(root, 'config', 'product.json')
  return existsSync(file) ? parseProduct(JSON.parse(readFileSync(file, 'utf8'))) : PRODUCT
}

// A square PNG's side, or a problem.
function pngSide(body: Buffer): number | string {
  const signature = '89504e470d0a1a0a'
  if (body.length < 24 || body.subarray(0, 8).toString('hex') !== signature || body.subarray(12, 16).toString('latin1') !== 'IHDR') return 'is not a PNG'
  const [w, h] = [body.readUInt32BE(16), body.readUInt32BE(20)]
  if (w !== h) return `is ${w}×${h}, not square`
  if (w < 192 || w > 1024) return `is ${w} px, outside 192 to 1024`
  return w
}

// A file of BRAND_DIR, read only when it is a plain file that really is inside it.
function brandFile(root: string, rel: string, max: number, field: string, problems: string[]): Buffer | undefined {
  const path = join(root, rel)
  let st
  try {
    st = lstatSync(path)
  } catch {
    return void problems.push(`${field}: ${rel} is not in BRAND_DIR`)
  }
  if (st.isSymbolicLink() || !st.isFile()) return void problems.push(`${field}: ${rel} must be a plain file, not a link or a folder`)
  if (!realpathSync(path).startsWith(root + sep)) return void problems.push(`${field}: ${rel} resolves outside BRAND_DIR`)
  if (st.size > max) return void problems.push(`${field}: ${rel} is over ${max / 1024} KB`)
  return readFileSync(path)
}

const iconOf = (body: Buffer, size: number): Icon => ({ body, size, etag: createHash('sha256').update(body).digest('base64url').slice(0, 16) })

// The brand of this server: the product's alone without BRAND_DIR, else the company's fields over it.
// Throws BrandError with every problem found.
export function loadServerBrand(o: { brandDir?: string | undefined; product?: ProductManifest; pageDir: string }): ServerBrand {
  const product = o.product ?? PRODUCT
  // The product's icon, where the web build serves it.
  const productIconFile = join(o.pageDir, publicIconName(product.icons.web))
  const productIconBody = existsSync(productIconFile) ? readFileSync(productIconFile) : undefined
  const productSide = productIconBody ? pngSideOrNone(productIconBody) : undefined
  const productIcon = productIconBody && productSide ? iconOf(productIconBody, productSide) : undefined
  if (!o.brandDir) return assemble(defaultBrand(product), productIcon, new Map())

  const problems: string[] = []
  if (!isAbsolute(o.brandDir)) throw new BrandError(['BRAND_DIR must be an absolute path'])
  let root: string
  try {
    root = realpathSync(o.brandDir)
    if (!statSync(root).isDirectory()) throw new Error()
  } catch {
    throw new BrandError(['BRAND_DIR is not a folder'])
  }
  const json = brandFile(root, 'brand.json', MAX_BRAND_JSON, 'brand.json', problems)
  if (!json) throw new BrandError(problems)
  let raw: unknown
  try {
    raw = JSON.parse(json.toString('utf8'))
  } catch {
    throw new BrandError(['brand.json is not valid JSON'])
  }
  const checked = checkBrandFile(raw)
  if (!checked.brand) throw new BrandError(checked.problems)
  const file = checked.brand

  let icon = productIcon
  if (file.icon) {
    const body = brandFile(root, file.icon, MAX_ICON, 'icon', problems)
    const side = body ? pngSide(body) : undefined
    if (typeof side === 'string') problems.push(`icon: ${file.icon} ${side}`)
    else if (body && side) icon = iconOf(body, side)
  }
  const legal = new Map<LegalDoc, Buffer>()
  for (const doc of LEGAL_DOCS) {
    const rel = file.legal?.[doc]
    if (!rel) continue
    const body = brandFile(root, rel, MAX_LEGAL, `legal.${doc}`, problems)
    if (!body) continue
    try {
      const text = new TextDecoder('utf-8', { fatal: true }).decode(body)
      if (text.includes('\u0000')) throw new Error()
      legal.set(doc, body)
    } catch {
      problems.push(`legal.${doc}: ${rel} is not UTF-8 text`)
    }
  }
  if (problems.length) throw new BrandError(problems)

  const pub: PublicBrand = {
    ...defaultBrand(product),
    name: file.name,
    shortName: file.shortName ?? (file.name.length <= 12 ? file.name : product.shortName),
    custom: true,
    theme: file.theme ?? {},
    support: { ...file.support },
    legal: Object.fromEntries([...legal.keys()].map((doc) => [doc, `/brand/legal/${doc}`]))
  }
  return assemble(pub, icon, legal)
}

function pngSideOrNone(body: Buffer): number | undefined {
  const side = pngSide(body)
  if (typeof side === 'number') return side
  // The product's own icon may be smaller than a company's must be (an apple-touch-icon is 180 px).
  return body.length >= 24 && body.subarray(12, 16).toString('latin1') === 'IHDR' && body.readUInt32BE(16) === body.readUInt32BE(20) ? body.readUInt32BE(16) : undefined
}

function assemble(pub: PublicBrand, icon: Icon | undefined, legal: Map<LegalDoc, Buffer>): ServerBrand {
  const withIcon: PublicBrand = { ...pub, icon: icon ? `/brand/icon.png?v=${icon.etag}` : null }
  const inlineIcon = icon && icon.body.length <= MAX_ICON ? `data:image/png;base64,${icon.body.toString('base64')}` : undefined
  return {
    public: withIcon,
    appCss: brandCss(pub.theme),
    page: { name: pub.name, css: brandPageCss(pub.theme), ...(inlineIcon ? { icon: inlineIcon } : {}) },
    ...(icon ? { icon } : {}),
    legal
  }
}

// The same brand for a server that answers in a folder: the addresses a page reads start with it.
export function brandAt(b: ServerBrand, base: string): ServerBrand & { base: string } {
  const at = (path: string): string => base + path.slice(1)
  const legal = Object.fromEntries(Object.entries(b.public.legal).map(([doc, path]) => [doc, at(path)]))
  return { ...b, base, public: { ...b.public, icon: b.public.icon === null ? null : at(b.public.icon), legal } }
}

// The brand's data inside the app's page, for the app to read before it draws (src/renderer/src/brand.ts):
// JSON in a script the browser never runs, with nothing that could close the tag.
export const brandData = (b: ServerBrand): string =>
  JSON.stringify(b.public).replace(/</g, '\\u003c').replace(/>/g, '\\u003e').replace(/&/g, '\\u0026').replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029')

// The app's page as this server serves it: the brand's name on the tab, its icon, its web manifest,
// its colors before the first frame and its data for the app.
export function brandIndex(html: string, b: ServerBrand): string {
  const icon = b.public.custom && b.public.icon ? b.public.icon : undefined
  let out = html.replace(/<title>[^<]*<\/title>/, `<title>${escape(b.public.name)}</title>`)
  // The product's own address stays beside it, for the app to go back to (src/renderer/src/brand.ts).
  if (icon) out = out.replace(/(<link rel="(?:icon|apple-touch-icon)"[^>]*?)href="([^"]*)"/g, `$1href="${icon}" data-product-href="$2"`)
  if (b.appCss) out = out.replace(/<html([^>]*)>/, '<html$1 data-brand>')
  const head =
    `<link rel="manifest" href="${b.base ?? '/'}manifest.webmanifest" />` +
    `<style id="brand-theme">${b.appCss}</style>` +
    `<script type="application/json" id="brand-data">${brandData(b)}</script>`
  return out.replace('</head>', `${head}\n  </head>`)
}

export function webManifest(b: ServerBrand): string {
  const light = b.public.theme.light
  const base = b.base ?? '/'
  return JSON.stringify({
    id: base,
    name: b.public.name,
    short_name: b.public.shortName,
    start_url: base,
    scope: base,
    display: 'standalone',
    ...(light?.accent ? { theme_color: light.accent } : {}),
    icons: b.icon && b.public.icon ? [{ src: b.public.icon, sizes: `${b.icon.size}x${b.icon.size}`, type: 'image/png', purpose: 'any' }] : []
  })
}

const LEGAL_PATH = /^\/brand\/legal\/(terms|privacy|vendors)$/

// The brand's public addresses, answered before sign-in. False: not one of them.
export function serveBrand(b: ServerBrand, req: IncomingMessage, res: ServerResponse, url: URL): boolean {
  const path = url.pathname
  if (path !== '/brand.json' && path !== '/brand.css' && path !== '/manifest.webmanifest' && !path.startsWith('/brand/')) return false
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405, { ...BASE_HEADERS, allow: 'GET, HEAD' }).end()
    return true
  }
  const send = (type: string, body: string | Buffer, extra: Record<string, string> = {}): void =>
    void res.writeHead(200, { ...BASE_HEADERS, 'content-type': type, 'cache-control': 'no-cache', ...extra }).end(req.method === 'HEAD' ? undefined : body)
  if (path === '/brand.json') send('application/json; charset=utf-8', JSON.stringify(b.public))
  else if (path === '/brand.css') send('text/css; charset=utf-8', b.appCss)
  else if (path === '/manifest.webmanifest') send('application/manifest+json; charset=utf-8', webManifest(b))
  else if (path === '/brand/icon.png' && b.icon) {
    const etag = `"${b.icon.etag}"`
    if (req.headers['if-none-match'] === etag) res.writeHead(304, { ...BASE_HEADERS, etag, 'cache-control': 'no-cache' }).end()
    else send('image/png', b.icon.body, { etag })
  } else {
    const doc = LEGAL_PATH.exec(path)?.[1] as LegalDoc | undefined
    const text = doc ? b.legal.get(doc) : undefined
    if (text) send('text/plain; charset=utf-8', text, { 'content-security-policy': "sandbox; default-src 'none'" })
    else res.writeHead(404, BASE_HEADERS).end('not found')
  }
  return true
}
