// A server's brand (docs/adr/0003-marca-e-identidade.md, docs/branding.md): the product's defaults
// from config/product.json, a company's fields from BRAND_DIR over them, nothing unsafe let through,
// and two brands that never mix. Every name and brand here is made up.
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { deflateSync } from 'node:zlib'
import { parseHTML } from 'linkedom'
import { describe, expect, it } from 'vitest'
import product from '../config/product.json' with { type: 'json' }
import { brandCss, brandPageCss, brandVars, checkBrandFile, contrast, defaultBrand, readableOn, readPublicBrand, SURFACES, TEXT_CONTRAST } from '../src/shared/brand'
import { SKINS } from '../src/shared/skins'
import { IDENTITY } from '../src/shared/identity'
import { parseProduct, PRODUCT } from '../src/shared/product'
import { brandIndex, BrandError, loadServerBrand, serveBrand, webManifest, type ServerBrand } from '../src/server/brand'
import { invitePage, NO_ACCESS_PAGE, noAccessPage } from '../src/server/people'
import { pairPage, usedPage } from '../src/server/pair-http'
import { inLang, L } from '../src/shared/lang'

// A real PNG of `side` px, one color.
function png(side: number, level?: number): Buffer {
  const crcTable = Array.from({ length: 256 }, (_, n) => {
    let c = n
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    return c >>> 0
  })
  const crc = (b: Buffer): number => {
    let c = 0xffffffff
    for (const x of b) c = crcTable[(c ^ x) & 0xff]! ^ (c >>> 8)
    return (c ^ 0xffffffff) >>> 0
  }
  const chunk = (type: string, data: Buffer): Buffer => {
    const len = Buffer.alloc(4)
    len.writeUInt32BE(data.length)
    const body = Buffer.concat([Buffer.from(type, 'latin1'), data])
    const sum = Buffer.alloc(4)
    sum.writeUInt32BE(crc(body))
    return Buffer.concat([len, body, sum])
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(side, 0)
  ihdr.writeUInt32BE(side, 4)
  ihdr[8] = 8
  ihdr[9] = 2
  const row = Buffer.concat([Buffer.from([0]), Buffer.alloc(side * 3, 0x33)])
  return Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(Buffer.concat(Array.from({ length: side }, () => row)), { level })), chunk('IEND', Buffer.alloc(0))])
}

const ACME = {
  name: 'Acme Works',
  shortName: 'Acme',
  theme: {
    light: { accent: '#1f5fbf', accentText: '#ffffff', button: '#0b1f3a', buttonText: '#ffffff' },
    dark: { accent: '#7fb2ff', accentText: '#0b1320', button: '#e6edf3', buttonText: '#0b1320' }
  },
  icon: 'art/icon.png',
  support: { url: 'https://help.acme.example/', email: 'help@acme.example' },
  legal: { terms: 'legal/terms.md', privacy: 'legal/privacy.md' }
}
const GLOBEX = {
  name: 'Globex Lab',
  theme: { light: { accent: '#0f7b4f', accentText: '#ffffff' } },
  support: { url: 'https://support.globex.example/' }
}

function brandDir(brand: unknown, files: Record<string, Buffer | string> = {}): string {
  const dir = mkdtempSync(join(tmpdir(), 'brand-'))
  mkdirSync(join(dir, 'art'))
  mkdirSync(join(dir, 'legal'))
  writeFileSync(join(dir, 'brand.json'), typeof brand === 'string' ? brand : JSON.stringify(brand))
  for (const [name, body] of Object.entries(files)) writeFileSync(join(dir, name), body)
  return dir
}
const acmeDir = (): string => brandDir(ACME, { 'art/icon.png': png(256), 'legal/terms.md': '# Acme terms\nPlaceholder text.', 'legal/privacy.md': 'Acme privacy placeholder.' })
const pageDir = (): string => {
  const dir = mkdtempSync(join(tmpdir(), 'page-'))
  writeFileSync(join(dir, 'apple-touch-icon.png'), png(200))
  return dir
}

const INDEX = '<!doctype html>\n<html lang="pt-BR">\n  <head>\n    <link rel="icon" type="image/png" href="./favicon.png" />\n    <link rel="apple-touch-icon" href="./apple-touch-icon.png" />\n    <title>PopOS</title>\n  </head>\n  <body><div id="root"></div></body>\n</html>'

// One request to serveBrand, as the server makes it.
function get(b: ServerBrand, path: string, method = 'GET'): { handled: boolean; status: number; headers: Record<string, string>; body: string } {
  let status = 0
  let headers: Record<string, string> = {}
  let body = ''
  const res = {
    writeHead(s: number, h: Record<string, string>) {
      status = s
      headers = h
      return res
    },
    end(b?: string | Buffer) {
      body = b === undefined ? '' : String(b)
    }
  }
  const handled = serveBrand(b, { method, headers: {} } as never, res as never, new URL(path, 'http://x'))
  return { handled, status, headers, body }
}

describe('the product manifest (config/product.json)', () => {
  it('is the one place the default name and icons come from', () => {
    expect(PRODUCT.displayName).toBe(product.displayName)
    expect(PRODUCT.displayName).toBe('PopOS')
    expect(defaultBrand().name).toBe('PopOS')
    expect(PRODUCT.basedOn).toEqual({ name: 'Tucano', license: 'Apache-2.0', url: 'https://github.com/eduwxyz/tucano' })
  })

  it('is not where the desktop app gets what the system knows it by: that is config/identity.json, pinned here', () => {
    // An installed app loses its servers when any of these changes: the first is its keychain and data folder.
    expect(IDENTITY).toEqual({ appId: 'br.com.popcode.popos.desktop', name: 'PopOS', executable: 'popos', scheme: 'popos' })
  })

  it('refuses a manifest with a broken name, an unknown field or an icon outside the web build', () => {
    expect(() => parseProduct({ ...product, displayName: '<b>X</b>' })).toThrow(/displayName/)
    expect(() => parseProduct({ ...product, appId: 'x' })).toThrow(/appId is not a field/)
    expect(() => parseProduct({ ...product, icons: { ...product.icons, web: '../secret.png' } })).toThrow(/icons.web/)
  })
})

describe("the packages' configuration", () => {
  it('takes the names people read from the product manifest and its own identity, never Tucano\'s, as electron-builder reads it', async () => {
    const { createRequire } = await import('node:module')
    const require = createRequire(import.meta.url)
    const { getConfig, validateConfiguration } = require('app-builder-lib/out/util/config/config.js') as {
      getConfig: (dir: string, path: null, options: null) => Promise<Record<string, any>>
      validateConfiguration: (config: unknown, logger: unknown) => Promise<void>
    }
    const { DebugLogger } = require('builder-util') as { DebugLogger: new (on: boolean) => unknown }
    const config = await getConfig(join(import.meta.dirname, '..'), null, null)
    await validateConfiguration(config, new DebugLogger(false))
    expect(config['mac'].extendInfo).toMatchObject({ CFBundleDisplayName: PRODUCT.displayName, NSMicrophoneUsageDescription: expect.stringMatching(new RegExp(`^${PRODUCT.displayName} listens`)) })
    expect(config['linux'].desktop).toEqual({ entry: { Name: PRODUCT.displayName } })
    // What an update installs over, and what keeps it off a Tucano on the same computer.
    const { files: _files, extraResources: _resources, ...words } = config
    expect(words).toMatchObject({
      productName: 'PopOS',
      appId: 'br.com.popcode.popos.desktop',
      linux: { executableName: 'popos' },
      nsis: { shortcutName: 'PopOS' },
      win: { artifactName: 'popos-win-${arch}.${ext}' },
      extraMetadata: { name: 'popos', productName: 'PopOS', desktopName: 'popos.desktop' },
      protocols: [{ name: PRODUCT.displayName, schemes: ['popos'] }],
      publish: [{ provider: 'generic', url: 'https://updates.invalid' }]
    })
    expect(JSON.stringify(words)).not.toMatch(/tucano/iu)
  }, 30_000)
})

describe('brand.json', () => {
  it('takes a full brand', () => {
    const { brand, problems } = checkBrandFile(ACME)
    expect(problems).toEqual([])
    expect(brand?.name).toBe('Acme Works')
    expect(brand?.theme?.dark?.accent).toBe('#7fb2ff')
  })

  it('refuses unknown fields, markup in names, unsafe links, colors that are not #rrggbb and unreadable pairs', () => {
    const { problems } = checkBrandFile({
      name: 'Acme <script>',
      appId: 'com.acme',
      theme: { light: { accent: 'red;}body{display:none', accentText: '#fff' }, dark: { button: '#777777', buttonText: '#888888' } },
      support: { url: 'javascript:alert(1)', email: 'x' },
      icon: '../../etc/passwd.png',
      legal: { terms: '/etc/hosts.md', cookies: 'legal/c.md' }
    })
    expect(problems).toEqual(
      expect.arrayContaining([
        'appId is not a brand field',
        expect.stringMatching(/^name has characters/),
        'theme.light.accent must be a #rrggbb color',
        'theme.light.accentText must be a #rrggbb color',
        expect.stringMatching(/^theme.dark.buttonText on button reads at/),
        'support.url must be an https address without a user or password',
        'support.email must be an e-mail address',
        expect.stringMatching(/^icon must be a file in art\//),
        expect.stringMatching(/^legal.terms must be a file in legal\//),
        'legal.cookies is not a brand field'
      ])
    )
    expect(checkBrandFile({ name: 'Acme', support: { url: 'http://help.acme.example' } }).problems).toEqual(['support.url must be an https address without a user or password'])
    expect(checkBrandFile({ name: 'Acme', support: { url: 'https://user:pw@help.acme.example' } }).problems).toHaveLength(1)
    expect(checkBrandFile({ name: 'Acme', theme: { light: { accent: '#1f5fbf' } } }).problems).toEqual(['theme.light.accent and theme.light.accentText go together'])
    expect(checkBrandFile({ name: 'Ac\u202eme' }).problems).toHaveLength(1)
    expect(checkBrandFile({ __proto__: { name: 'x' }, name: 'Acme' }).problems).toEqual([])
    expect(checkBrandFile(JSON.parse('{"name":"Acme","__proto__":{"polluted":1}}')).problems).toEqual(['__proto__ is not a brand field'])
  })

  // The part of each rule that lets a look the person picked keep its own colors.
  const plain = ":not([data-skin]:not([data-skin='papel'],[data-skin='desktop']))"

  it('dresses the plain look, and leaves a look the person picked in its own colors', () => {
    const [root] = /html:root\[data-brand\]\S*\[data-theme='light'\](?=,)/u.exec(brandCss(checkBrandFile(ACME).brand!.theme!))!
    const dressed = (skin: string): boolean => parseHTML(`<html data-brand data-theme="light" ${skin}></html>`).document.documentElement.matches(root)
    expect(['', 'data-skin="papel"', 'data-skin="desktop"'].map(dressed)).toStrictEqual([true, true, true])
    expect(SKINS.filter((skin) => skin !== 'papel').filter((skin) => dressed(`data-skin="${skin}"`))).toStrictEqual([])
  })

  it('makes CSS only from the checked colors', () => {
    const css = brandCss(checkBrandFile(ACME).brand!.theme!)
    expect(css).toContain(`@media (prefers-color-scheme: light){html:root[data-brand]${plain}:not([data-theme='dark']),html:root[data-brand]${plain}:not([data-theme='dark']) .conversation .ask{--accent:#1f5fbf;`)
    expect(css).toContain(
      `html:root[data-brand]${plain}[data-theme='dark'],html:root[data-brand]${plain}[data-theme='dark'] .conversation .ask{--accent:#7fb2ff;--accent-soft:rgba(127, 178, 255, 0.14);--accent-text:#0b1320;--notice:#7fb2ff;--on-notice:#0b1320;--toast-ink:#7fb2ff;--link-ink:#7fb2ff;--primary:#e6edf3;--primary-text:#0b1320}`
    )
    expect(css).toContain('.lv{--lv-go:#1f5fbf;--lv-mark:#1f5fbf;--lv-link:#1f5fbf}')
    expect(brandCss({})).toBe('')
    // A side left out keeps the native colors.
    expect(brandCss(checkBrandFile(GLOBEX).brand!.theme!)).not.toContain('prefers-color-scheme: dark')
    expect(contrast('#ffffff', '#000000')).toBeCloseTo(21)
  })

  it("keeps every text color it derives from the accent readable on the surfaces it sits on, light and dark", () => {
    // A pale yellow on the light side and a deep navy on the dark side: neither reads as text as it is.
    const theme = checkBrandFile({ name: 'Acme', theme: { light: { accent: '#ffd400', accentText: '#1d1a16' }, dark: { accent: '#16306b', accentText: '#ffffff' } } }).brand!.theme!
    for (const side of ['light', 'dark'] as const) {
      const vars = brandVars(theme, side)
      for (const bg of SURFACES[side].app) expect(contrast(vars['--toast-ink']!, bg), `toast on ${bg}`).toBeGreaterThanOrEqual(TEXT_CONTRAST)
      for (const bg of SURFACES[side].app) expect(contrast(vars['--link-ink']!, bg), `app link on ${bg}`).toBeGreaterThanOrEqual(TEXT_CONTRAST)
      // The message bubble and the same bubble under a hovered wiki link's translucent fill.
      const bubble = side === 'light' ? ['#f1ece4', '#f3e9c9'] : ['#2a2724', '#27282e']
      for (const bg of bubble) expect(contrast(vars['--link-ink']!, bg), `link in message on ${bg}`).toBeGreaterThanOrEqual(TEXT_CONTRAST)
      for (const bg of SURFACES[side].leve) expect(contrast(vars['--lv-link']!, bg), `link on ${bg}`).toBeGreaterThanOrEqual(TEXT_CONTRAST)
      // The fill keeps the company's color: only the text made from it moves.
      expect(vars['--accent']).toBe(theme[side]!.accent)
    }
    const page = brandPageCss(theme)
    for (const [side, bgs] of [['light', SURFACES.light.page], ['dark', SURFACES.dark.page]] as const) {
      const block = new RegExp(`prefers-color-scheme: ${side}\\)\\{[^@]*--go-ink:(#[0-9a-f]{6});--panel-glow:(#[0-9a-f]{6})`).exec(page)!
      for (const bg of bgs) expect(contrast(block[1]!, bg), `invite link on ${bg}`).toBeGreaterThanOrEqual(TEXT_CONTRAST)
      expect(contrast(block[2]!, '#f7f3ec'), 'panel text over the glow').toBeGreaterThanOrEqual(TEXT_CONTRAST)
    }
    // A color that already reads stays as the company chose it.
    expect(readableOn('#1f5fbf', SURFACES.light.leve, '#000000')).toBe('#1f5fbf')
  })

  it('keeps the brand on the question card at Christmas, and in Leve on links and the main button', () => {
    const css = brandCss(checkBrandFile(ACME).brand!.theme!)
    for (const root of [":not([data-theme='dark'])", "[data-theme='light']", ":not([data-theme='light'])", "[data-theme='dark']"].map((side) => `html:root[data-brand]${plain}${side}`)) {
      expect(css).toContain(`${root} .conversation .ask{`)
      expect(css).toContain(`${root} .lv{`)
      expect(css).toContain(`${root} .lv-btn--go{color:`)
    }
  })
})

describe('a server with BRAND_DIR', () => {
  it('without one, shows the product with its own icon and the native theme', () => {
    const b = loadServerBrand({ pageDir: pageDir() })
    expect(b.public).toMatchObject({ name: 'PopOS', custom: false, theme: {}, legal: {}, support: {} })
    expect(b.public.icon).toMatch(/^\/brand\/icon\.png\?v=/)
    expect(b.appCss).toBe('')
  })

  it('serves the company name, colors, icon, support and documents, and its web manifest', () => {
    const b = loadServerBrand({ brandDir: acmeDir(), pageDir: pageDir() })
    expect(b.public).toMatchObject({ name: 'Acme Works', shortName: 'Acme', custom: true, support: { url: 'https://help.acme.example/', email: 'help@acme.example' }, legal: { terms: '/brand/legal/terms', privacy: '/brand/legal/privacy' } })
    expect(b.public.product).toEqual({ name: 'PopOS', basedOn: PRODUCT.basedOn })
    const json = get(b, '/brand.json')
    expect(json.status).toBe(200)
    expect(JSON.parse(json.body).name).toBe('Acme Works')
    const icon = get(b, '/brand/icon.png')
    expect([icon.status, icon.headers['content-type']]).toEqual([200, 'image/png'])
    const terms = get(b, '/brand/legal/terms')
    expect(terms.body).toContain('Acme terms')
    expect(terms.headers['content-type']).toBe('text/plain; charset=utf-8')
    expect(terms.headers['content-security-policy']).toContain('sandbox')
    expect(get(b, '/brand/legal/vendors').status).toBe(404)
    expect(get(b, '/brand.json', 'POST').status).toBe(405)
    expect(get(b, '/rpc').handled).toBe(false)
    const manifest = JSON.parse(webManifest(b))
    expect(manifest).toMatchObject({ name: 'Acme Works', short_name: 'Acme', start_url: '/', theme_color: '#1f5fbf', icons: [{ sizes: '256x256', type: 'image/png' }] })
  })

  it('refuses a brand with problems, and lists them all', () => {
    const bad = (brand: unknown, files: Record<string, Buffer | string> = {}): string[] => {
      try {
        loadServerBrand({ brandDir: brandDir(brand, files), pageDir: pageDir() })
      } catch (e) {
        if (e instanceof BrandError) return e.problems
        throw e
      }
      return []
    }
    expect(bad('{not json')).toEqual(['brand.json is not valid JSON'])
    expect(bad({ name: 'Acme', icon: 'art/icon.png' })).toEqual(['icon: art/icon.png is not in BRAND_DIR'])
    expect(bad({ name: 'Acme', icon: 'art/icon.png' }, { 'art/icon.png': png(100) })).toEqual(['icon: art/icon.png is 100 px, outside 192 to 1024'])
    expect(bad({ name: 'Acme', icon: 'art/icon.png' }, { 'art/icon.png': '<svg onload=alert(1)>' })).toEqual(['icon: art/icon.png is not a PNG'])
    expect(bad({ name: 'Acme', legal: { terms: 'legal/terms.md' } }, { 'legal/terms.md': Buffer.from([0xff, 0xfe, 0x00]) })).toEqual(['legal.terms: legal/terms.md is not UTF-8 text'])
    expect(() => loadServerBrand({ brandDir: 'relative/brand', pageDir: pageDir() })).toThrow(BrandError)
  })

  it('refuses a file that is a link, even one to another brand', () => {
    const other = acmeDir()
    const dir = brandDir({ name: 'Globex Lab', icon: 'art/icon.png', legal: { terms: 'legal/terms.md' } })
    symlinkSync(join(other, 'art', 'icon.png'), join(dir, 'art', 'icon.png'))
    writeFileSync(join(dir, 'legal', 'terms.md'), 'ok')
    expect(() => loadServerBrand({ brandDir: dir, pageDir: pageDir() })).toThrow(/icon: art\/icon.png must be a plain file/)
    const viaFolder = brandDir({ name: 'Globex Lab', legal: { terms: 'legal/terms.md' } })
    const outside = mkdtempSync(join(tmpdir(), 'outside-'))
    writeFileSync(join(outside, 'terms.md'), 'Acme terms')
    rmSync(join(viaFolder, 'legal'), { recursive: true })
    symlinkSync(outside, join(viaFolder, 'legal'))
    expect(() => loadServerBrand({ brandDir: viaFolder, pageDir: pageDir() })).toThrow(/resolves outside BRAND_DIR/)
  })
})

describe('the pages, under two brands one after the other', () => {
  const acme = loadServerBrand({ brandDir: acmeDir(), pageDir: pageDir() })
  const globex = loadServerBrand({ brandDir: brandDir(GLOBEX), pageDir: pageDir() })
  const info = { role: 'member' as const, team: '', by: 'Ana' }

  it("put the brand on the app's page: tab, icon, manifest, colors and the app's copy, and nothing of the other", () => {
    const a = brandIndex(INDEX, acme)
    const g = brandIndex(INDEX, globex)
    expect(a).toContain('<title>Acme Works</title>')
    expect(a).toContain('<link rel="manifest" href="/manifest.webmanifest" />')
    expect(a).toContain('<html lang="pt-BR" data-brand>')
    expect(a).toMatch(/<link rel="icon" type="image\/png" href="\/brand\/icon\.png\?v=[\w-]+" data-product-href=".\/favicon.png" \/>/)
    expect(g).toContain('<title>Globex Lab</title>')
    expect(g).toContain('--accent:#0f7b4f')
    for (const word of ['Acme', '#1f5fbf', 'help.acme']) expect(g).not.toContain(word)
    for (const word of ['Globex', '#0f7b4f']) expect(a).not.toContain(word)
    const data = /<script type="application\/json" id="brand-data">([^<]*)<\/script>/.exec(a)![1]!
    expect(readPublicBrand(JSON.parse(data)).name).toBe('Acme Works')
  })

  it('name the brand on the invite, pairing and no-access pages, in Portuguese and English', () => {
    for (const lang of ['pt', 'en']) {
      const page = inLang(lang, () => invitePage({ code: 'c', lang, info, owner: 'Ana', brand: acme.page }))
      expect(page).toContain('Acme Works')
      expect(page).toContain('--go:#1f5fbf')
      expect(page).not.toContain('Tucano')
      const dead = inLang(lang, () => invitePage({ code: 'c', lang, info: {}, owner: 'Ana', brand: globex.page }))
      expect(dead).toContain('Globex Lab')
      expect(dead).not.toContain('Acme')
    }
    expect(pairPage({ owner: 'Ana', code: 'x', brand: acme.page })).toContain('Entrar no Acme Works de Ana · Sign in to Ana&#39;s Acme Works')
    expect(usedPage(globex.page)).toContain('<title>Globex Lab</title>')
    expect(noAccessPage(acme.page)).toContain('Este aparelho foi desconectado de Acme Works')
    expect(noAccessPage(acme.page)).toContain('<link rel="icon" href="data:image/png;base64,')
  })

  it('draw the icon on a light plate on the pairing, no-access and invite pages, and carry the link and glow colors', () => {
    const pairing = pairPage({ owner: 'Ana', code: 'x', brand: acme.page })
    expect(pairing).toMatch(/<main><img class="brand-mark" src="data:image\/png;base64,[A-Za-z0-9+\/=]+" alt="" width="56" height="56"><h2>/)
    expect(pairing).toContain('.brand-mark{display:block;box-sizing:border-box;width:56px;height:56px;margin:0 0 16px;padding:6px;border-radius:14px;background:#fff;')
    expect(noAccessPage(acme.page)).toContain('<main><img class="brand-mark"')
    expect(usedPage(acme.page)).toContain('<img class="brand-mark"')
    const invite = inLang('en', () => invitePage({ code: 'c', lang: 'en', info, owner: 'Ana', brand: acme.page }))
    expect(invite).toMatch(/<img class="mark brand" src="data:image\/png;base64,/)
    expect(invite).toMatch(/prefers-color-scheme: light\)\{[^@]*:root\{--go:#1f5fbf;--go-ink:#[0-9a-f]{6};--panel-glow:#[0-9a-f]{6}\}/)
    expect(invite).toMatch(/prefers-color-scheme: dark\)\{[^@]*:root\{--go:#7fb2ff;--go-ink:#[0-9a-f]{6};--panel-glow:#[0-9a-f]{6}\}/)
    // Without an icon of its own (Globex) the pages draw the product's, never Acme's.
    expect(acme.page.icon).toBeDefined()
    expect(pairPage({ owner: 'Ana', code: 'x', brand: globex.page })).not.toContain(acme.page.icon!)
  })

  it('keeps a valid icon larger than 48 KiB on the invitation, pairing and no-access pages', () => {
    const dir = acmeDir()
    const icon = png(256, 0)
    expect(icon.length).toBeGreaterThan(48 * 1024)
    writeFileSync(join(dir, 'art/icon.png'), icon)
    const { page } = loadServerBrand({ brandDir: dir, pageDir: pageDir() })
    const src = `src="data:image/png;base64,${icon.toString('base64')}"`
    expect(invitePage({ code: 'c', lang: 'en', info, owner: 'Ana', brand: page }).includes(src)).toBe(true)
    expect(pairPage({ owner: 'Ana', code: 'x', brand: page }).includes(src)).toBe(true)
    expect(noAccessPage(page).includes(src)).toBe(true)
  })

  it('without a brand, say the product name and never the old one', () => {
    expect(NO_ACCESS_PAGE).toContain('PopOS')
    expect(NO_ACCESS_PAGE).not.toContain('Tucano')
    expect(pairPage({ owner: 'Ana', code: 'x' })).toContain('Entrar no PopOS de Ana')
    expect(inLang('en', () => invitePage({ code: 'c', lang: 'en', info: {}, owner: '' }))).not.toContain('Tucano')
    expect(inLang('en', () => L('server.index.loadingYourTucano', { product: 'PopOS' }))).toBe('Loading PopOS')
    expect(inLang('pt', () => L('ui.app.loadingYourTucano', { product: 'Acme Works' }))).toBe('Carregando Acme Works')
  })
})

describe("the app's copy of the brand", () => {
  it('falls back to the product, whole, when anything in it fails the checks', () => {
    expect(readPublicBrand({ name: 'Acme', shortName: 'Acme', theme: { light: { accent: 'url(x)', accentText: '#fff' } } }).name).toBe('PopOS')
    expect(readPublicBrand({ name: '<img src=x>', shortName: 'x' }).name).toBe('PopOS')
    const b = readPublicBrand({ name: 'Acme', shortName: 'Acme', custom: true, icon: 'https://evil.example/x.png', support: { url: 'javascript:alert(1)' }, legal: { terms: 'https://evil.example' } })
    expect(b).toMatchObject({ name: 'Acme', icon: null, support: {}, legal: {} })
  })
})
