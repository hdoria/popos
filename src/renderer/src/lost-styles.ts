// A screen's styles that the network lost, asked for once more. Vite asks for
// each file once a page: without this, the next screen that shares the file
// would open without its styles.
const AGAIN_MS = 1000;

export const askLostStylesAgain = (): void => {
  document.addEventListener(
    "error",
    ({ target }) => {
      if (
        !(target instanceof HTMLLinkElement) ||
        target.rel !== "stylesheet" ||
        target.dataset.again !== undefined
      ) {
        return;
      }
      setTimeout(() => {
        const link = document.createElement("link");
        link.crossOrigin = target.crossOrigin;
        link.dataset.again = "";
        link.href = target.href;
        link.rel = "stylesheet";
        target.after(link);
      }, AGAIN_MS);
    },
    true
  );
};
