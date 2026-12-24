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
  const browser = await Browser.open(toChrome, fromChrome, { sites });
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
  "/dialog": `<button onclick="document.title=String(confirm('Buy it?'))">Next</button>`,
  "/fetch": button(SEND),
  "/fields":
    '<form method="post" action="/buy?track=1"><input name="card" value="4242"><input name="cvv" type="password" value="999"><select name="size"><option>Small</option><option>Large</option></select><button>Next page</button></form>',
  "/frame":
    '<iframe src="http://localhost:PORT/framed"></iframe><p>Alone</p><script>onmessage=(e)=>{document.querySelector("p").textContent=e.data}</script>',
  "/framed":
    "<h1>Inside</h1><script>addEventListener('load',()=>parent.postMessage('The frame came','*'))</script>",
  "/iframe-send": `<iframe src="/fetch-on-load"></iframe>${button("0")}`,
  "/fetch-on-load": `<script>${SEND}</script>`,
  "/json": button(
    "fetch('/buy',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({item:7,note:'hi'})}).then(()=>{document.title='sent'})"
  ),
  "/keepalive": button(
    "fetch('/buy',{method:'POST',keepalive:true,body:'x'}).catch(()=>{});location.href='/'"
  ),
  "/later": button(
    "try{fetchLater('/buy',{method:'POST',body:'x',activateAfter:0})}catch{};location.href='/'"
  ),
  // A site that checks, on opening, that a browser is there.
  "/checks":
    "<h1>Checking</h1><script>fetch('/check',{method:'POST'}).then(()=>{document.querySelector('h1').textContent='The page'})</script>",
  "/login": `<title>Sign in</title><form><input id="u" name="user" style="position:absolute;left:0;top:0;width:200px;height:40px"><input id="p" name="pass" type="password" style="position:absolute;left:0;top:60px;width:200px;height:40px"><button type="button" onclick="p.type='text'" style="position:absolute;left:0;top:120px;width:200px;height:40px">Show</button><button style="position:absolute;top:200px">Sign in</button></form><script>p.oninput=()=>{fetch('/typed?length='+p.value.length)};document.forms[0].onsubmit=(e)=>{e.preventDefault();document.cookie='in=yes;max-age=9999';sessionStorage.setItem('in','yes');location.href='/welcome?password='+encodeURIComponent(p.value)}</script>`,
  "/new-tab": '<a href="/" target="_blank">Open</a>',
  "/ping": '<a href="/" ping="/buy">Next</a>',
  "/popup": button(
    "const w=window.open('');w.document.write('<form method=post action=/buy></form>');w.document.forms[0].submit()"
  ),
  "/popup-fetch": button(
    "window.open('').fetch(location.origin+'/buy',{method:'POST'}).catch(()=>{})"
  ),
  "/redirect": '<form method="post" action="/hop"><button>Next</button></form>',
  "/scroll": '<div style="height:5000px">Long</div><p>End',
  "/search": '<form action="/"><input name="q"><button>Search</button></form>',
  "/service":
    "<script>navigator.serviceWorker.register('/service.js').then(()=>navigator.serviceWorker.ready).then(()=>{document.title='ready'})</script><button onclick=\"navigator.serviceWorker.ready.then(r=>r.active.postMessage('buy'))\">See more</button>",
  "/shared": button("new SharedWorker('/send.js',String(Math.random()))"),
  "/socket-blank": button(
    "const f=document.createElement('iframe');document.body.append(f);const w=new f.contentWindow.WebSocket(location.origin.replace('http','ws')+'/socket');w.onopen=()=>w.send('buy')"
  ),
  "/socket-blob": `<script>const code="${SOCKET.replace("location.origin", "'http://HOST'")}"</script>${button("new Worker(window.URL.createObjectURL(new Blob([code],{type:'text/javascript'})))")}`,
  "/socket-page": button(SOCKET),
  "/socket-worker": button("new Worker('/socket.js')"),
  "/unload":
    "<script>addEventListener('pagehide',()=>navigator.sendBeacon('/buy','bye'))</script><a href=\"/\">Home</a>",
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

function answer(server: Server, arrived: string[], port: () => number): void {
  server.on("request", (req, res) => {
    const { pathname, searchParams } = new URL(req.url ?? "/", "http://site");
    req.resume();
    if (ACTS.has(pathname)) {
      arrived.push(`${req.method} ${pathname}`);
    }
    if (pathname === "/typed") {
      arrived.push(`typed ${searchParams.get("length")}`);
    }
    if (pathname === "/hop") {
      res.writeHead(307, { location: "/buy" }).end();
      return;
    }
    if (pathname === "/gone") {
      res.writeHead(302, { location: `http://localhost:${port()}/` }).end();
      return;
    }
    const script = SCRIPTS[pathname];
    if (script !== undefined) {
      res.writeHead(200, { "content-type": "text/javascript" }).end(script);
      return;
    }
    if (pathname === "/welcome") {
      arrived.push("welcome");
      const password = searchParams.get("password") ?? "";
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(
        `<title>Hi ${password}</title><p>Your password is ${password}.<label>Again<input value="${password}"></label><p id="in"></p><script>document.querySelector('#in').textContent='Signed in: '+document.cookie+' '+sessionStorage.getItem('in')</script>`
      );
      return;
    }
    // From here a person goes to a page nobody opened for the agent.
    const page =
      pathname === "/to"
        ? `<a href="${searchParams.get("page")}">There</a>`
        : PAGES[pathname];
    res.writeHead(page === undefined ? 404 : 200, {
      "content-type": "text/html; charset=utf-8",
    });
    res.end(
      (page ?? "ok")
        .replaceAll("PORT", String(port()))
        .replaceAll("HOST", `127.0.0.1:${port()}`)
        .replaceAll("COOKIE", req.headers.cookie ?? "none")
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
  server.listen(0);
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
