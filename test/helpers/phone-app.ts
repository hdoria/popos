// The Android app's own Link, memory list, agents in a file, proposals and Store (mobile/android/src), for a test against
// a real server. It is bundled apart, because the root's checks run without the phone's packages, and what the phone
// itself gives the Store is left empty: its storage, its words and its notifications.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { build } from "vite";

const SOURCE = path.join(import.meta.dirname, "../../mobile/android/src");

/** What the tests look at of the Link: the root's types don't reach the phone's packages. */
export interface PhoneLink {
  call: (method: string, params?: object) => Promise<unknown>;
  incoming: (hear: () => void) => () => void;
  stop: () => void;
}

export interface PhoneProposal {
  decidable: boolean;
  id: string;
}

export interface PhoneShelf {
  failed: boolean;
  list: { memories: { text: string }[] } | null;
  load: () => Promise<void>;
}

/** Who asks for the desks of agents in a file: the Store, in the app. */
export interface PhoneTeam {
  agents: readonly { handle: string; id: string; name: string }[];
  reload: () => Promise<void>;
  request: PhoneLink["call"];
}

export interface PhoneExport {
  file: { agents: string[]; name: string; text: string } | null;
  prepare: () => Promise<void>;
}

export interface PhoneImport {
  confirm: () => Promise<void>;
  done: { id: string; name: string }[] | null;
  pick: (source: {
    bytes: () => Promise<Uint8Array>;
    size: number | null;
  }) => Promise<void>;
  preview: {
    agents: { instructions: string; name: string; was: string | null }[];
    left: string[];
  } | null;
}

export interface PhoneAgent {
  id: string;
  name: string;
}

/** A file attached to a message: its bytes in base64. */
export interface PhoneFile {
  data: string;
  mime: string;
  name: string;
  size: number;
}

export interface PhoneMedia {
  docs: PhoneFile[];
  images: PhoneFile[];
}

/** The person let the agents a message calls have its files. */
export interface PhoneLeave {
  any: boolean;
  to: readonly string[];
}

export interface PhoneSend extends PhoneMedia {
  id: string;
  state: "failed" | "queued" | "sending";
  text: string;
}

/** What the tests look at of the Store: the root's types don't reach the phone's packages. */
export interface PhoneStore {
  agent: (id: string) => PhoneAgent | null;
  allowComputer: (agentId: string, allowed: boolean) => Promise<boolean>;
  computers: {
    allows: (agentId: string) => boolean;
    lost: boolean;
    read: () => Promise<void>;
    standing: (agent: PhoneAgent) => string | null;
    view: {
      agents: readonly string[];
      runners: readonly { name: string; ready: number; standing: string }[];
    } | null;
  };
  enqueue: (
    conversationId: string,
    thread: string | null,
    text: string,
    media: PhoneMedia,
    leave: PhoneLeave | null
  ) => boolean;
  fileOffer: (
    text: string,
    conversationId: string,
    files: readonly PhoneFile[]
  ) => { leave: PhoneLeave | null } | null;
  managesComputers: boolean;
  offline: { pending: PhoneSend[] };
  phase: string;
  problem: string | null;
  request: (
    method: string,
    params?: Record<string, unknown>
  ) => Promise<unknown>;
  retryPending: (item: PhoneSend) => void;
  start: () => void;
  stop: () => void;
}

export interface PhoneApp {
  AgentReply: { list: (json: unknown) => { proposal: PhoneProposal | null }[] };
  ExportDesk: new (team: PhoneTeam, first: string) => PhoneExport;
  ImportDesk: new (team: PhoneTeam) => PhoneImport;
  Link: {
    Failure: { Refused: new (why: string) => Error };
    new (
      origin: string,
      token: string,
      pin: null,
      opening: undefined,
      http: unknown
    ): PhoneLink;
  };
  MemoryShelf: new (
    server: { request: PhoneLink["call"]; you: string },
    agentId: string | null
  ) => PhoneShelf;
  Store: new (
    server: { id: string; origin: string; pin: null },
    key: string
  ) => PhoneStore;
  fetchHttp: unknown;
}

// By the name the Store asks for each.
const EMPTY: Record<string, string> = {
  "../ui/L10n": "export const t = (text) => text",
  "./Notifications":
    "export const Notifications = { liveServer: null, token: async () => null, watchToken: () => () => {} }",
  "./Offline": `export const eraseOffline = () => {}
    export class Offline {
      pending = []
      cache() {}
      chatPins() { return new Set() }
      discard(item) { this.pending = this.pending.filter((kept) => kept !== item) }
      enqueue(conversation, thread, text, media, leave) {
        this.pending.push({ id: crypto.randomUUID(), conversation, thread, text, ...media, ...(leave && { leave }), created: Date.now(), state: "queued" })
      }
      favorites() { return [] }
      muted() { return [] }
      recent() { return null }
      reset() {}
      setState(item, state) { item.state = state }
    }`,
  "@react-native-async-storage/async-storage":
    "export default { getItem: async () => null, setItem: async () => {} }",
};
const ENTRY = `export { AgentReply, ExportDesk, ImportDesk, Link, MemoryShelf, fetchHttp } from ${JSON.stringify(path.join(SOURCE, "core/index.ts"))}
  export { Store } from ${JSON.stringify(path.join(SOURCE, "app/Store.ts"))}`;

const isApp = (made: object): made is PhoneApp =>
  "AgentReply" in made &&
  "ExportDesk" in made &&
  "ImportDesk" in made &&
  "Link" in made &&
  "MemoryShelf" in made &&
  "Store" in made &&
  "fetchHttp" in made;

export const phoneApp = async (): Promise<PhoneApp> => {
  const outDir = mkdtempSync(path.join(tmpdir(), "phone-app-"));
  await build({
    build: {
      minify: false,
      outDir,
      rolldownOptions: {
        input: "phone-app",
        output: { codeSplitting: false, entryFileNames: "phone-app.mjs" },
        // The app's own extends Expo's, which isn't here.
        tsconfig: false,
      },
      ssr: true,
      target: "node24",
    },
    configFile: false,
    logLevel: "error",
    oxc: false,
    plugins: [
      {
        enforce: "pre",
        load: (id) =>
          id === "\0phone-app" ? ENTRY : EMPTY[id.replace("\0empty:", "")],
        name: "phone-app",
        resolveId: (id) => {
          if (id === "phone-app") {
            return "\0phone-app";
          }
          return id in EMPTY ? `\0empty:${id}` : null;
        },
      },
    ],
    ssr: { noExternal: true },
  });
  const made: unknown = await import(
    pathToFileURL(path.join(outDir, "phone-app.mjs")).href
  );
  if (typeof made !== "object" || made === null || !isApp(made)) {
    throw new Error("the phone's app came without its Link or Store");
  }
  return made;
};
