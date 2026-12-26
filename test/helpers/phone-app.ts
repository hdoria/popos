// The Android app's own Store and Link (mobile/android/src), for a test against a real server. It is bundled apart,
// because the root's checks run without the phone's packages, and what the phone itself gives it is left empty: its
// storage, its words and its notifications.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { build } from "vite";

const SOURCE = path.join(import.meta.dirname, "../../mobile/android/src");

/** What the tests look at of the Store: the root's types don't reach the phone's packages. */
export interface PhoneStore {
  arrival: { agentIds: string[]; byId: string | null } | null;
  createAgent: (
    fields: Record<string, unknown>,
    handleTyped: boolean,
    first: boolean
  ) => Promise<string | null>;
  endArrival: () => Promise<void>;
  firstSetup: { agentId: string | null; later: boolean } | null;
  language: string | null;
  me: { about: string; name: string; picture: string | null } | null;
  paused: boolean;
  phase: string;
  problem: string | null;
  putOffFirstSetup: () => Promise<void>;
  setLanguage: (language: string) => Promise<void>;
  setMyName: (name: string) => Promise<void>;
  setMyPicture: (picture: string | null) => Promise<void>;
  setPaused: (paused: boolean) => Promise<void>;
  setTheme: (theme: string) => Promise<void>;
  settings: { raw: Record<string, unknown> };
  start: () => void;
  stop: () => void;
  team: { id: string; name: string }[];
  tellAbout: (name: string, about: string) => Promise<void>;
  theme: string;
}

type Values = Record<string, unknown>;
interface Decoder<T> {
  decode: (json: unknown) => T;
}

export interface PhoneConnection {
  access: Record<string, string>;
  id: string;
  name: string;
  reads: number;
  writes: number;
}
export interface PhoneConnections {
  callback: string;
  find: (id: string) => PhoneConnection | null;
  list: PhoneConnection[];
  signedIn: string[];
}
export type PhoneOutcome =
  | { kind: "connected" }
  | { kind: "needsApp" }
  | { kind: "page"; page: string; signIn: string };
type SignInEnd =
  | { kind: "connected"; name: string }
  | { kind: "inDoubt" }
  | { kind: "refused"; why: string }
  | { kind: "signedOut" };
type Target =
  | { connection: PhoneConnection; entry: null; kind: "again" }
  | { kind: "address" };

export interface PhoneLink {
  call: ((method: string, params?: Values) => Promise<unknown>) &
    (<T>(method: string, type: Decoder<T>) => Promise<T>) &
    (<T>(
      method: string,
      params: Values,
      type: Decoder<T> | ((json: unknown) => T)
    ) => Promise<T>);
  finishSignIn: (back: object, language: string) => Promise<SignInEnd>;
  incoming: (
    hear: (incoming: { event?: { kind: string }; kind: string }) => void
  ) => () => void;
  stop: () => void;
}

export interface PhoneApp {
  Store: new (
    server: { id: string; origin: string; pin: null },
    key: string
  ) => PhoneStore;
  Connections: Decoder<PhoneConnections>;
  ConnectionTool: {
    list: (json: unknown) => { name: string; reads: boolean }[];
  };
  connectOutcome: (json: unknown) => PhoneOutcome;
  connectParams: (target: Target, typed: Record<string, string>) => Values;
  Link: (new (origin: string, key: string) => PhoneLink) & {
    Failure: { Refused: new (why: string) => Error };
  };
  Pairing: {
    join: (origin: string, invite: string, name: string) => Promise<string>;
    redeem: (origin: string, code: string, name: string) => Promise<string>;
  };
  SignInReturn: { parse: (link: string) => object | null };
  newAgent: Record<string, unknown>;
}

// By the name the Store asks for each.
const EMPTY: Record<string, string> = {
  "../ui/L10n":
    "export const t = (text) => text; export const L10n = { isEnglish: false }",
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
  export { newAgent } from ${JSON.stringify(path.join(SOURCE, "core/AgentForm.ts"))}
  export { Connections, ConnectionTool, connectOutcome, connectParams, SignInReturn } from ${JSON.stringify(path.join(SOURCE, "core/Connections.ts"))}
  export { Link } from ${JSON.stringify(path.join(SOURCE, "core/Link.ts"))}
  export { Pairing } from ${JSON.stringify(path.join(SOURCE, "core/Pairing.ts"))}`;

const isApp = (made: object): made is PhoneApp =>
  [
    "Connections",
    "ConnectionTool",
    "connectOutcome",
    "connectParams",
    "Link",
    "newAgent",
    "Pairing",
    "SignInReturn",
    "Store",
  ].every((name) => name in made);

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
