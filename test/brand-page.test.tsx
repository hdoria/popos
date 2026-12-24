// The brand in the app's own page (src/renderer/src/brand.ts): read from the server's copy, put on
// the page whole, and taken off whole when another comes (a server switch reloads, but nothing may
// linger even within one page). The About card says it in Portuguese and English. Made-up brands.
import { parseHTML } from 'linkedom'
import { act } from 'react'
import { afterEach, describe, expect, it } from 'vitest'
import { setLang } from '../src/shared/lang'
import { readPublicBrand } from '../src/shared/brand'

const ACME = readPublicBrand({
  name: 'Acme Works',
  shortName: 'Acme',
  custom: true,
  theme: { light: { accent: '#1f5fbf', accentText: '#ffffff', button: '#0b1f3a', buttonText: '#ffffff' }, dark: { accent: '#7fb2ff', accentText: '#0b1320' } },
  icon: '/brand/icon.png?v=acme1',
  support: { url: 'https://help.acme.example/', email: 'help@acme.example' },
  legal: { terms: '/brand/legal/terms' }
})
const GLOBEX = readPublicBrand({ name: 'Globex Lab', shortName: 'Globex', custom: true, theme: { light: { accent: '#0f7b4f', accentText: '#ffffff' } }, icon: null })

const data = JSON.stringify(ACME).replace(/</g, '\\u003c')
const { window, document } = parseHTML(
  `<!doctype html><html lang="pt-BR" data-brand><head><link rel="icon" type="image/png" href="${ACME.icon}" data-product-href="./favicon.png"><link rel="apple-touch-icon" href="./apple-touch-icon.png"><title>Acme Works</title><style id="brand-theme"></style><script type="application/json" id="brand-data">${data}</script></head><body><div id="root"></div></body></html>`
)
Object.assign(globalThis, { window, document, HTMLElement: window.HTMLElement, Node: window.Node, IS_REACT_ACT_ENVIRONMENT: true })

const { applyBrand, brand, brandFromPage, brandStyle, paintBrandEarly, productName } = await import('../src/renderer/src/brand')
const { About } = await import('../src/renderer/src/components/About')
const { createRoot } = await import('react-dom/client')

const css = (): string => document.getElementById('brand-theme')!.textContent ?? ''
const icons = (): string[] => [...document.querySelectorAll('link[rel="icon"], link[rel="apple-touch-icon"]')].map((l) => l.getAttribute('href')!)

describe('the brand on the page', () => {
  afterEach(() => applyBrand(brandFromPage(document as unknown as Document), document as unknown as Document))

  it("starts with the server's brand from the page", () => {
    paintBrandEarly()
    expect(productName()).toBe('Acme Works')
    expect(document.title).toBe('Acme Works')
    expect(document.documentElement.hasAttribute('data-brand')).toBe(true)
    expect(css()).toContain('--accent:#1f5fbf')
    expect(icons()).toEqual([ACME.icon, ACME.icon])
  })

  it('takes the last brand off whole when another comes, and goes back to the product with none', () => {
    applyBrand(GLOBEX, document as unknown as Document)
    expect(document.title).toBe('Globex Lab')
    expect(css()).toContain('--accent:#0f7b4f')
    for (const word of ['#1f5fbf', '#7fb2ff', '#0b1f3a', 'prefers-color-scheme: dark']) expect(css()).not.toContain(word)
    // Globex has no icon of its own: the product's, never Acme's.
    expect(icons()).toEqual(['./favicon.png', './apple-touch-icon.png'])
    expect(brand().support).toEqual({})

    applyBrand(null, document as unknown as Document)
    expect(document.title).toBe('PopOS')
    expect(css()).toBe('')
    expect(document.documentElement.hasAttribute('data-brand')).toBe(false)
    expect(brand()).toMatchObject({ name: 'PopOS', custom: false, theme: {} })
  })

  it('gives any surface the variables of one side', () => {
    applyBrand(ACME, document as unknown as Document)
    expect(brandStyle('dark')).toEqual({
      '--accent': '#7fb2ff',
      '--accent-soft': 'rgba(127, 178, 255, 0.14)',
      '--accent-text': '#0b1320',
      '--notice': '#7fb2ff',
      '--on-notice': '#0b1320',
      '--toast-ink': '#7fb2ff',
      '--link-ink': '#7fb2ff',
      '--lv-go': '#7fb2ff',
      '--lv-mark': '#7fb2ff',
      '--lv-link': '#7fb2ff'
    })
    expect(brandStyle('light', GLOBEX)).toMatchObject({ '--accent': '#0f7b4f' })
  })

  it('refuses a page copy that fails the checks, and shows the product instead', () => {
    const page = parseHTML('<!doctype html><html><head><script type="application/json" id="brand-data">{"name":"Acme","shortName":"Acme","theme":{"light":{"accent":"red}body{x:y","accentText":"#fff"}}}</script></head></html>')
    expect(brandFromPage(page.document as unknown as Document).name).toBe('PopOS')
  })
})

describe('About', () => {
  const render = async (lang: string): Promise<string> => {
    setLang(lang)
    const root = createRoot(document.getElementById('root')!)
    await act(async () => root.render(<About />))
    const text = document.getElementById('root')!.textContent ?? ''
    await act(async () => root.unmount())
    return text
  }

  it("names this server's brand, its help and documents, and the project it builds on, in Portuguese and English", async () => {
    applyBrand(ACME, document as unknown as Document)
    const pt = await render('pt')
    expect(pt).toContain('Acme Works')
    expect(pt).toContain('Suporte')
    expect(pt).toContain('help.acme.example')
    expect(pt).toContain('Termos de uso')
    expect(pt).toContain('Acme Works é feito sobre o Tucano, sob a licença Apache-2.0.')
    const en = await render('en')
    expect(en).toContain('Acme Works is built on Tucano, under the Apache-2.0 license.')
    expect(en).toContain('Terms of use')

    applyBrand(GLOBEX, document as unknown as Document)
    const other = await render('en')
    expect(other).toContain('Globex Lab is built on Tucano')
    for (const word of ['Acme', 'help.acme', 'Terms of use']) expect(other).not.toContain(word)
  })
})
