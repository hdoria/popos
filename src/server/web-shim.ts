import { DISPLAY_NAME, PRODUCT } from '../shared/product'

// What a browser keeps from a page that isn't a secure context. Over plain HTTP on a private
// address (Tailscale, a home network) it has no crypto.randomUUID, no crypto.subtle and no
// navigator.clipboard, which only HTTPS and localhost get; the app calls the first as it starts, so
// without this the page stays blank. Of crypto.subtle it gives what the app uses, the SHA-256 that
// tells a message's attachments apart when it is sent again. This is plain JS for the page, run
// before the app, so it keeps to old syntax.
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
  if (!crypto.subtle) {
    // FIPS 180-4: the round constants, then the hash it starts from.
    const K = [
      0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
      0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
      0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
      0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
      0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
      0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
      0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
      0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2
    ]
    const START = [0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19]
    const turn = (x, n) => (x >>> n) | (x << (32 - n))
    const sha256 = (data) => {
      const bytes = new Uint8Array(((data.length + 72) >>> 6) << 6)
      bytes.set(data)
      bytes[data.length] = 128
      const view = new DataView(bytes.buffer)
      // The length in bits, in the last eight bytes.
      view.setUint32(bytes.length - 8, Math.floor(data.length / 0x20000000))
      view.setUint32(bytes.length - 4, data.length << 3)
      const hash = new Int32Array(START)
      const w = new Int32Array(64)
      for (let at = 0; at < bytes.length; at += 64) {
        for (let i = 0; i < 64; i++) {
          if (i < 16) {
            w[i] = view.getInt32(at + i * 4)
          } else {
            const x = w[i - 15]
            const y = w[i - 2]
            w[i] = w[i - 16] + (turn(x, 7) ^ turn(x, 18) ^ (x >>> 3)) + w[i - 7] + (turn(y, 17) ^ turn(y, 19) ^ (y >>> 10))
          }
        }
        let a = hash[0], b = hash[1], c = hash[2], d = hash[3], e = hash[4], f = hash[5], g = hash[6], h = hash[7]
        for (let i = 0; i < 64; i++) {
          const one = (h + (turn(e, 6) ^ turn(e, 11) ^ turn(e, 25)) + ((e & f) ^ (~e & g)) + K[i] + w[i]) | 0
          const two = ((turn(a, 2) ^ turn(a, 13) ^ turn(a, 22)) + ((a & b) ^ (a & c) ^ (b & c))) | 0
          h = g
          g = f
          f = e
          e = (d + one) | 0
          d = c
          c = b
          b = a
          a = (one + two) | 0
        }
        hash[0] += a
        hash[1] += b
        hash[2] += c
        hash[3] += d
        hash[4] += e
        hash[5] += f
        hash[6] += g
        hash[7] += h
      }
      const out = new DataView(new ArrayBuffer(32))
      hash.forEach((n, i) => out.setInt32(i * 4, n))
      return out.buffer
    }
    const digest = (name, data) =>
      new Promise((resolve) => {
        if (name !== 'SHA-256') throw new Error('Only SHA-256 on a page without HTTPS')
        resolve(sha256(data))
      })
    Object.defineProperty(crypto, 'subtle', { value: { digest }, configurable: true })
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
// for good (asks the server once; a network error is not a refusal, nor is no answer in 10 s, twice what the
// server gives its database).
// The app hears `tucano:signed-out` first, and forgets what was written over proposals, and lets go of the
// camera and the microphone (signed-out.ts).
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
      if (parsed && typeof parsed.icon === 'string' && /^(?:[/][A-Za-z0-9_-]+)*[/]brand[/]icon[.]png[?]v=[A-Za-z0-9_-]{1,64}$/.test(parsed.icon)) icon = parsed.icon
    } catch (e) {
      name = ''
    }
    return { name: name.length <= 40 && /${DISPLAY_NAME.source}/u.test(name) ? name : ${JSON.stringify(PRODUCT.displayName)}, icon }
  }
  const show = () => {
    if (gone) return
    gone = true
    window.dispatchEvent(new Event('tucano:signed-out'))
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
    check: () => fetch('./tucano-web.js', { method: 'HEAD', cache: 'no-store', signal: AbortSignal.timeout(10000) }).then((r) => answer(r.status), () => gone)
  }
})()
`

// Starting the page again after the line dropped (the computer slept, the Wi-Fi changed), but only
// once the server answers: reloaded the moment the computer wakes, before its network is back, the
// page would fail to load and leave a blank window or an error in its place. Defines `reloader` for
// the bridge: `start()` asks the server, and reloads as soon as it answers (any answer from the
// Tucano itself, a refusal too: the page shows that, or a redirect: a sign-in in front of it, which only
// a real load can follow to its own site); until then it asks again, waiting longer each time, up to
// 15 s. `nudge()` (the network came back, the page is on screen again) asks right away, or a second
// after the request already out, if that one fails: one at a time.
// A 401 is said to the app first, as ACCESS_SHIM does: the page that opens next doesn't have it.
export const RELOAD_SHIM = `const reloader = (() => {
  let waiting = false
  let asking = false
  let wait = 1000
  let timer = null
  const later = () => {
    asking = false
    timer = setTimeout(ask, wait)
    wait = Math.min(wait * 2, 15000)
  }
  const ask = () => {
    if (asking) return
    asking = true
    clearTimeout(timer)
    const ctl = new AbortController()
    const cut = setTimeout(() => ctl.abort(), 5000)
    fetch('./', { method: 'HEAD', cache: 'no-store', redirect: 'manual', signal: ctl.signal }).then(
      (r) => {
        clearTimeout(cut)
        if (r.status === 401) window.dispatchEvent(new Event('tucano:signed-out'))
        if (r.ok || r.status === 401 || r.status === 403 || r.type === 'opaqueredirect') location.reload()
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
