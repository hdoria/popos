import { useCallback, useEffect, useRef, useState } from "react";
import type { RefCallback } from "react";

import { getState, useStore } from "../../store";

// What Tab stops at. A title or a row takes the focus only from code.
const STOP =
  ':is(a[href], button, input, select, textarea, [tabindex]):not(:disabled, [tabindex="-1"])';

interface OpenSheet {
  // What had the focus as it opened.
  opener: Element | null;
  // The sheet open then: the one under this one, or the one that turned into it.
  before: OpenSheet | undefined;
}
// Newest last: Tab and Esc belong to the one on top only.
const openSheets: OpenSheet[] = [];

// A window of the whole app (Modal) opens over a sheet, and keeps its own focus.
const isInModal = (el: Element | null): boolean =>
  el?.closest('[aria-modal="true"]:not(.lv-sheet__box)') instanceof HTMLElement;

const isLost = (): boolean => document.activeElement === document.body;

const keepTab = (box: HTMLElement, event: KeyboardEvent): void => {
  const here = document.activeElement;
  // In the order of the page, with where the focus is even when Tab wouldn't
  // stop there.
  const around = [...box.querySelectorAll<HTMLElement>("*")].filter(
    (el) => el === here || el.matches(STOP)
  );
  const at = around.findIndex((el) => el.isSameNode(here));
  if (at !== -1 && around[at + (event.shiftKey ? -1 : 1)]) {
    // From one to the next inside the sheet, the browser goes by itself.
    return;
  }
  event.preventDefault();
  around.at(event.shiftKey ? -1 : 0)?.focus();
};

// Follows Enter from when a sheet opens, and returns what to call as it closes.
// An Enter still held down then would press what has the focus by now, as a rule
// what opened the sheet, and open it again: until it is let go, it does nothing.
// Space needs none of this: it presses a button only as it is let go.
const followEnter = (): (() => void) => {
  let isDown = false;
  let isClosed = false;
  const stop = (): void => {
    window.removeEventListener("keydown", onEnter, true);
    window.removeEventListener("keyup", onEnter, true);
  };
  const onEnter = (event: KeyboardEvent): void => {
    if (event.key !== "Enter") {
      return;
    }
    if (isClosed && event.repeat) {
      event.preventDefault();
      // Nor does it get to the page: a message field sends its draft with Enter.
      event.stopPropagation();
      return;
    }
    isDown = event.type === "keydown";
    if (isClosed) {
      // Let go, or pressed again after it was let go in another program.
      stop();
    }
  };
  window.addEventListener("keydown", onEnter, true);
  window.addEventListener("keyup", onEnter, true);
  return () => {
    isClosed = true;
    if (!isDown) {
      stop();
    }
  };
};

// What opened the sheet may have gone with the one that turned into it: then it
// goes to what opened that one. Whoever is elsewhere by now stays there.
const giveBack = (closed: OpenSheet): void => {
  let sheet: OpenSheet | undefined = closed;
  while (sheet && isLost() && !openSheets.includes(sheet)) {
    if (sheet.opener instanceof HTMLElement) {
      sheet.opener.focus();
    }
    sheet = sheet.before;
  }
};

// The keyboard in a sheet, as Modal does for the windows of the whole app. What
// this returns goes on the sheet's box: as it opens, the focus goes to what
// asks for it (`autoFocus`), or to the title, which needs `tabIndex={-1}`; Tab
// stays inside; Esc asks to close it, as a click beside it does; and as it
// closes, the focus goes back to what opened it.
export function useSheetFocus(onClose: () => void): RefCallback<HTMLElement> {
  // Read before the box is on the page: `autoFocus` acts as it gets there.
  // oxlint-disable-next-line react/hook-use-state -- it never changes
  const [sheet] = useState<OpenSheet>(() => ({
    before: openSheets.at(-1),
    opener: typeof document === "undefined" ? null : document.activeElement,
  }));
  const shown = useRef<HTMLElement>(null);
  // The one given last: each time the page is drawn, it may be another.
  const close = useRef(onClose);
  useEffect(() => {
    close.current = onClose;
  }, [onClose]);
  // A sheet may open under a window of the whole app (a service's sign-in turns
  // the sheet into the next one): it takes the focus once that window goes.
  const covered = useStore((s) => s.dialog !== null);
  useEffect(() => {
    if (!covered && isLost() && openSheets.at(-1) === sheet) {
      shown.current?.querySelector("h2")?.focus();
    }
  }, [covered, sheet]);
  return useCallback(
    (box: HTMLElement) => {
      const onKey = (event: KeyboardEvent): void => {
        const here = document.activeElement;
        if (
          event.defaultPrevented ||
          openSheets.at(-1) !== sheet ||
          isInModal(here)
        ) {
          return;
        }
        if (event.key === "Tab") {
          keepTab(box, event);
        } else if (event.key === "Escape") {
          // Not the one that gives up on a character being composed, nor one
          // still held down since it closed what was over the sheet, nor one
          // for a window over it that didn't hear it: the search only does with
          // the focus in its field.
          if (
            !event.isComposing &&
            !event.repeat &&
            getState().dialog === null
          ) {
            event.preventDefault();
            close.current();
          }
        } else if (
          event.key === "Enter" &&
          event.repeat &&
          here?.matches("button") === true
        ) {
          // Still held down since it opened the sheet: it would press the button
          // that has the focus now, close the sheet and open it again.
          event.preventDefault();
        }
      };
      const letEnterGo = followEnter();
      shown.current = box;
      openSheets.push(sheet);
      window.addEventListener("keydown", onKey);
      const here = document.activeElement;
      if (!box.contains(here) && !isInModal(here)) {
        box.querySelector("h2")?.focus();
      }
      return () => {
        window.removeEventListener("keydown", onKey);
        letEnterGo();
        shown.current = null;
        openSheets.splice(openSheets.indexOf(sheet), 1);
        // Once the page is drawn without it, and with what comes in its place.
        queueMicrotask(() => {
          giveBack(sheet);
        });
      };
    },
    [sheet]
  );
}
