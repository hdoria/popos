// The keyboard of a group where one option is picked. The options are buttons with the role of a radio, and to a button
// the browser gives none of a radio's keys. Tab stops once, at the option picked, or at the first one that can be while
// none is. The arrows go to the next or the previous option, around the ends and past what is disabled; Home and End go
// to the first and the last.
import type { HTMLAttributes, RefCallback } from "react";
import { flushSync } from "react-dom";

// `picks`: the arrow picks the option it gets to, as in any form. `moves`: it takes only the focus there, and Space
// picks. That is for where a pick is saved at once or asks first: nobody changes what an agent may do, or whose an
// account is, on the way to another option.
type Arrows = "moves" | "picks";

interface RadioKeys extends Pick<
  HTMLAttributes<HTMLElement>,
  "onBlur" | "onFocus" | "onKeyDown"
> {
  ref: RefCallback<HTMLElement>;
}

const STEPS: Record<string, (at: number, count: number) => number> = {
  ArrowDown: (at, count) => (at + 1) % count,
  ArrowLeft: (at, count) => (at - 1 + count) % count,
  ArrowRight: (at, count) => (at + 1) % count,
  ArrowUp: (at, count) => (at - 1 + count) % count,
  End: (_, count) => count - 1,
  Home: () => 0,
};

const optionsOf = (group: HTMLElement): HTMLElement[] => [
  ...group.querySelectorAll<HTMLElement>('[role="radio"]:not(:disabled)'),
];

const isPicked = (option: HTMLElement): boolean =>
  option.getAttribute("aria-checked") === "true";

// The option with the focus is the stop for as long as it has it, or Tab would go from it to the one picked instead of
// out of the group.
const keepOneStop = (group: HTMLElement, focused: Element | null): void => {
  const options = optionsOf(group);
  const stop =
    options.find((option) => option === focused) ??
    options.find(isPicked) ??
    options[0];
  for (const option of group.querySelectorAll('[role="radio"]')) {
    option.setAttribute("tabindex", option === stop ? "0" : "-1");
  }
};

// For the element with the `radiogroup` role. The ref is a new function at each render, so React calls it again after
// each one, when the option picked, or the ones that are disabled, may be others.
export const radioKeys = (arrows: Arrows): RadioKeys => ({
  onBlur: (event) => {
    if (!event.currentTarget.contains(event.relatedTarget)) {
      keepOneStop(event.currentTarget, null);
    }
  },
  onFocus: (event) => {
    keepOneStop(event.currentTarget, event.target);
  },
  onKeyDown: (event) => {
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) {
      return;
    }
    const options = optionsOf(event.currentTarget);
    // A field among the options, as for one written by hand, keeps its own arrows.
    const at =
      event.target instanceof HTMLElement ? options.indexOf(event.target) : -1;
    const next =
      at === -1
        ? undefined
        : options[STEPS[event.key]?.(at, options.length) ?? -1];
    if (!next) {
      return;
    }
    // The page's own arrows (the week in Routines, the cards of the board) are for when no option has the focus.
    event.preventDefault();
    event.stopPropagation();
    if (arrows === "picks" && !isPicked(next)) {
      // Drawn before the focus goes there: an option may open a field that takes the focus as it shows.
      flushSync(() => {
        next.click();
      });
    }
    next.focus();
  },
  ref: (group) => {
    if (group) {
      keepOneStop(group, document.activeElement);
    }
  },
});
