// The brand this page shows, for any surface of the app: the server's (its copy in the page, put
// there by src/server/brand.ts brandIndex) or, in the desktop app and without one, the product's
// (config/product.json). Nothing of it is kept between pages: each server's page reads its own, so
// switching servers never carries the last brand over.
//
//   useBrand()         the brand, redrawing when it changes (name, theme, icon, support, legal)
//   productName()      the name to say in a message: L('…', { product: productName() })
//   brandStyle(side)   the brand's CSS variables for one side, for a surface drawn apart from the
//                      page's root (a popup, a frame): <div style={brandStyle('dark')}>
//   applyBrand(b)      puts a brand on the page, taking off whatever the one before set
import { useSyncExternalStore } from 'react'
import { brandCss, brandVars, defaultBrand, readPublicBrand, type PublicBrand } from '../../shared/brand'
import { setProductName } from '../../shared/lang'

// The server's copy of its brand in this page, read with the same checks the server used.
export function brandFromPage(doc: Document | undefined = typeof document === 'undefined' ? undefined : document): PublicBrand {
  const text = doc?.getElementById('brand-data')?.textContent
  if (!text) return defaultBrand()
  try {
    return readPublicBrand(JSON.parse(text))
  } catch {
    return defaultBrand()
  }
}

let current: PublicBrand = defaultBrand()
const listeners = new Set<() => void>()

export const brand = (): PublicBrand => current
export const productName = (): string => current.name

export function useBrand(): PublicBrand {
  return useSyncExternalStore(
    (l) => (listeners.add(l), () => listeners.delete(l)),
    () => current,
    () => current
  )
}

export function brandStyle(side: 'light' | 'dark', b: PublicBrand = current): Record<string, string> {
  return brandVars(b.theme, side)
}

// The whole brand at once, never a mix: the theme's rules are replaced, not added to, the mark
// that turns them on goes with them, and the tab's name and icon follow.
export function applyBrand(next: PublicBrand | null, doc: Document = document): void {
  current = next ?? defaultBrand()
  // Every message that names the product says this brand's name from now on.
  setProductName(current.name)
  const root = doc.documentElement
  let style = doc.getElementById('brand-theme')
  if (!style) {
    style = doc.createElement('style')
    style.id = 'brand-theme'
    doc.head.appendChild(style)
  }
  const css = brandCss(current.theme)
  style.textContent = css
  if (css) root.setAttribute('data-brand', '')
  else root.removeAttribute('data-brand')
  doc.title = current.name
  // The product's icon, kept by the server beside a brand's (data-product-href): what a brand without one goes back to.
  for (const link of doc.querySelectorAll('link[rel="icon"], link[rel="apple-touch-icon"]')) {
    if (!link.hasAttribute('data-product-href')) link.setAttribute('data-product-href', link.getAttribute('href') ?? '')
    link.setAttribute('href', current.custom && current.icon ? current.icon : link.getAttribute('data-product-href')!)
  }
  for (const l of listeners) l()
}

// Before React's first frame: the brand the server put in the page.
export function paintBrandEarly(): void {
  applyBrand(brandFromPage())
}
