// The app's own page (docs/desktop-client.md): where someone signs in to a
// server, and the servers this computer already has. A server's page
// (src/main/servers.ts) goes over it, under this page's bar.
//
// It reaches main only through src/preload/connect.ts, and only draws: where the
// person is in signing in comes from door.ts, words included, and a link they
// paste is asked about by main, with the server's address. It loads nothing,
// not even its own mark, which it paints dot by dot.
import { IDENTITY } from "../shared/identity";
import { L, tagOf } from "../shared/lang";
import type { Lang } from "../shared/lang";
import { PRODUCT } from "../shared/product";

export const CONNECT_URL = `${IDENTITY.scheme}://desktop/connect`;
export const CONNECT_CSP =
  "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

// The product's icon as dots: red, green, blue and alpha, `side` by `side`.
export interface Mark {
  dots: string;
  side: number;
}
export interface ConnectPage {
  lang: Lang;
  // The computer has a database from before the app was only a client.
  localKept: boolean;
  mac: boolean;
  mark?: Mark | undefined;
}

const esc = (text: string): string =>
  text.replaceAll(/[&<>"']/gu, (c) => `&#${String(c.codePointAt(0))};`);
const inScript = (value: unknown): string =>
  JSON.stringify(value).replaceAll("<", "\\u003c");

const style = (mac: boolean): string => `
:root{color-scheme:light dark;--bg:#f3f0ea;--card:#fffefb;--ink:#1d1a16;--ink2:#4a443c;--ink3:#6b655c;--line:#e8e3da;--field:#8f877a;--go:#c24a12;--go-ink:#a83c0c;--bad:#b3261e}
@media(prefers-color-scheme:dark){:root{--bg:#141312;--card:#22201e;--ink:#f3efe8;--ink2:#cfc8bd;--ink3:#a39b8f;--line:#34312d;--field:#7d766b;--go-ink:#f08a52;--bad:#ff8a80}}
*{box-sizing:border-box}[hidden]{display:none!important}
body{margin:0;background:var(--bg);color:var(--ink);font:15px/1.5 -apple-system,BlinkMacSystemFont,'Segoe UI',Inter,system-ui,sans-serif;-webkit-font-smoothing:antialiased}
#top{position:fixed;inset:0 0 auto 0;height:40px;-webkit-app-region:drag}
#bar{display:none;position:fixed;z-index:1;inset:0 0 auto 0;height:40px;align-items:center;gap:10px;padding:0 12px 0 ${mac ? 84 : 12}px;background:var(--bg);border-bottom:1px solid var(--line);-webkit-app-region:drag}
body.on-server #bar{display:flex}body.on-server .wrap{visibility:hidden}
body.is-covered :is(#top,#bar){display:none}
#bar button{-webkit-app-region:no-drag}#bar-name{font-weight:600}
.wrap{min-height:100vh;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:16px;padding:56px 24px 32px}
main,section{width:100%;max-width:420px;background:var(--card);border-radius:22px;box-shadow:0 0 0 1px var(--line)}
main{padding:32px}section{padding:20px 24px}
#mark{display:block;width:72px;height:72px;margin:0 0 16px -7px}
h1{margin:0;font-size:26px;line-height:1.2;font-weight:750;letter-spacing:-.015em;overflow-wrap:anywhere;text-wrap:balance}
h2{margin:0 0 4px;font-size:14px;font-weight:600}
p{margin:8px 0 0;color:var(--ink2);overflow-wrap:anywhere;text-wrap:pretty}
form{display:grid;gap:16px;margin:24px 0 0}
.field{display:grid;gap:6px}label{font-size:14px;font-weight:600}label span{font-weight:400;color:var(--ink3)}
input{width:100%;height:46px;border:1px solid var(--field);border-radius:12px;padding:0 14px;font:inherit;background:var(--card);color:var(--ink)}
input[aria-invalid]{border-color:var(--bad)}
input[name=code]{height:56px;font-size:26px;font-weight:600;letter-spacing:.28em;font-variant-numeric:tabular-nums;padding-left:20px}
button{font:inherit;cursor:pointer;color:inherit}button:disabled{cursor:default}
.go{height:46px;border:0;border-radius:12px;font-weight:650;width:100%;background:var(--go);color:#fff}.go:disabled{opacity:.6}
.plain{height:32px;padding:0 12px;border:1px solid var(--line);border-radius:10px;background:var(--card)}
.link{background:none;border:0;padding:0;min-height:36px;font-size:14px;color:var(--go-ink);text-decoration:underline;text-underline-offset:3px}
.link:disabled{color:var(--ink3);text-decoration:none}
.more{display:flex;flex-wrap:wrap;column-gap:20px;align-items:center;margin-top:12px;color:var(--ink3);font-size:14px}.more:empty{display:none}
#host{font-weight:600;color:var(--ink2);overflow-wrap:anywhere}#host:has(~ .link ~ .link){flex-basis:100%}
:is(input,button,summary):focus-visible{outline:2px solid var(--go-ink);outline-offset:2px}
.err,.note{margin:16px 0 0;padding:12px 14px;border-radius:12px;color:var(--ink);box-shadow:inset 0 0 0 1px var(--line)}
.err{color:var(--bad);font-weight:550;box-shadow:inset 0 0 0 1px currentColor}
details{margin-top:12px;border-top:1px solid var(--line);padding-top:12px}summary{cursor:pointer;font-size:14px;min-height:28px;color:var(--ink2)}
#pair{grid-template-columns:1fr auto;gap:8px;margin-top:12px}#pair button{height:46px;border-radius:12px}
#status:empty{display:none}#status strong{display:block;color:var(--ink)}
ul{list-style:none;margin:0;padding:0}
li{display:flex;align-items:center;gap:8px;padding:8px 0}li+li{border-top:1px solid var(--line)}
li span{flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
small{display:block;max-width:420px;font-size:13px;color:var(--ink3);text-align:center;text-wrap:pretty}
`;

// How each field is typed: the words come with the step (door.ts DoorField).
const FIELDS = {
  about: { maxLength: 200 },
  address: { autocapitalize: "none", inputMode: "url", maxLength: 300 },
  code: { autocomplete: "one-time-code", inputMode: "numeric", maxLength: 20 },
  email: {
    autocapitalize: "none",
    autocomplete: "email",
    inputMode: "email",
    maxLength: 254,
    type: "email",
  },
  person: { autocomplete: "name", maxLength: 60 },
};

const SCRIPT = `
const api = window.tucanoConnect
const $ = (id) => document.getElementById(id)
const make = (tag, props) => Object.assign(document.createElement(tag), props)
const button = (label, run, cls) => make('button', { type: 'button', textContent: label, className: cls, onclick: run })
let drawn = ''
let step = ''
let busy = false
let timer

function hold(on) {
  busy = on
  for (const b of document.querySelectorAll('main button')) b.disabled = on || b.dataset.wait === 'yes'
  $('door').setAttribute('aria-busy', String(on))
}
async function act(action) {
  if (busy) return
  hold(true)
  if ($('go')) $('go').textContent = t.wait
  try {
    draw(await api.door(action), true)
  } finally {
    hold(false)
  }
}
function field(f, view) {
  const box = make('div', { className: 'field' })
  const input = make('input', { id: f.name, name: f.name, type: 'text', required: f.name !== 'about', spellcheck: false, value: f.value || '' })
  for (const [name, value] of Object.entries(fields[f.name])) input[name] = value
  const label = make('label', { htmlFor: f.name, textContent: f.label })
  if (f.hint) label.append(' ', make('span', { textContent: f.hint }))
  if (view.error && f === view.fields[0]) {
    input.setAttribute('aria-invalid', 'true')
    input.setAttribute('aria-describedby', 'err')
  }
  box.append(label, input)
  return box
}
function link(l) {
  const b = button(l.label, () => act({ do: l.do }), 'link')
  if (l.after) {
    b.dataset.wait = 'yes'
    b.disabled = true
    b.textContent = l.after.text
    timer = setTimeout(() => {
      delete b.dataset.wait
      b.disabled = busy
      b.textContent = l.label
    }, l.after.seconds * 1000)
  }
  return b
}
function draw(view, asked) {
  if (!view) return
  const now = JSON.stringify({ ...view, links: view.links.map((l) => l.do) })
  if (!asked && now === drawn) return
  drawn = now
  clearTimeout(timer)
  const moved = step !== view.title + (view.go ? view.go.do : '')
  step = view.title + (view.go ? view.go.do : '')
  $('title').textContent = view.title
  $('text').textContent = view.text
  $('note').hidden = !view.note
  $('note').textContent = view.note || ''
  $('err').hidden = !view.error
  $('err').textContent = view.error || ''
  $('door').hidden = !view.go
  $('door').replaceChildren(...view.fields.map((f) => field(f, view)))
  if (view.go) $('door').append(make('button', { id: 'go', type: 'submit', className: 'go', textContent: view.go.label }))
  $('door').onsubmit = (e) => {
    e.preventDefault()
    const typed = {}
    for (const f of view.fields) typed[f.name] = $(f.name).value
    return act({ do: view.go.do, ...typed })
  }
  $('more').replaceChildren(...(view.host ? [make('span', { id: 'host', textContent: view.host })] : []), ...view.links.map(link))
  const first = view.fields[0] && $(view.fields[0].name)
  if (first && (moved || view.error || view.note) && !document.body.classList.contains('on-server')) first.focus()
}
async function render() {
  const list = await api.list()
  const open = list.find((s) => s.open)
  document.body.classList.toggle('on-server', !!open)
  // The server's page fills the window: the strips that move it would take the clicks meant for that page.
  document.body.classList.toggle('is-covered', !!open && open.own)
  $('bar-name').textContent = open ? open.name : ''
  $('servers').replaceChildren(...list.map((s) => {
    const li = document.createElement('li')
    li.append(make('span', { textContent: s.name }), button(t.open, () => api.open(s.id), 'plain'), button(t.forget, () => api.forget(s.id), 'plain'))
    return li
  }))
  $('known').hidden = list.length === 0
  if (!busy) draw(await api.door({}))
}
function say(title, detail) {
  $('status').replaceChildren(...(title ? [make('strong', { textContent: title })] : []), detail || '')
}
$('pair').onsubmit = async (e) => {
  e.preventDefault()
  $('connect').disabled = true
  say('', t.connecting)
  try {
    const r = await api.pair($('link').value)
    if (r.result === 'paired' || r.result === 'invite') {
      $('link').value = ''
      $('with-link').open = false
    }
    say(r.title, r.detail)
  } finally {
    $('connect').disabled = false
  }
}
$('back').onclick = () => api.back()
api.onChanged(render)
if (mark) {
  const dots = Uint8ClampedArray.from(atob(mark.dots), (c) => c.charCodeAt(0))
  $('mark').getContext('2d').putImageData(new ImageData(dots, mark.side, mark.side), 0, 0)
}
void render()
`;

function markup(page: ConnectPage): string {
  const side = page.mark?.side ?? 0;
  const mark = page.mark
    ? `<canvas id="mark" width="${side}" height="${side}" aria-hidden="true"></canvas>`
    : "";
  const link = esc(L("main.connect.link"));
  return [
    `<div id="top"></div><div id="bar"><button id="back" type="button" class="plain">${esc(L("main.connect.back"))}</button><span id="bar-name"></span></div>`,
    `<div class="wrap"><main>${mark}<h1 id="title"></h1><p id="text"></p><p class="note" id="note" role="alert" hidden></p><p class="err" id="err" role="alert" hidden></p>`,
    `<form id="door"></form><div class="more" id="more"></div>`,
    `<details id="with-link"><summary>${esc(L("main.connect.haveLink"))}</summary><p>${esc(L("main.connect.lead"))}</p>`,
    `<form id="pair"><input id="link" type="password" aria-label="${link}" placeholder="${link}" autocomplete="off" spellcheck="false" required><button id="connect" type="submit" class="plain">${esc(L("main.servers.connect"))}</button></form>`,
    `<p id="status" role="status" aria-live="polite"></p></details></main>`,
    `<section id="known" hidden><h2>${esc(L("main.connect.servers"))}</h2><ul id="servers"></ul></section>`,
    page.localKept ? `<small>${esc(L("main.connect.localKept"))}</small>` : "",
    "</div>",
  ].join("\n");
}

export function connectPage(page: ConnectPage): string {
  const words = {
    connecting: L("main.connect.connecting"),
    forget: L("main.servers.forget"),
    open: L("main.connect.open"),
    wait: L("main.connect.wait"),
  };
  return [
    `<!doctype html><html lang="${esc(tagOf(page.lang))}"><head><meta charset="utf-8"><title>${esc(PRODUCT.displayName)}</title><style>${style(page.mac)}</style></head>`,
    `<body>${markup(page)}`,
    `<script>const t = ${inScript(words)}\nconst fields = ${inScript(FIELDS)}\nconst mark = ${inScript(page.mark ?? null)}\n${SCRIPT}</script></body></html>`,
  ].join("\n");
}
