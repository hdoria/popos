import type { MouseEvent } from "react";

// The second click of a double click lands on the button that took the place of
// the first one: it would create the agent, close the dialog, or download a file
// before anyone sees what is in it.
export const isRepeat = (event: MouseEvent): boolean => event.detail > 1;
