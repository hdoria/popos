// The desktop app as a client of servers (docs/desktop-client.md): its window shows this
// page, and a paired server's page (src/main/servers.ts) goes over it, under the page's bar. The page
// reaches main only through src/preload/connect.ts: the server list without tokens, pairing (main asks
// the person first, with the server's address), opening, going back and forgetting.
import { IDENTITY } from '../shared/identity'
import { L } from '../shared/lang'
import { PRODUCT } from '../shared/product'

export const CONNECT_URL = `${IDENTITY.scheme}://desktop/connect`
export const CONNECT_CSP = "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'"

const esc = (t: string): string => t.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`)

export function connectPage(o: { mac: boolean; localKept: boolean }): string {
  const t = {
    title: L('main.connect.title'),
    lead: L('main.connect.lead'),
    link: L('main.connect.link'),
    connect: L('main.servers.connect'),
    connecting: L('main.connect.connecting'),
    servers: L('main.connect.servers'),
    none: L('main.connect.none'),
    open: L('main.connect.open'),
    forget: L('main.servers.forget'),
    back: L('main.connect.back'),
    localKept: L('main.connect.localKept')
  }
  return `<!doctype html>
<html><head><meta charset="utf-8"><title>${esc(PRODUCT.displayName)}</title>
<style>
:root{color-scheme:light dark;--bg:#f3f0ea;--fg:#1d1a16;--card:#fff;--line:#d9d2c6;--muted:#6b645a}
@media(prefers-color-scheme:dark){:root{--bg:#121110;--fg:#f1ece4;--card:#1d1b19;--line:#37332e;--muted:#a59d92}}
*{box-sizing:border-box}body{margin:0;font:14px/1.5 system-ui,sans-serif;background:var(--bg);color:var(--fg)}
#bar{display:none;position:fixed;inset:0 0 auto 0;height:40px;align-items:center;gap:10px;padding:0 12px 0 ${o.mac ? 84 : 12}px;border-bottom:1px solid var(--line);-webkit-app-region:drag}
body.on-server #bar{display:flex}body.on-server main{visibility:hidden}
#bar button{-webkit-app-region:no-drag}#bar-name{font-weight:600}
main{max-width:520px;margin:0 auto;padding:${o.mac ? 72 : 40}px 24px 40px}
h1{font-size:22px;margin:0 0 8px}p{margin:0 0 16px;color:var(--muted)}
form{display:flex;gap:8px;margin-bottom:8px}input{flex:1;font:inherit;padding:8px 10px;border:1px solid var(--line);border-radius:8px;background:var(--card);color:inherit}
button{font:inherit;padding:7px 12px;border:1px solid var(--line);border-radius:8px;background:var(--card);color:inherit;cursor:pointer}button:disabled{opacity:.6;cursor:default}
#status{min-height:1.5em;margin-bottom:16px}#status strong{display:block;color:var(--fg)}
h2{font-size:15px;margin:24px 0 8px}ul{list-style:none;margin:0;padding:0}
li{display:flex;align-items:center;gap:8px;padding:10px 12px;border:1px solid var(--line);border-radius:10px;background:var(--card);margin-bottom:8px}
li span{flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}small{color:var(--muted)}
</style></head>
<body>
<div id="bar"><button id="back" type="button">${esc(t.back)}</button><span id="bar-name"></span></div>
<main>
<h1>${esc(t.title)}</h1>
<p>${esc(t.lead)}</p>
<form id="pair"><input id="link" type="password" aria-label="${esc(t.link)}" placeholder="${esc(t.link)}" autocomplete="off" spellcheck="false" required><button id="go" type="submit">${esc(t.connect)}</button></form>
<div id="status" role="status" aria-live="polite"></div>
<h2>${esc(t.servers)}</h2>
<ul id="servers"></ul>
<p id="none">${esc(t.none)}</p>
${o.localKept ? `<p><small>${esc(t.localKept)}</small></p>` : ''}
</main>
<script>
const api = window.tucanoConnect
const t = ${JSON.stringify({ open: t.open, forget: t.forget, connect: t.connect, connecting: t.connecting }).replace(/</g, '\\u003c')}
const $ = (id) => document.getElementById(id)
const button = (label, run) => { const b = document.createElement('button'); b.type = 'button'; b.textContent = label; b.onclick = run; return b }
async function render() {
  const list = await api.list()
  const open = list.find((s) => s.open)
  document.body.classList.toggle('on-server', !!open)
  $('bar-name').textContent = open ? open.name : ''
  $('servers').replaceChildren(...list.map((s) => {
    const li = document.createElement('li')
    const name = document.createElement('span')
    name.textContent = s.name
    li.append(name, button(t.open, () => api.open(s.id)), button(t.forget, () => api.forget(s.id)))
    return li
  }))
  $('none').hidden = list.length > 0
}
function say(title, detail) {
  const strong = document.createElement('strong')
  strong.textContent = title || ''
  $('status').replaceChildren(...(title ? [strong] : []), detail || '')
}
$('pair').onsubmit = async (e) => {
  e.preventDefault()
  $('go').disabled = true
  say('', t.connecting)
  try {
    const r = await api.pair($('link').value)
    if (r.result === 'paired') $('link').value = ''
    say(r.title, r.detail)
  } finally {
    $('go').disabled = false
  }
}
$('back').onclick = () => api.back()
api.onChanged(render)
void render()
</script>
</body></html>`
}
