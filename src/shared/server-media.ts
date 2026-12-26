// Which of this computer's devices a server's page gets in the desktop app
// (src/main/servers.ts), once the person let the app use them.
import { onServer } from "./servers";

export type MediaKind = "camera" | "microphone";

// `own`: it is the server's page in the app's window, not an agent's page or a
// file in a window of its own, which have the server's address too.
interface Where {
  origin: string;
  own: boolean;
}

export interface MediaAsk {
  // The frame that asks, by the last address it loaded.
  frameUrl: string;
  mainFrame: boolean;
  // What Electron calls them: `audio` and `video`. Asked for the screen, it
  // names none.
  types: readonly string[];
}

const KINDS: Record<string, MediaKind> = {
  audio: "microphone",
  video: "camera",
};

// Where a server has its own page (src/server/index.ts, isIndex).
export function isOwnPage(url: string, origin: string): boolean {
  return (
    onServer(url, origin) &&
    ["/", "/index.html"].includes(new URL(url).pathname)
  );
}

// The server's own page, in the window's main frame: not an agent's page nor a
// frame inside it.
const isItsPage = (
  { frameUrl, mainFrame }: MediaAsk,
  { origin, own }: Where
): boolean => own && mainFrame && isOwnPage(frameUrl, origin);

// Whether it asks for the screen, and may: which one is the person's to pick.
export const mayAskForScreen = (ask: MediaAsk, where: Where): boolean =>
  ask.types.length === 0 && isItsPage(ask, where);

// The devices to give, or none: one that may not be given refuses the others.
export function mediaGiven(ask: MediaAsk, where: Where): MediaKind[] {
  if (!onServer(ask.frameUrl, where.origin)) {
    return [];
  }
  const page = isItsPage(ask, where);
  const kinds = ask.types.map((type) => KINDS[type]);
  return kinds.every(
    (kind): kind is MediaKind =>
      kind === "microphone" || (kind === "camera" && page)
  )
    ? kinds
    : [];
}
