// How the browser's Chrome is started. Whoever starts it gives it a pipe each
// way (--remote-debugging-pipe): it reads commands on fd 3 and writes on fd 4.
export const SCREEN = { height: 800, width: 1280 } as const;

interface Options {
  // The folder with the session's cookies, kept between one opening and the next.
  profile: string;
  // The only way out of the box. Without it Chrome connects by itself.
  proxy?: string;
}

export const chromeFlags = ({ profile, proxy }: Options): string[] => [
  `--user-data-dir=${profile}`,
  "--remote-debugging-pipe",
  "--headless=new",
  "--mute-audio",
  `--window-size=${SCREEN.width},${SCREEN.height}`,
  "--no-first-run",
  "--no-default-browser-check",
  "--disable-sync",
  "--disable-extensions",
  "--deny-permission-prompts",
  "--password-store=basic",
  // As in the agents' Chrome of the desktop app (src/core/chrome.ts): sites
  // refuse a sign-in to a browser that says it is driven.
  "--disable-blink-features=AutomationControlled",
  // BackForwardCache: a page left behind would come back with what it was about
  // to do. SharedWorkerExtendedLifetime: one could outlive the pages of whoever
  // had the browser before.
  "--disable-features=Translate,MediaRouter,Prerender2,FetchLaterAPI,BackForwardCache,SharedWorkerExtendedLifetime",
  // Nothing leaves past the proxy.
  "--disable-quic",
  "--force-webrtc-ip-handling-policy=disable_non_proxied_udp",
  ...(proxy === undefined ? [] : [`--proxy-server=${proxy}`]),
  "about:blank",
];
