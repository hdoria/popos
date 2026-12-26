// The Android app's own Link, memory list, proposals and Store (mobile/android/src), for a test against a real server. It is
// bundled apart, because the root's checks run without the phone's packages, and what the phone itself gives the Store
// is left empty: its storage, its words and its notifications.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { build } from "vite";

const SOURCE = path.join(import.meta.dirname, "../../mobile/android/src");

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

/** What the tests look at of the Link: the root's types don't reach the phone's packages. */
export interface PhoneLink {
  // The plainest last: it would take a decoder for the parameters.
  call: (<T>(method: string, type: Decoder<T>) => Promise<T>) &
    (<T>(
      method: string,
      params: Values,
      type: Decoder<T> | ((json: unknown) => T)
    ) => Promise<T>) &
    ((method: string, params?: object) => Promise<unknown>);
  finishSignIn: (back: object, language: string) => Promise<SignInEnd>;
  incoming: (
    hear: (incoming: { event?: { kind: string }; kind: string }) => void
  ) => () => void;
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

export interface PhoneAgent {
  id: string;
  name: string;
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
  managesComputers: boolean;
  phase: string;
  problem: string | null;
  request: (
    method: string,
    params?: Record<string, unknown>
  ) => Promise<unknown>;
  start: () => void;
  stop: () => void;
}

export interface PhoneApp {
  AgentReply: { list: (json: unknown) => { proposal: PhoneProposal | null }[] };
  Connections: Decoder<PhoneConnections>;
  ConnectionTool: {
    list: (json: unknown) => { name: string; reads: boolean }[];
  };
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
  Pairing: {
    join: (origin: string, invite: string, name: string) => Promise<string>;
    redeem: (origin: string, code: string, name: string) => Promise<string>;
  };
  SignInReturn: { parse: (link: string) => object | null };
  Store: new (
    server: { id: string; origin: string; pin: null },
    key: string
  ) => PhoneStore;
  connectOutcome: (json: unknown) => PhoneOutcome;
  connectParams: (target: Target, typed: Record<string, string>) => Values;
  fetchHttp: unknown;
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
const ENTRY = `export { AgentReply, Connections, ConnectionTool, connectOutcome, connectParams, Link, MemoryShelf, Pairing, SignInReturn, fetchHttp } from ${JSON.stringify(path.join(SOURCE, "core/index.ts"))}
  export { Store } from ${JSON.stringify(path.join(SOURCE, "app/Store.ts"))}`;

const isApp = (made: object): made is PhoneApp =>
  "AgentReply" in made &&
  "Connections" in made &&
  "ConnectionTool" in made &&
  "connectOutcome" in made &&
  "connectParams" in made &&
  "Link" in made &&
  "MemoryShelf" in made &&
  "Pairing" in made &&
  "SignInReturn" in made &&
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
