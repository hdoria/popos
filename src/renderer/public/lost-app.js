// What the app needs to open, asked for again when the network loses it. Without
// one of its files the browser runs none of the app, and the page would stay as
// it was until someone reloaded it by hand. So this is a file apart, read before
// the others and with nothing of the app's in it. Once the app has opened, this
// is over: lost-styles.ts and ScreenGuard.tsx see to what gets lost later.
//
// It loads the whole page again, not the file alone: a server that has moved to
// another version has files of other names, and the bridge has to run before the
// app. The server has the browser keep this file (src/server/app-files.ts), or a
// network that loses the bridge would lose it too.
(() => {
  // How many times in a row the page opened without all it needs, in the tab,
  // which keeps it from one load to the next.
  const TRIES = "tucano:opening-tries";
  // How long before each new load. After the last one, only the network coming
  // back or the person loads the page.
  const WAITS_MS = [1000, 2000, 4000, 8000, 16_000];
  const ANSWER_MS = 5000;
  // Requests with no answer before the page says that it is waiting.
  const PATIENCE = 4;
  // What says that the server is there without being the page: a sign-in that
  // ended, a refusal, and a proxy in front of it that takes no HEAD.
  const THERE = new Set([401, 403, 405, 501]);
  const WORDS = new Map([
    [
      "en",
      {
        lost: "Part of it didn't arrive. Check your connection and reload the page.",
        reload: "Reload",
        title: "The page didn't open.",
        waiting:
          "Waiting for the server to answer. The page reloads on its own.",
      },
    ],
    [
      "pt",
      {
        lost: "Uma parte dela não chegou. Confira sua conexão e recarregue a página.",
        reload: "Recarregar",
        title: "Não deu pra abrir a página.",
        waiting: "Esperando o servidor responder. A página recarrega sozinha.",
      },
    ],
    [
      "tr",
      {
        lost: "Bir kısmı gelmedi. Bağlantını kontrol et ve sayfayı yenile.",
        reload: "Yenile",
        title: "Sayfa açılmadı.",
        waiting:
          "Sunucunun yanıt vermesi bekleniyor. Sayfa kendiliğinden yenilenecek.",
      },
    ],
  ]);
  const home = new URL("./", location.href).href;

  // The page has all it needs, or lost something: either way, what comes after
  // changes nothing.
  let known = false;
  let asking = false;
  let unanswered = 0;
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let timer;
  let said = false;
  // What the browser said that it lost.
  /** @type {WeakSet<EventTarget>} */
  const lost = new WeakSet();

  // The app's own script, which fails with any file it imports, and the bridge
  // it talks to the server through. An extension or a proxy may put others in
  // the page, and the app opens without them.
  /** @type {(target: EventTarget | null) => target is HTMLScriptElement} */
  const isNeeded = (target) =>
    target instanceof HTMLScriptElement &&
    target.src.startsWith(home) &&
    (target.type === "module" || target.src.startsWith(`${home}tucano-web.js`));

  // Whether the tab really kept the count: some browsers refuse, some have no
  // room, and without it nothing would stop the page from loading for ever.
  /** @type {(tries: number) => boolean} */
  const keep = (tries) => {
    try {
      sessionStorage.setItem(TRIES, String(tries));
      return sessionStorage.getItem(TRIES) === String(tries);
    } catch {
      return false;
    }
  };
  const triesBefore = () => {
    try {
      return Number(sessionStorage.getItem(TRIES));
    } catch {
      return WAITS_MS.length;
    }
  };

  // Any answer that loading the page would show: a refusal too, or a sign-in on
  // another site.
  const isServerThere = async () => {
    try {
      const { ok, status, type } = await fetch(home, {
        cache: "no-store",
        method: "HEAD",
        redirect: "manual",
        signal: AbortSignal.timeout(ANSWER_MS),
      });
      return ok || THERE.has(status) || type === "opaqueredirect";
    } catch {
      return false;
    }
  };
  // The lost files that the page names ahead, asked for again before it loads.
  // WebKit kept that it lost one, and lost it again in each new load without
  // asking the network (webkit.org/b/270357, mended in October 2026). Whole, so
  // that the new load finds them in the browser. The others may still be on
  // their way, and on a slow network asking for them too would hold all back.
  /** @type {() => Promise<boolean>} */
  const bringLost = async () => {
    /** @type {NodeListOf<HTMLLinkElement>} */
    const ahead = document.querySelectorAll("link[rel=modulepreload]");
    const files = await Promise.allSettled(
      [...ahead]
        .filter((link) => lost.has(link))
        .map(async ({ href }) => {
          const file = await fetch(href, {
            cache: "reload",
            signal: AbortSignal.timeout(ANSWER_MS),
          });
          if (!file.ok) {
            throw new Error(`${file.status} for ${href}`);
          }
          await file.arrayBuffer();
        })
    );
    return files.every(({ status }) => status === "fulfilled");
  };
  // In the browser's language: the one chosen in the app is kept in the server.
  // The app's styles may be among what was lost, and it reads well without them.
  /** @type {(waiting: boolean, onReload: () => Promise<void>) => HTMLElement} */
  const messageOf = (waiting, onReload) => {
    const [code] = navigator.language.split("-");
    const lang = WORDS.has(code) ? code : "en";
    const words = WORDS.get(lang);
    const box = document.createElement("div");
    box.lang = lang;
    box.setAttribute("role", "alert");
    box.style.cssText =
      "position:fixed;inset:0;overflow:auto;display:grid;place-content:center;justify-items:center;gap:14px;padding:24px;font-family:var(--font,system-ui);text-align:center";
    const title = document.createElement("h1");
    title.style.cssText = "margin:0;font-size:18px;font-weight:600";
    title.textContent = words.title;
    const text = document.createElement("p");
    text.style.cssText = "max-width:400px;margin:0;color:var(--text-2,inherit)";
    text.textContent = waiting ? words.waiting : words.lost;
    const button = document.createElement("button");
    button.type = "button";
    button.className = "btn btn--primary";
    button.textContent = words.reload;
    button.addEventListener("click", () => {
      text.textContent = words.waiting;
      void onReload();
    });
    box.append(title, text, button);
    return box;
  };
  /** @type {(waiting: boolean, onReload: () => Promise<void>) => void} */
  const say = (waiting, onReload) => {
    // It says one thing already, and a press on its button changes it.
    if (said) {
      return;
    }
    said = true;
    const put = () => {
      document.body.replaceChildren(messageOf(waiting, onReload));
    };
    // The bridge is lost before the page has a body.
    if (document.readyState === "loading") {
      document.addEventListener("DOMContentLoaded", put, { once: true });
    } else {
      put();
    }
  };

  // Loaded only once the server answers: without network, the page would give
  // way to the browser's own error, and nothing here would bring it back.
  const ask = async () => {
    if (asking) {
      return;
    }
    asking = true;
    clearTimeout(timer);
    // Without one of the files the page loads all the same, unless the server
    // went away again meanwhile.
    if (
      (await isServerThere()) &&
      ((await bringLost()) || (await isServerThere()))
    ) {
      location.reload();
      return;
    }
    asking = false;
    timer = setTimeout(
      () => {
        void ask();
      },
      WAITS_MS[Math.min(unanswered, WAITS_MS.length - 1)]
    );
    unanswered += 1;
    if (unanswered === PATIENCE) {
      say(true, ask);
    }
  };

  document.addEventListener(
    "error",
    ({ target }) => {
      if (target !== null) {
        lost.add(target);
      }
      if (known || !isNeeded(target)) {
        return;
      }
      known = true;
      const tries = triesBefore();
      const wait = WAITS_MS[tries];
      if (wait !== undefined && keep(tries + 1)) {
        timer = setTimeout(() => {
          void ask();
        }, wait);
      } else {
        say(false, ask);
      }
      window.addEventListener("online", () => {
        unanswered = 0;
        void ask();
      });
    },
    true
  );
  // This comes once the app has run, and also when it ran into a mistake of its
  // own, which loading the page again wouldn't change.
  document.addEventListener(
    "load",
    ({ target }) => {
      if (known || !isNeeded(target) || target.type !== "module") {
        return;
      }
      known = true;
      try {
        sessionStorage.removeItem(TRIES);
      } catch {
        // Nothing was kept there.
      }
    },
    true
  );
})();
