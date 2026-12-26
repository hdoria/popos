// The Android app's own Store and Link (mobile/android/src), for a test against a real server. It is bundled apart,
// because the root's checks run without the phone's packages, and what the phone itself gives it is left empty: its
// storage, its words and its notifications.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { build } from "vite";

const SOURCE = path.join(import.meta.dirname, "../../mobile/android/src");

export interface PhoneAgent {
  id: string;
  name: string;
}

/** What the tests look at of the Store: the root's types don't reach the phone's packages. */
export interface PhoneStore {
  agent: (id: string) => PhoneAgent | null;
  allowComputer: (agentId: string, allowed: boolean) => Promise<boolean>;
  arrival: { agentIds: string[]; byId: string | null } | null;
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
  createAgent: (
    fields: Record<string, unknown>,
    handleTyped: boolean,
    first: boolean
  ) => Promise<string | null>;
  endArrival: () => Promise<void>;
  firstSetup: { agentId: string | null; later: boolean } | null;
  language: string | null;
  managesComputers: boolean;
  me: { about: string; name: string; picture: string | null } | null;
  paused: boolean;
  phase: string;
  problem: string | null;
  putOffFirstSetup: () => Promise<void>;
  request: (
    method: string,
    params?: Record<string, unknown>
  ) => Promise<unknown>;
  setLanguage: (language: string) => Promise<void>;
  setMyName: (name: string) => Promise<void>;
  setMyPicture: (picture: string | null) => Promise<void>;
  setPaused: (paused: boolean) => Promise<void>;
  setTheme: (theme: string) => Promise<void>;
  settings: { raw: Record<string, unknown> };
  start: () => void;
  stop: () => void;
  team: PhoneAgent[];
  tellAbout: (name: string, about: string) => Promise<void>;
  theme: string;
}

export interface PhoneApp {
  Store: new (
    server: { id: string; origin: string; pin: null },
    key: string
  ) => PhoneStore;
  newAgent: Record<string, unknown>;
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
      favorites() { return [] }
      muted() { return [] }
      recent() { return null }
      reset() {}
    }`,
  "@react-native-async-storage/async-storage":
    "export default { getItem: async () => null, setItem: async () => {} }",
};
const ENTRY = `export { Store } from ${JSON.stringify(path.join(SOURCE, "app/Store.ts"))}
  export { newAgent } from ${JSON.stringify(path.join(SOURCE, "core/AgentForm.ts"))}`;

const isApp = (made: object): made is PhoneApp =>
  "Store" in made && "newAgent" in made;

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
    throw new Error("the phone's app came without its Store");
  }
  return made;
};
