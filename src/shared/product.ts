// The product's own manifest (config/product.json): the name people see when no server says
// otherwise, its icons and the project it builds on. Renaming the product is one edit there.
// Nothing technical comes from here: the app's id, its data folder, its keychain entry and its link
// scheme are config/identity.json's (identity.ts), and with the cookie and the update channel they
// stay as they are whatever the name says.
import manifest from '../../config/product.json' with { type: 'json' }
import { safeOrigin } from './server-address'

export interface ProductManifest {
  displayName: string
  shortName: string
  // The server the desktop app opens on (https://popos.example.com); empty, and the app asks for one. A build for
  // one company sets it here or with POPOS_SERVER (docs/desktop-client.md).
  server: string
  // Paths from the repository's root. `web` and `favicon` live in src/renderer/public, so the web
  // build carries them under their own file name.
  icons: { app: string; web: string; favicon: string }
  basedOn: { name: string; license: string; url: string }
}

export class ProductManifestError extends Error {
  constructor(readonly problems: string[]) {
    super(`config/product.json: ${problems.join('; ')}`)
  }
}

// A name a person reads: letters, digits, spaces and plain punctuation, nothing that draws markup,
// changes a line's direction or hides itself.
export const DISPLAY_NAME = /^[\p{L}\p{N}][\p{L}\p{M}\p{N} .,&'’()+!·_-]*$/u

export function displayNameProblem(value: unknown, field: string, max: number): string | undefined {
  if (typeof value !== 'string') return `${field} must be text`
  if (value !== value.trim()) return `${field} has spaces at its ends`
  if (!value) return `${field} is empty`
  if ([...value].length > max) return `${field} is longer than ${max} characters`
  if (!DISPLAY_NAME.test(value)) return `${field} has characters outside letters, digits, spaces and . , & ' ( ) + ! · _ -`
  return undefined
}

const PUBLIC_ICON = /^src\/renderer\/public\/[a-z0-9-]+\.png$/
const ICON = /^[a-z0-9_./-]+\.(png|icns)$/

export function parseProduct(raw: unknown): ProductManifest {
  const problems: string[] = []
  const o = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
  const known = new Set(['displayName', 'shortName', 'server', 'icons', 'basedOn'])
  for (const key of Object.keys(o)) if (!known.has(key)) problems.push(`${key} is not a field of the product manifest`)
  const name = displayNameProblem(o['displayName'], 'displayName', 40)
  if (name) problems.push(name)
  const short = displayNameProblem(o['shortName'], 'shortName', 12)
  if (short) problems.push(short)
  const { server = '' } = o
  const isAddress = typeof server === 'string' && (server === '' || safeOrigin(server) === server)
  if (!isAddress) {
    problems.push('server must be empty or an address like https://popos.example.com, with nothing after it')
  }
  const icons = (o['icons'] ?? {}) as Record<string, unknown>
  for (const key of ['app', 'web', 'favicon'] as const) {
    const path = icons[key]
    if (typeof path !== 'string' || !ICON.test(path) || path.includes('..')) problems.push(`icons.${key} must be a .png or .icns path in the repository`)
    else if (key !== 'app' && !PUBLIC_ICON.test(path)) problems.push(`icons.${key} must be a .png in src/renderer/public`)
  }
  const based = (o['basedOn'] ?? {}) as Record<string, unknown>
  if (typeof based['name'] !== 'string' || !based['name'] || typeof based['license'] !== 'string' || !based['license'] || typeof based['url'] !== 'string' || !/^https:\/\/[^\s"<>]+$/.test(based['url']))
    problems.push('basedOn needs the name, license and https address of the project this builds on')
  if (problems.length) throw new ProductManifestError(problems)
  return {
    displayName: o['displayName'] as string,
    shortName: o['shortName'] as string,
    server: typeof server === 'string' ? server : '',
    icons: { app: icons['app'] as string, web: icons['web'] as string, favicon: icons['favicon'] as string },
    basedOn: { name: based['name'] as string, license: based['license'] as string, url: based['url'] as string }
  }
}

export const PRODUCT: ProductManifest = parseProduct(manifest)

// The file name a public icon is served under by the web build (src/renderer/public/x.png → x.png).
export const publicIconName = (path: string): string => path.slice(path.lastIndexOf('/') + 1)
