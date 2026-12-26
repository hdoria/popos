// linkedom keeps no focus. Here it has one, as a browser does: only a button or
// what has a `tabindex` takes it, and what left the page has it no more.
export const keepFocus = ({
  document,
  HTMLElement,
}: Pick<typeof globalThis, "document" | "HTMLElement">): void => {
  let focused: Element | undefined;
  const focusOn = (el: Element): void => {
    focused = el;
  };
  Object.defineProperty(HTMLElement.prototype, "focus", {
    configurable: true,
    value(this: HTMLElement) {
      if (this.matches("button, [tabindex]")) {
        focusOn(this);
      }
    },
  });
  Object.defineProperty(document, "activeElement", {
    configurable: true,
    get: () => (focused?.isConnected === true ? focused : document.body),
  });
};
