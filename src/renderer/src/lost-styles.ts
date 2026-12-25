// Styles that the network lost, asked for again. The browser asks for the app's
// own once a page, and Vite for each screen's: without this, the app, or the
// next screen that shares the file, would stay without them.

// How long before each new request. After the last one, a file that is really
// gone is left alone until the network drops and comes back.
const WAITS_MS = [1000, 2000, 4000, 8000, 16_000];

// The ones still missing, and which attempt each link was.
const missing = new Set<HTMLLinkElement>();
let attempts = new WeakMap<HTMLLinkElement, number>();

const askAgain = (lost: HTMLLinkElement, attempt: number): void => {
  // The network came back during the wait, and it was asked for then.
  if (!missing.delete(lost)) {
    return;
  }
  const link = document.createElement("link");
  link.crossOrigin = lost.crossOrigin;
  link.href = lost.href;
  link.rel = "stylesheet";
  attempts.set(link, attempt);
  // In the same place, for the order of the styles, and only then without the
  // one before, which may still be worth something.
  const dropBefore = (): void => {
    lost.remove();
  };
  link.addEventListener("load", dropBefore);
  link.addEventListener("error", dropBefore);
  lost.after(link);
};

// Both the first look and the browser's own word can find the same one.
const noteLost = (link: HTMLLinkElement): void => {
  if (missing.has(link)) {
    return;
  }
  missing.add(link);
  const attempt = attempts.get(link) ?? 0;
  const wait = WAITS_MS[attempt];
  if (wait !== undefined) {
    setTimeout(askAgain, wait, link, attempt + 1);
  }
};

// One still on its way has no sheet yet: Safari runs the app before it comes,
// and the listener below hears if it is lost. One that was lost has a sheet
// with no rules, which some browsers refuse to read.
const wasLost = ({ sheet }: HTMLLinkElement): boolean => {
  if (sheet === null) {
    return false;
  }
  try {
    return sheet.cssRules.length === 0;
  } catch {
    return true;
  }
};

export const askLostStylesAgain = (): void => {
  // The app's own were asked for before this runs.
  for (const link of document.querySelectorAll<HTMLLinkElement>(
    'link[rel="stylesheet"]'
  )) {
    if (wasLost(link)) {
      noteLost(link);
    }
  }
  document.addEventListener(
    "error",
    ({ target }) => {
      if (target instanceof HTMLLinkElement && target.rel === "stylesheet") {
        noteLost(target);
      }
    },
    true
  );
  window.addEventListener("online", () => {
    // From the first wait again, for one already asked for too: it may still be
    // lost to the drop that just ended.
    attempts = new WeakMap();
    for (const link of missing) {
      askAgain(link, 0);
    }
  });
};
