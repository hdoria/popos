import { useCallback, useLayoutEffect, useRef } from "react";
import type { RefCallback, RefObject } from "react";

// The rows after this one, then those before it, nearest first.
const neighbors = (row: HTMLElement): HTMLElement[] => {
  const rows = [...(row.parentElement?.children ?? [])].filter(
    (el) => el instanceof HTMLElement
  );
  const at = rows.indexOf(row);
  return [...rows.slice(at + 1), ...rows.slice(0, at).toReversed()];
};

// A row that leaves its list takes the focus with it, and the browser sends
// whoever uses a keyboard or a screen reader back to the top of the page. Here
// the focus goes to the next row instead, or the one before, or the title once
// there is none. They take it only from here (`tabIndex={-1}`), and none is a
// button: an Enter still held down does nothing there. Whoever had already gone
// elsewhere stays where they are.
export function useRowFocus<Title extends HTMLElement>(): {
  row: RefCallback<HTMLElement>;
  title: RefObject<Title | null>;
} {
  const title = useRef<Title>(null);
  const near = useRef<HTMLElement[]>(undefined);
  // React calls what this returns just before it takes the row off the page, the
  // last moment the browser still says where the focus is.
  const row = useCallback(
    (el: HTMLElement) => () => {
      if (el.contains(document.activeElement)) {
        near.current = neighbors(el);
      }
    },
    []
  );
  useLayoutEffect(() => {
    if (near.current === undefined) {
      return;
    }
    const next = near.current.find((el) => el.isConnected) ?? title.current;
    near.current = undefined;
    next?.focus();
  });
  return { row, title };
}
