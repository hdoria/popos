import { DISPLAY_NAME, PRODUCT } from '../shared/product'

// What a browser keeps from a page that isn't a secure context. Over plain HTTP on a private
// address (Tailscale, a home network) it has no crypto.randomUUID and no navigator.clipboard, which
// only HTTPS and localhost get; the app calls the first as it starts, so without this the page
// stays blank. This is plain JS for the page, run before the app, so it keeps to old syntax.
export const INSECURE_CONTEXT_SHIM = `(() => {
  if (typeof crypto.randomUUID !== 'function') {
    crypto.randomUUID = () => {
      const b = crypto.getRandomValues(new Uint8Array(16))
      b[6] = (b[6] & 15) | 64
      b[8] = (b[8] & 63) | 128
      const h = Array.prototype.map.call(b, (x) => (x + 256).toString(16).slice(1)).join('')
      return h.slice(0, 8) + '-' + h.slice(8, 12) + '-' + h.slice(12, 16) + '-' + h.slice(16, 20) + '-' + h.slice(20)
    }
  }
  if (!navigator.clipboard) {
    const writeText = (text) =>
      new Promise((resolve, reject) => {
        const area = document.createElement('textarea')
        area.value = text
        area.setAttribute('readonly', '')
        area.style.cssText = 'position:fixed;top:0;left:0;opacity:0'
        document.body.appendChild(area)
        area.select()
        const ok = document.execCommand('copy')
        document.body.removeChild(area)
        ok ? resolve() : reject(new Error('copy not allowed'))
      })
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true })
  }
})();
`

// A page whose access ended (its person removed, its key no longer opening anything): the server
// answers 401. The page then says so, plainly, in place of everything, and the bridge stops
// reconnecting, so nothing seems to work while it silently doesn't. Defines `access` for the bridge:
// `answer(status)` with a server's answer (true: access is gone), `check()` after the line dropped
// for good (asks the server once; a network error is not a refusal).
// The page names the server by its brand: the name in the page's own copy of it (src/server/brand.ts
// brandIndex), only when it passes the same check the server made, and only ever as text.
export const ACCESS_SHIM = `const access = (() => {
  let gone = false
  const pageBrand = () => {
    let name = ''
    let icon = ''
    try {
      const data = document.getElementById ? document.getElementById('brand-data') : null
      const parsed = data ? JSON.parse(data.textContent) : null
      name = parsed && typeof parsed.name === 'string' ? parsed.name : ''
      if (parsed && typeof parsed.icon === 'string' && /^[/]brand[/]icon[.]png[?]v=[A-Za-z0-9_-]{1,64}$/.test(parsed.icon)) icon = parsed.icon
    } catch (e) {
      name = ''
    }
    return { name: name.length <= 40 && /${DISPLAY_NAME.source}/u.test(name) ? name : ${JSON.stringify(PRODUCT.displayName)}, icon }
  }
  const show = () => {
    if (gone) return
    gone = true
    const { name, icon } = pageBrand()
    const words = {
      en: { title: 'This device has been signed out of ' + name + '.', why: 'To sign in again, get a code on another connected device or ask for a new invite.', back: 'Sign in again' },
      pt: { title: 'Este aparelho foi desconectado de ' + name + '.', why: 'Para entrar de novo, gere um código em outro aparelho conectado ou peça um novo convite.', back: 'Entrar de novo' },
      tr: { title: 'Bu cihazın ' + name + ' oturumu kapatıldı.', why: 'Yeniden giriş yapmak için bağlı başka bir cihazdan kod al veya yeni bir davet iste.', back: 'Yeniden giriş yap' }
    }
    const said = words[document.documentElement.lang.slice(0, 2)] || words.en
    const main = document.createElement('main')
    main.style.cssText = 'font:15px system-ui;max-width:460px;margin:20vh auto 0;padding:24px;line-height:1.5;border-top:3px solid var(--accent,currentColor)'
    if (icon) {
      const mark = document.createElement('img')
      mark.src = icon
      mark.alt = ''
      mark.style.cssText = 'display:block;box-sizing:border-box;width:56px;height:56px;margin:0 0 16px;padding:6px;border-radius:14px;background:#fff'
      main.append(mark)
    }
    const title = document.createElement('h1')
    title.style.cssText = 'font-size:20px;margin:0 0 8px'
    title.textContent = said.title
    const why = document.createElement('p')
    why.style.cssText = 'opacity:.8;margin:0'
    why.textContent = said.why
    const back = document.createElement('a')
    back.href = './'
    back.style.cssText = 'display:inline-block;margin:16px 0 0;padding:8px 0;color:inherit;font-weight:600'
    back.textContent = said.back
    main.append(title, why, back)
    document.body.replaceChildren(main)
    document.title = name
  }
  const answer = (status) => {
    if (status === 401) show()
    return gone
  }
  return {
    get gone() {
      return gone
    },
    answer,
    check: () => fetch('./tucano-web.js', { method: 'HEAD', cache: 'no-store' }).then((r) => answer(r.status), () => gone)
  }
})()
`

// Starting the page again after the line dropped (the computer slept, the Wi-Fi changed), but only
// once the server answers: reloaded the moment the computer wakes, before its network is back, the
// page would fail to load and leave a blank window or an error in its place. Defines `reloader` for
// the bridge: `start()` asks the server, and reloads as soon as it answers (any answer from the
// Tucano itself, a refusal too: the page shows that); until then it asks again, waiting longer each
// time, up to 15 s. `nudge()` (the network came back, the page is on screen again) asks right away.
export const RELOAD_SHIM = `const reloader = (() => {
  let waiting = false
  let wait = 1000
  let timer = null
  const later = () => {
    clearTimeout(timer)
    timer = setTimeout(ask, wait)
    wait = Math.min(wait * 2, 15000)
  }
  const ask = () => {
    clearTimeout(timer)
    const ctl = new AbortController()
    const cut = setTimeout(() => ctl.abort(), 5000)
    fetch('./', { method: 'HEAD', cache: 'no-store', signal: ctl.signal }).then(
      (r) => {
        clearTimeout(cut)
        if (r.ok || r.status === 401 || r.status === 403) location.reload()
        else later()
      },
      () => {
        clearTimeout(cut)
        later()
      }
    )
  }
  return {
    start: () => {
      if (waiting) return
      waiting = true
      ask()
    },
    nudge: () => {
      if (!waiting) return
      wait = 1000
      ask()
    }
  }
})();
`
