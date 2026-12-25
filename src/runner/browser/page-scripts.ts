// What runs inside a page, in a world of its own that the page can't see or
// change. Ported from src/shared/page.ts, which speaks Portuguese to the model
// and keeps the app's saved logins; this one returns names a server translates.
import { CUT } from "./typed-secrets.ts";

export const PAGE_LIMITS = {
  elements: 200,
  label: 100,
  text: 8000,
  url: 2000,
} as const;

const { elements } = PAGE_LIMITS;
const MOST_OTHERS = 50;

// What can be clicked or filled, numbered, and the text a person reads, inside
// shadow roots too. What a password field holds never leaves it.
export const LOOK = `(() => {
  const SEL = 'a[href],button,input:not([type=hidden]),select,textarea,summary,[role=button],[role=link],[role=tab],[role=checkbox],[role=radio],[role=menuitem],[role=menuitemcheckbox],[role=option],[role=combobox],[role=switch],[role=textbox],[role=searchbox],[role=slider],[contenteditable=""],[contenteditable=true],[onclick]'
  const SKIP = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'svg', 'SVG'])
  const clean = (s) => (s || '').replace(/\\s+/g, ' ').trim()
  const seen = (el) => !el.checkVisibility || el.checkVisibility({ opacityProperty: true, visibilityProperty: true })
  const found = []
  const walk = (root) => { for (const el of root.querySelectorAll('*')) { if (el.matches(SEL)) found.push(el); if (el.shadowRoot) walk(el.shadowRoot) } }
  walk(document)
  const refs = [], out = []
  let password = false
  for (const el of found) {
    if (out.length >= ${elements}) break
    const box = el.getBoundingClientRect()
    if (box.width < 3 || box.height < 3 || !seen(el)) continue
    const tag = el.tagName.toLowerCase(), type = (el.getAttribute('type') || '').toLowerCase()
    const field = tag === 'textarea' || el.isContentEditable || (tag === 'input' && !['checkbox', 'radio', 'submit', 'button', 'reset', 'image', 'file'].includes(type))
    const role = el.getAttribute('role') || (tag === 'a' ? 'link' : tag === 'select' ? 'list' : field ? 'field' : type === 'checkbox' || type === 'radio' ? type : 'button')
    const named = (el.getAttribute('aria-labelledby') || '').split(/\\s+/).map((id) => { const n = id && document.getElementById(id); return n ? n.innerText || n.textContent : '' }).join(' ')
    const image = el.querySelector('img[alt]')
    const label = clean(el.getAttribute('aria-label')) || clean(named) || clean(el.getAttribute('title')) ||
      (field || tag === 'select' ? clean(el.labels && el.labels[0] && el.labels[0].innerText) || clean(el.getAttribute('placeholder')) || clean(el.getAttribute('name')) : clean(el.innerText) || clean(el.getAttribute('alt')) || clean(image && image.alt) || clean(el.value))
    const secret = type === 'password'
    password = password || secret
    const value = tag === 'select' ? clean(el.selectedOptions[0] && el.selectedOptions[0].text) : el.isContentEditable ? clean(el.innerText) : field ? (secret ? (el.value ? '••••' : '') : clean(el.value)) : ''
    const checked = type === 'checkbox' || type === 'radio' ? el.checked : el.getAttribute('aria-checked') === 'true' || el.getAttribute('aria-selected') === 'true'
    refs.push(new WeakRef(el))
    out.push({ ref: refs.length, role: role.slice(0, ${CUT.words}), label: label.slice(0, ${CUT.words}), value: value.slice(0, ${CUT.words}), checked, disabled: el.disabled === true || el.getAttribute('aria-disabled') === 'true' })
  }
  globalThis.__refs = refs
  const words = []
  let size = 0
  const read = (node) => {
    for (const c of (node.shadowRoot || node).childNodes) {
      if (size > ${CUT.text}) return
      if (c.nodeType === 3) { const t = c.data.replace(/\\s+/g, ' ').trim(); if (t) { words.push(t + ' '); size += t.length + 1 } }
      else if (c.nodeType === 1 && !SKIP.has(c.tagName)) {
        if (c.checkVisibility && !c.checkVisibility()) continue
        const block = !['inline', 'contents', 'inline-block'].includes(getComputedStyle(c).display)
        if (block) words.push('\\n')
        read(c)
        if (block) words.push('\\n')
      }
    }
  }
  if (document.body) read(document.body)
  return { url: location.href.slice(0, ${CUT.url}), title: document.title.slice(0, ${CUT.words}), elements: out, password, text: words.join('').replace(/ +\\n/g, '\\n').replace(/\\n{3,}/g, '\\n\\n').trim().slice(0, ${CUT.text}) }
})()`;

// Where to click an element of the last look, brought into view first. With
// focus, what is in it is selected, so what is typed takes its place.
export const POINT = (ref: number, focus: boolean): string => `(() => {
  const el = globalThis.__refs && globalThis.__refs[${ref - 1}] && globalThis.__refs[${ref - 1}].deref()
  if (!el || !el.isConnected) return null
  el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' })
  if (${focus}) {
    el.focus()
    if (el.select) el.select()
    else if (el.isContentEditable) getSelection().selectAllChildren(el)
  }
  const box = el.getBoundingClientRect()
  return { x: box.left + box.width / 2, y: box.top + box.height / 2, list: el.tagName === 'SELECT' }
})()`;

// A list takes the option whose text matches, as if a person had picked it.
export const PICK = (ref: number, words: string): string => `(() => {
  const el = globalThis.__refs[${ref - 1}].deref(), want = ${JSON.stringify(words.trim().toLowerCase())}
  const options = [...el.options], text = (o) => o.text.trim().toLowerCase()
  const option = options.find((o) => text(o) === want) || options.find((o) => text(o).includes(want))
  if (!option) return false
  el.value = option.value
  el.dispatchEvent(new Event('input', { bubbles: true }))
  el.dispatchEvent(new Event('change', { bubbles: true }))
  return true
})()`;

// Whether what is typed now goes into a password field, what it shows, and which
// place it is: the same as before while it is the same field, whether or not
// that answer arrived. A field that was a password still counts after "show
// password", and so does whatever this can't see into, such as a sign-in in a
// frame of another site. others: what the page's other password fields hold, as
// one it writes by itself when asked to suggest it.
export const FOCUSED = `(() => {
  const known = globalThis.__passwords = globalThis.__passwords || new WeakSet()
  const word = (words) => new RegExp('(^|[^a-z])(' + words + ')([^a-z]|$)')
  const code = word('code|codigo|código'), notSecret = /zip|post|cep|country|area|promo|coupon|cupom|discount|voucher|product|item|sku|bar|qr|state|city|currency|language|produto|cliente|pedido|rastre/
  const named = (el) => {
    const says = [el.autocomplete, el.name, el.id].join(' ').replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase()
    return /passw|pwd|senha|secret|one-time|otp|token|cvv|cvc|(pass|pin|sms)code/.test(says) || word('pass|pin|2fa|mfa|csc').test(says) || (code.test(says) && !notSecret.test(says))
  }
  const isSecret = (el) => {
    if (el.type === 'password' || (typeof el.value === 'string' && /^(input|textarea)$/i.test(el.tagName) && !['checkbox', 'radio', 'submit', 'button', 'reset', 'image', 'file', 'hidden'].includes(el.type) && (named(el) || !['', 'none', undefined].includes(getComputedStyle(el).webkitTextSecurity)))) known.add(el)
    return known.has(el)
  }
  const all = []
  const walk = (root) => { for (const el of root.querySelectorAll('*')) { if (isSecret(el)) all.push(el); const inside = el.shadowRoot || el.contentDocument; if (inside) walk(inside) } }
  walk(document)
  let el = document.activeElement
  for (let inside = el; inside; inside = (el.shadowRoot || el.contentDocument || {}).activeElement) el = inside
  const seen = globalThis.__focused = globalThis.__focused || { count: 0, page: Math.random() }
  if (seen.el !== el) { seen.el = el; seen.count += 1 }
  const place = seen.page + ' ' + seen.count
  const others = all.filter((other) => other !== el && other.value).slice(0, ${MOST_OTHERS}).map((other) => String(other.value).slice(0, ${CUT.words}))
  if (!el || !('value' in el)) return { others, place, secret: !(el && el.isContentEditable), value: '' }
  const secret = isSecret(el)
  return { others, place, secret, value: secret ? String(el.value).slice(0, ${CUT.url}) : '' }
})()`;

export const SIZE = "({ width: innerWidth, height: innerHeight })";
