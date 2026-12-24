// The desktop client's connection page (src/main/connect-page.ts), run with its own script against a
// stand-in for its bridge (src/preload/connect.ts): what the person sees and what reaches main.
import { parseHTML } from 'linkedom'
import { describe, expect, it } from 'vitest'
import { CONNECT_CSP, connectPage } from '../src/main/connect-page'
import { langOf, setLang } from '../src/shared/lang'

setLang(langOf('en-US'))

type Server = { id: string; name: string; origin: string; open: boolean; own?: boolean }

const EMAIL_STEP = { fields: [{ label: 'Email', name: 'email', value: '' }], go: { do: 'email', label: 'Send code' }, host: 'popos.example.com', links: [{ do: 'elsewhere', label: 'Use another address' }], text: 'Type your email', title: 'Sign in to PopOS' }

function load(o: { mac?: boolean; localKept?: boolean; servers?: Server[]; pair?: (link: string) => unknown } = {}) {
  const html = connectPage({ lang: 'en', mac: o.mac ?? false, localKept: o.localKept ?? false })
  const { window, document } = parseHTML(html)
  let servers = o.servers ?? []
  let changed = (): void => {}
  const calls: unknown[][] = []
  const api = {
    list: async () => servers,
    door: async () => EMAIL_STEP,
    pair: async (link: string) => (calls.push(['pair', link]), o.pair?.(link) ?? { result: 'paired' }),
    open: (id: string) => calls.push(['open', id]),
    back: () => calls.push(['back']),
    forget: async (id: string) => (calls.push(['forget', id]), true),
    onChanged: (cb: () => void) => void (changed = cb)
  }
  Object.assign(window, { tucanoConnect: api })
  const script = document.querySelector('script')!.textContent!
  new Function('window', 'document', script)(window, document)
  const settle = () => new Promise((r) => setTimeout(r, 0))
  return { html, document, calls, settle, set: (next: Server[]) => ((servers = next), changed()) }
}

describe('the connection page', () => {
  it('lists the servers by name as text, and opens or forgets the one picked', async () => {
    const page = load({ servers: [{ id: 's1', name: '<img src=x onerror=alert(1)>', origin: 'https://a.example', open: false }] })
    await page.settle()
    const item = page.document.querySelector('#servers li')!
    expect(item.querySelector('span')!.textContent).toBe('<img src=x onerror=alert(1)>')
    expect(page.document.querySelector('#servers img')).toBeNull()
    expect(page.document.getElementById('known')!.hidden).toBe(false)
    const [open, forget] = [...item.querySelectorAll('button')] as unknown as { onclick: () => void }[]
    open!.onclick()
    forget!.onclick()
    expect(page.calls).toEqual([['open', 's1'], ['forget', 's1']])
  })

  it('shows the bar with the server on screen, and goes back from it', async () => {
    const page = load()
    await page.settle()
    expect(page.document.body.classList.contains('on-server')).toBe(false)
    expect(page.document.getElementById('known')!.hidden).toBe(true)
    page.set([{ id: 's1', name: 'ana.example.com', origin: 'https://ana.example.com', open: true }])
    await page.settle()
    expect(page.document.body.classList.contains('on-server')).toBe(true)
    expect(page.document.getElementById('bar-name')!.textContent).toBe('ana.example.com')
    expect(page.document.body.className).toBe('on-server')
    // The page fills the window: nothing of this one may take its clicks.
    page.set([{ id: 's1', name: 'ana.example.com', origin: 'https://ana.example.com', open: true, own: true }])
    await page.settle()
    expect(page.document.body.className).toBe('on-server is-covered')
    ;(page.document.getElementById('back') as unknown as { onclick: () => void }).onclick()
    expect(page.calls).toEqual([['back']])
  })

  it('pairs with the pasted link and says why a link did not pair', async () => {
    const page = load({ pair: (link) => (link.includes('spent') ? { result: 'used', title: 'That link was already used', detail: 'Ask for a new one.' } : { result: 'paired' }) })
    await page.settle()
    const input = page.document.getElementById('link') as unknown as { value: string }
    const form = page.document.getElementById('pair') as unknown as { onsubmit: (e: { preventDefault: () => void }) => Promise<void> }
    input.value = 'popos://connect?url=https://a.example&code=spent-spent-spent-spent'
    await form.onsubmit({ preventDefault: () => {} })
    expect(page.document.getElementById('status')!.textContent).toBe('That link was already usedAsk for a new one.')
    expect(input.value).not.toBe('')
    input.value = 'popos://connect?url=https://a.example&code=good-good-good-good'
    await form.onsubmit({ preventDefault: () => {} })
    expect(input.value).toBe('')
    expect(page.calls.map((c) => c[0])).toEqual(['pair', 'pair'])
  })

  it('says the old local data is kept only when there is some', () => {
    expect(load({ localKept: true }).html).toContain('stays in its folder, untouched')
    expect(load({ localKept: false }).html).not.toContain('stays in its folder, untouched')
  })

  it('runs only its own inline code, with nothing to load from elsewhere', () => {
    expect(CONNECT_CSP).toContain("default-src 'none'")
    expect(CONNECT_CSP).not.toMatch(/https?:|\*/)
  })
})
