// The Android app's own code (mobile/android/src), up to its Store, for a test against a real server. It is bundled
// apart, because the root's checks run without the phone's packages: what the app takes from them comes from the
// stand-in its own tests use, which keeps in memory what the app writes on the phone.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { build } from "vite";

const SOURCE = path.join(import.meta.dirname, "../../mobile/android/src");
const PHONE = path.join(SOURCE, "app/__tests__/phone.ts");
const PACKAGES = new Set([
  "@react-native-async-storage/async-storage",
  "expo-crypto",
  "expo-file-system",
  "expo-linking",
  "expo-localization",
  "expo-notifications",
  "react-native",
]);

/** What the app reads an answer as. */
export type PhoneDecoder<T> =
  | { decode: (json: never) => T }
  | ((json: never) => T);

/** What the tests look at of the Link: the root's types don't reach the phone's packages. */
export interface PhoneLink {
  call: <T = unknown>(
    method: string,
    params?: object,
    as?: PhoneDecoder<T>
  ) => Promise<T>;
  incoming: (hear: () => void) => () => void;
  stop: () => void;
}

export interface PhoneHttp {
  request: (asked: { body?: unknown }) => Promise<unknown>;
  stream: (asked: { body?: unknown }) => Promise<unknown>;
}

export interface PhoneSummary {
  changed: (text: string) => object;
  text: string;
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
  raw: Record<string, unknown>;
}

export interface PhoneSkill {
  agents: string[];
  body: string;
  description: string;
  id: string;
  name: string;
  updatedAt: number;
}

interface PhoneSkillForm {
  body: string;
  excess: number;
  with: (written: Partial<PhoneSkill>) => PhoneSkillForm;
}

/** A form open on a phone, for a skill or for a new one. */
export interface PhoneSkillDesk {
  edit: (write: (form: PhoneSkillForm) => PhoneSkillForm) => void;
  form: PhoneSkillForm;
  notice: { kind: string; now?: PhoneSkill } | null;
  save: () => Promise<boolean>;
  saveOver: () => Promise<boolean>;
}

/** What the app holds and shows, live. */
export interface PhoneStore {
  agent: (id: string) => PhoneAgent | null;
  agents: PhoneAgent[];
  allowComputer: (agentId: string, allowed: boolean) => Promise<boolean>;
  arrival: { agentIds: string[]; byId: string | null } | null;
  close: () => void;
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
  conversations: { id: string }[];
  createAgent: (
    fields: Record<string, unknown>,
    handleTyped: boolean,
    first: boolean
  ) => Promise<string | null>;
  draft: (conversationId: string, thread: string | null) => string;
  endArrival: () => Promise<void>;
  firstSetup: { agentId: string | null; later: boolean } | null;
  keepDraft: (
    text: string,
    conversationId: string,
    thread: string | null
  ) => void;
  lacksFirstAgent: boolean;
  language: string | null;
  leftStep: (step: string, later?: boolean) => Promise<void>;
  library: { active: readonly PhoneSkill[]; standing: string };
  managesAgents: boolean;
  managesComputers: boolean;
  me: { about: string; name: string; picture: string | null } | null;
  messages: ReadonlyMap<string, { conversationId: string; text: string }>;
  paused: boolean;
  phase: string;
  problem: string | null;
  putOffFirstSetup: () => Promise<void>;
  removeSkill: (skill: PhoneSkill) => Promise<boolean>;
  request: (
    method: string,
    params?: Record<string, unknown>
  ) => Promise<unknown>;
  setLanguage: (language: string) => Promise<void>;
  setLook: (look: string, keepBlack: (black: boolean) => void) => Promise<void>;
  setMyName: (name: string) => Promise<void>;
  setMyPicture: (picture: string | null) => Promise<void>;
  setPaused: (paused: boolean) => Promise<void>;
  settings: { raw: Record<string, unknown> };
  skillDesk: (existing: PhoneSkill | null) => PhoneSkillDesk;
  skillVersions: (id: string) => Promise<{ body: string }[]>;
  start: () => void;
  stop: () => void;
  team: { id: string; name: string }[];
  tellAbout: (name: string, about: string) => Promise<void>;
  theme: string;
}

export interface PhoneApp {
  AgentReply: { list: (json: unknown) => { proposal: PhoneProposal | null }[] };
  ChannelSummary: PhoneDecoder<object>;
  ExportDesk: new (team: PhoneTeam, first: string) => PhoneExport;
  ImportDesk: new (team: PhoneTeam) => PhoneImport;
  Inbox: PhoneDecoder<object> & (new () => object);
  Link: {
    Failure: { Refused: new (why: string) => Error };
    new (
      origin: string,
      token: string,
      pin: null,
      opening: undefined,
      http: PhoneHttp
    ): PhoneLink;
  };
  MemoryShelf: new (
    server: { request: PhoneLink["call"]; you: string },
    agentId: string | null
  ) => PhoneShelf;
  OpenSummary: { channel: (id: string, summary: object) => PhoneSummary };
  Routine: { list: PhoneDecoder<object[]> };
  Snapshot: PhoneDecoder<{
    conversations: { id: string; isChannel: boolean }[];
    served: { methods: Set<string> | null };
  }>;
  Store: new (
    server: { id: string; origin: string; pin: null },
    token: string
  ) => PhoneStore;
  /** Every file the app wrote, by its path. */
  disk: Map<string, string>;
  fetchHttp: PhoneHttp;
  newAgent: Record<string, unknown>;
  /** What it keeps outside the files: the texts not sent yet. */
  storage: Map<string, string>;
}

const FROM = {
  "app/Store.ts": ["Store"],
  "app/__tests__/phone.ts": ["disk", "storage"],
  "core/AgentForm.ts": ["newAgent"],
  "core/index.ts": [
    "AgentReply",
    "ChannelSummary",
    "ExportDesk",
    "ImportDesk",
    "Inbox",
    "Link",
    "MemoryShelf",
    "OpenSummary",
    "Routine",
    "Snapshot",
    "fetchHttp",
  ],
};
const NAMES = Object.values(FROM).flat();

const ENTRY = Object.entries(FROM)
  .map(
    ([file, names]) =>
      `export { ${names.join(", ")} } from ${JSON.stringify(path.join(SOURCE, file))}`
  )
  .join("\n");

const isApp = (made: object): made is PhoneApp =>
  NAMES.every((name) => name in made);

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
        load: (id) => (id === "\0phone-app" ? ENTRY : null),
        name: "phone-app",
        resolveId: (id) => {
          if (id === "phone-app") {
            return "\0phone-app";
          }
          return PACKAGES.has(id) ? PHONE : null;
        },
      },
    ],
    ssr: { noExternal: true },
  });
  const made: unknown = await import(
    pathToFileURL(path.join(outDir, "phone-app.mjs")).href
  );
  if (typeof made !== "object" || made === null || !isApp(made)) {
    throw new Error("the phone's app came without what the tests use");
  }
  return made;
};
