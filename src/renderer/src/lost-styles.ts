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

// The browser refuses to read the rules of one that didn't come.
const arrived = ({ sheet }: HTMLLinkElement): boolean => {
  try {
    return sheet !== null && sheet.cssRules.length > 0;
  } catch {
    return false;
  }
};

export const askLostStylesAgain = (): void => {
  // The app's own were asked for before this runs.
  for (const link of document.querySelectorAll<HTMLLinkElement>(
    'link[rel="stylesheet"]'
  )) {
    if (!arrived(link)) {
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
