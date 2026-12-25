// Styles that the network lost, asked for once more. The browser asks for the
// app's own once a page, and Vite for each screen's: without this, the app, or
// the next screen that shares the file, would stay without them.
const AGAIN_MS = 1000;

const askAgain = (lost: HTMLLinkElement): void => {
  setTimeout(() => {
    const link = document.createElement("link");
    link.crossOrigin = lost.crossOrigin;
    link.dataset.again = "";
    link.href = lost.href;
    link.rel = "stylesheet";
    lost.after(link);
  }, AGAIN_MS);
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
      askAgain(link);
    }
  }
  document.addEventListener(
    "error",
    ({ target }) => {
      if (
        target instanceof HTMLLinkElement &&
        target.rel === "stylesheet" &&
        target.dataset.again === undefined
      ) {
        askAgain(target);
      }
    },
    true
  );
};
