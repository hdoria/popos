import { once } from "node:events";

import { dialog } from "electron";
import type { BrowserWindow, MessageBoxOptions } from "electron";

// Which button the person took, or undefined when the app's window closed under
// the question: on Linux, Electron never answers for one that went that way.
export async function askOver(
  window: BrowserWindow,
  asks: MessageBoxOptions
): Promise<number | undefined> {
  const asking = new AbortController();
  try {
    const answer = await Promise.race([
      once(window, "closed", { signal: asking.signal }),
      dialog.showMessageBox(window, asks),
    ]);
    return "response" in answer ? answer.response : undefined;
  } finally {
    // Nothing is left listening on the window.
    asking.abort();
  }
}
