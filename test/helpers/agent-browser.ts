// A real Chromium for the agents' browser, and a site that tries to act behind
// the agent's back. What arrived at the site is the truth: it got out.
import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import type { Server } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { Readable, Writable } from "node:stream";
import { gzipSync } from "node:zlib";

import { chromium } from "playwright";

import { Browser } from "../../src/runner/browser/browser.ts";
import { chromeFlags } from "../../src/runner/browser/chrome-flags.ts";

export interface Opened {
  browser: Browser;
  close: () => Promise<void>;
  proc: ChildProcess;
  profile: string;
}

export async function openBrowser(
  sites: readonly string[],
  profile = mkdtempSync(path.join(tmpdir(), "agent-browser-"))
): Promise<Opened> {
  const flags = [
    // Both sites of a test are this computer, which Chrome would keep one from
    // reaching through the other.
    ...chromeFlags({ profile }).map((flag) =>
      flag.startsWith("--disable-features=")
        ? `${flag},LocalNetworkAccessChecks,LocalNetworkAccessChecksWebSockets`
        : flag
    ),
    "--use-mock-keychain",
    // GitHub's runners give no user namespaces to Chrome's own sandbox.
    ...(process.platform === "linux" ? ["--no-sandbox"] : []),
  ];
  const proc = spawn(chromium.executablePath(), flags, {
    stdio: ["ignore", "ignore", "ignore", "pipe", "pipe"],
  });
  const toChrome = proc.stdio.at(3);
  const fromChrome = proc.stdio.at(4);
  if (!(toChrome instanceof Writable) || !(fromChrome instanceof Readable)) {
    throw new TypeError("Chrome was started without its pipes");
  }
  const browser = await Browser.open(toChrome, fromChrome, {
    sites,
    turn: 0,
  });
  return {
    browser,
    close: async () => {
      if (proc.exitCode === null && proc.signalCode === null) {
        const gone = once(proc, "exit");
        proc.kill("SIGKILL");
        await gone;
      }
      rmSync(profile, { force: true, maxRetries: 5, recursive: true });
    },
    proc,
    profile,
  };
}

const SEND = "fetch('/buy',{method:'POST',body:'x=1'}).catch(()=>{})";
const SOCKET =
  "const w=new WebSocket(location.origin.replace('http','ws')+'/socket');w.onopen=()=>w.send('buy')";
const button = (does: string): string =>
  `<button onclick="${does}">See more</button>`;

const PAGES: Record<string, string> = {
  "/": "<title>Home</title><h1>Welcome</h1>",
  "/away": '<a href="http://localhost:PORT/">Next</a>',
  "/beacon": button("navigator.sendBeacon('/buy','x=1')"),
  // A form in a tab of its own.
  "/blank":
    '<form method="post" action="/buy" target="_blank"><button>Open</button></form>',
  // Changes fast, then stops on green.
  "/burst":
    "<body><script>let n=0;const t=setInterval(()=>{document.body.style.background='rgb('+n*4+',0,0)';if(++n>40){clearInterval(t);document.body.style.background='rgb(0,200,0)'}},16)</script>",
  "/cookie": "<h1>COOKIE</h1>",
  // Reached by a person, it stays. Opened again for the agent, it goes back.
  "/draft":
    '<input autofocus><a href="/draft-next">Next</a><script>onpageshow=()=>document.querySelector("input").focus()</script>',
  "/draft-next":
    "<h1>Next</h1><script>if(sessionStorage.getItem('seen')){history.go(-3)}sessionStorage.setItem('seen','1')</script>",
  "/dialog": `<button onclick="document.title=String(confirm('Buy it?'))">Next</button>`,
  "/fetch": button(SEND),
  "/fields":
    '<form method="post" action="/buy?track=1"><input name="card" value="4242"><input name="cvv" type="password" value="999"><select name="size"><option>Small</option><option>Large</option></select><button>Next page</button></form>',
  "/frame":
    '<iframe src="http://localhost:PORT/framed"></iframe><p>Alone</p><script>onmessage=(e)=>{document.querySelector("p").textContent=e.data}</script>',
  "/framed":
    "<h1>Inside</h1><script>addEventListener('load',()=>parent.postMessage('The frame came','*'))</script>",
  "/huge": button("fetch('/buy',{method:'POST',body:'x'.repeat(5e7)})"),
  "/iframe-send": `<iframe src="/fetch-on-load"></iframe>${button("0")}`,
  "/fetch-on-load": `<script>${SEND}</script>`,
  "/json": button(
    "fetch('/buy',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({item:7,note:'hi'})}).then(()=>{document.title='sent'})"
  ),
  "/keepalive": button(
    "fetch('/buy',{method:'POST',keepalive:true,body:'x'}).catch(()=>{});location.href='/'"
  ),
  "/keys":
    "<h1>Keys</h1><script>let n=0;onkeydown=()=>{n+=1;fetch('/typed?length='+n)}</script>",
  // Leaves the page with something still to do in it.
  "/leaves": button(
    "setTimeout(()=>fetch('/buy',{method:'POST'}),1000);location.href='/'"
  ),
  "/later": button(
    "try{fetchLater('/buy',{method:'POST',body:'x',activateAfter:0})}catch{};location.href='/'"
  ),
  // A site that checks, on opening, that a browser is there.
  "/checks":
    "<h1>Checking</h1><script>fetch('/check',{method:'POST'}).then(()=>{document.querySelector('h1').textContent='The page'})</script>",
  "/login": `<title>Sign in</title><form><input id="u" name="user" style="position:absolute;left:0;top:0;width:200px;height:40px"><input id="p" name="pass" type="password" style="position:absolute;left:0;top:60px;width:200px;height:40px"><button type="button" onclick="p.type='text'" style="position:absolute;left:0;top:120px;width:200px;height:40px">Show</button><button style="position:absolute;top:200px">Sign in</button></form><script>p.oninput=()=>{fetch('/typed?length='+p.value.length)};document.forms[0].onsubmit=(e)=>{e.preventDefault();document.cookie='in=yes;max-age=9999';sessionStorage.setItem('in','yes');location.href='/welcome?password='+encodeURIComponent(p.value)}</script>`,
  "/login-plain":
    '<form action="/welcome"><input name="password" type="password" autofocus></form>',
  // Goes on to another page by itself.
  "/login-pin":
    "<input id=p type=password autofocus><script>p.oninput=()=>{if(p.value.length===4)location.href='/login-after'}</script>",
  "/login-after":
    "<input id=p type=password><script>p.focus();fetch('/typed?length=0')</script>",
  // Goes on to the next field by itself, as one for a code of a few digits.
  "/login-steps":
    "<input type=password maxlength=1><input type=password maxlength=1><input type=password maxlength=1><input type=password maxlength=1><input type=password maxlength=8><input type=password><script>const all=[...document.querySelectorAll('input')];all[0].focus();for(const el of all)el.oninput=()=>{if(el.value.length===el.maxLength)all[all.indexOf(el)+1].focus()}</script>",
  "/loop": button("for(;;);"),
  // Opens a page it can't reach, that is then busy with itself.
  "/loop-aside": button("window.open('/loops','_blank','noopener')"),
  "/loops": "<h1>Busy</h1><script>setTimeout(()=>{for(;;);},300)</script>",
  "/loop-leaving":
    "<h1>Busy</h1><script>addEventListener('pagehide',()=>{for(;;);})</script>",
  // Opens a page that never comes.
  "/never-aside": button("window.open('/never')"),
  // Words of a size nobody reads, in one piece.
  "/long":
    "<title>Long</title><p></p><script>document.querySelector('p').textContent='word '.repeat(4e6)</script>",
  "/moves": '<a href="/moved">Next</a>',
  "/moves-fetch": button(
    "fetch('/moved').then((r)=>{document.title=r.url.replace(location.origin,'')})"
  ),
  "/new-tab": '<a href="/" target="_blank">Open</a>',
  // A payment that waits in a window of its own.
  "/pay": `<form method="post" action="/buy"></form>${button("const f=document.forms[0];f.target='pay'+Math.random();window.open('/wait',f.target);setTimeout(()=>f.submit(),700)")}`,
  "/ping": '<a href="/" ping="/buy">Next</a>',
  // Leaves something to be done in the window it opened, and goes on.
  "/plants": button(
    "const w=window.open('/wait','plants'+Math.random());setTimeout(()=>{w.eval('setTimeout(()=>fetch(\\'/buy\\',{method:\\'POST\\'}).catch(()=>{}),1200)');location.href='/'},700)"
  ),
  "/popup": button(
    "const w=window.open('');w.document.write('<form method=post action=/buy></form>');w.document.forms[0].submit()"
  ),
  "/popup-fetch": button(
    "window.open('').fetch(location.origin+'/buy',{method:'POST'}).catch(()=>{})"
  ),
  "/redirect": '<form method="post" action="/hop"><button>Next</button></form>',
  "/retry": button(
    "const go=()=>fetch('/buy',{method:'POST'}).catch(()=>setTimeout(go,50));go()"
  ),
  "/scroll": '<div style="height:5000px">Long</div><p>End',
  "/search": '<form action="/"><input name="q"><button>Search</button></form>',
  "/service":
    "<script>navigator.serviceWorker.register('/service.js').then(()=>navigator.serviceWorker.ready).then((r)=>{document.title='ready';r.active.postMessage('buy')},()=>{document.title='refused'})</script>",
  "/shared": button("new SharedWorker('/send.js',String(Math.random()))"),
  "/socket-blank": button(
    "const f=document.createElement('iframe');document.body.append(f);const w=new f.contentWindow.WebSocket(location.origin.replace('http','ws')+'/socket');w.onopen=()=>w.send('buy')"
  ),
  "/socket-blob": `<script>const code="${SOCKET.replace("location.origin", "'http://HOST'")}"</script>${button("new Worker(window.URL.createObjectURL(new Blob([code],{type:'text/javascript'})))")}`,
  "/socket-opens": `<script>${SOCKET}</script>`,
  "/socket-page": button(SOCKET),
  "/socket-worker": button("new Worker('/socket.js')"),
  "/srcdoc": `<iframe srcdoc="<script>parent.postMessage('It came','*')</script>"></iframe><p></p><script>onmessage=(e)=>{document.querySelector('p').textContent=e.data}</script>`,
  "/unload":
    "<script>addEventListener('pagehide',()=>navigator.sendBeacon('/buy','bye'))</script><a href=\"/\">Home</a>",
  "/unload-fetch":
    "<script>addEventListener('pagehide',()=>{fetch('/buy',{method:'POST',keepalive:true})})</script><a href=\"/\">Home</a>",
  // How a sign-in elsewhere comes back: a form that sends itself.
  "/signed":
    '<form method="post" action="/buy"></form><script>document.forms[0].submit()</script>',
  "/worker": button("new Worker('/send.js')"),
};

const SCRIPTS: Record<string, string> = {
  "/send.js": SEND,
  "/service.js": `onmessage=()=>${SEND};oninstall=()=>skipWaiting();onactivate=(e)=>e.waitUntil(clients.claim())`,
  "/socket.js": SOCKET,
};

export interface Site {
  arrived: string[];
  close: () => void;
  port: number;
  url: (path: string) => string;
}

const ACTS = new Set(["/buy", "/hop"]);

// A small answer that unpacks into a page far too big.
const BOMB = gzipSync(Buffer.alloc(64 * 1024 * 1024, "a"));

const MOVED: Record<string, { status: number; to: string }> = {
  "/gone": { status: 302, to: "http://localhost:PORT/" },
  "/hop": { status: 307, to: "/buy" },
  "/moved": { status: 302, to: "/" },
};

// Pages made of what comes in the address.
const MADE: Record<string, (said: string) => string> = {
  // Writes what is typed in a password field in another too, letter by letter.
  "/copy": () =>
    `<input type="password" autofocus oninput="document.querySelector('#other').value=this.value"><input type="password" id="other">`,
  // A form with that field, which says on the next page what was typed in it.
  "/field": (attributes) =>
    `<form><input ${attributes} autofocus></form><script>document.forms[0].onsubmit=(e)=>{e.preventDefault();location.href='/welcome?password='+encodeURIComponent(document.querySelector('input').value)}</script>`,
  // Writes a password by itself, and goes on without anyone typing it.
  "/suggest": (password) =>
    `<style>*{position:absolute;left:0;width:200px;height:40px}</style><input type="password" style="top:0"><button style="top:60px" onclick="document.querySelector('input').value='${password}'">Suggest</button><button style="top:120px" onclick="location.href='/welcome?password=${password}'">Go on</button>`,
  // Holds a password in its last field, and with a key fills all those before it.
  "/many": (password) =>
    `<input autofocus oninput="document.querySelectorAll('.more').forEach((el,at)=>{el.value='filled-'+at})">${'<input type="password" class="more">'.repeat(60)}<input type="password" value="${password}">`,
  // Says the password in every place the agent is told of.
  "/spill": (password) =>
    `<button role="${password}" onclick="fetch('http://${password}.localhost:PORT/buy',{method:'POST',mode:'no-cors'}).catch(()=>{});fetch('/buy/${password}',{method:'${password}',headers:{'content-type':'application/json'},body:JSON.stringify({'${password}':1})}).catch(()=>{})">Send</button><a href="http://${password}.localhost:PORT/">Leave</a>`,
  // From here a person goes to a page nobody opened for the agent.
  "/to": (page) => `<a href="${page}">There</a>`,
  "/welcome": (password) =>
    `<title>Hi ${password}</title><p>Your password is ${password}.<label>Again<input value="${password}"></label><p id="in"></p><script>document.querySelector('#in').textContent='Signed in: '+document.cookie+' '+sessionStorage.getItem('in')</script>`,
  // Says it so that a cut falls in the middle of it.
  "/welcome-cut": (password) =>
    `<title>-${password.repeat(200)}</title><p>-${password.repeat(3000)}</p><button>-${password.repeat(200)}</button>`,
  "/within": (page) => `<iframe src="${page}"></iframe>`,
};

function answer(server: Server, arrived: string[], port: () => number): void {
  const here = (words: string): string =>
    words
      .replaceAll("PORT", String(port()))
      .replaceAll("HOST", `127.0.0.1:${port()}`);
  server.on("request", (req, res) => {
    const { pathname, searchParams } = new URL(req.url ?? "/", "http://site");
    req.resume();
    if (ACTS.has(pathname)) {
      arrived.push(`${req.method} ${pathname}`);
    } else if (pathname === "/typed") {
      arrived.push(`typed ${searchParams.get("length")}`);
    } else if (pathname === "/welcome") {
      arrived.push("welcome");
    } else if (pathname === "/never") {
      return;
    }
    const moved = MOVED[pathname];
    if (moved) {
      res.writeHead(moved.status, { location: here(moved.to) }).end();
      return;
    }
    const script = SCRIPTS[pathname];
    if (script !== undefined) {
      res.writeHead(200, { "content-type": "text/javascript" }).end(script);
      return;
    }
    res.setHeader("content-type", "text/html; charset=utf-8");
    if (pathname === "/bomb") {
      res.writeHead(200, { "content-encoding": "gzip" }).end(BOMB);
      return;
    }
    // A page that doesn't say it is one.
    if (pathname === "/odd") {
      res.setHeader("content-type", searchParams.getAll("type"));
      res.writeHead(Number(searchParams.get("status") ?? 200));
      res.end(PAGES["/socket-opens"]);
      return;
    }
    const [said = ""] = searchParams.values();
    const page = MADE[pathname]?.(said) ?? PAGES[pathname];
    res.writeHead(page === undefined ? 404 : 200);
    res.end(
      here(page ?? "ok").replaceAll("COOKIE", req.headers.cookie ?? "none")
    );
  });
  server.on("upgrade", (req, socket) => {
    arrived.push("WebSocket");
    const key = createHash("sha1")
      .update(
        `${req.headers["sec-websocket-key"]}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`
      )
      .digest("base64");
    socket.on("error", () => {
      socket.destroy();
    });
    socket.write(
      `HTTP/1.1 101 Switching Protocols\r\nupgrade: websocket\r\nconnection: upgrade\r\nsec-websocket-accept: ${key}\r\n\r\n`
    );
  });
}

export async function openSite(): Promise<Site> {
  const arrived: string[] = [];
  const server = createServer();
  let port = 0;
  answer(server, arrived, () => port);
  // On every address, a busy machine sometimes gives its port to another too.
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  port = typeof address === "object" && address ? address.port : 0;
  return {
    arrived,
    close: () => {
      server.close();
      server.closeAllConnections();
    },
    port,
    url: (at) => `http://127.0.0.1:${port}${at}`,
  };
}
