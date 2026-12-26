// The Android app's own Store, Link, memory list, agents in a file and proposals (mobile/android/src), for a test against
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
  lacksFirstAgent: boolean;
  language: string | null;
  leftStep: (step: string, later?: boolean) => Promise<void>;
  library: { active: readonly PhoneSkill[]; standing: string };
  managesComputers: boolean;
  me: { about: string; name: string; picture: string | null } | null;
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
const ENTRY = `export { AgentReply, ExportDesk, ImportDesk, Link, MemoryShelf, fetchHttp } from ${JSON.stringify(path.join(SOURCE, "core/index.ts"))}
  export { newAgent } from ${JSON.stringify(path.join(SOURCE, "core/AgentForm.ts"))}
  export { Store } from ${JSON.stringify(path.join(SOURCE, "app/Store.ts"))}`;

const isApp = (made: object): made is PhoneApp =>
  [
    "AgentReply",
    "ExportDesk",
    "ImportDesk",
    "Link",
    "MemoryShelf",
    "Store",
    "fetchHttp",
    "newAgent",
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
    throw new Error("the phone's app came without a part of it");
  }
  return made;
};
