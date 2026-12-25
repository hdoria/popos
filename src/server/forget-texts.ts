// The page to sign in, and the one of who was removed, drop what the app left in
// the tab, written and not sent. The app does it when it hears that the device
// was signed out (src/renderer/src/signed-out.ts), but one that was asleep or
// offline may be reloaded before it hears, and then one of these takes its
// place. An invite's page and a one-time link's don't: someone signed in may open
// them, and would lose what they wrote.
//
// The script is the only one here, and its hash is all that lets it run. It is
// always the same, with nothing of the server or of the person in it. What
// someone prefers is in `localStorage` and stays, so this can't be a
// `Clear-Site-Data` header, which takes both.
import { createHash } from "node:crypto";
import type { ServerResponse } from "node:http";

import { TAB_TEXTS } from "../shared/tab-texts";
import { htmlPage } from "./pair-http";

// A browser told to keep nothing throws where its storage is named.
const SCRIPT = `for(const key of ${JSON.stringify(Object.values(TAB_TEXTS))})try{sessionStorage.removeItem(key)}catch{}`;
const HASH = createHash("sha256").update(SCRIPT).digest("base64");

export const forgettingPage = (
  res: ServerResponse,
  html: string,
  status: number
): void => {
  htmlPage(
    res,
    `${html}<script>${SCRIPT}</script>`,
    status,
    undefined,
    `'sha256-${HASH}'`
  );
};
