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
  refused: string[];
  signedIn: string[];
}

/** What came of asking for a service: connected, or a page to sign in at. */
export type PhoneOutcome =
  | { kind: "connected" }
  | { kind: "needsApp" }
  | { kind: "page"; page: string; signIn: string };

export type PhoneSignInEnd =
  | { kind: "connected"; name: string }
  | { kind: "inDoubt" }
  | { kind: "refused"; why: string }
  | { kind: "signedOut" };

export type PhoneServiceTarget =
  | { connection: PhoneConnection; entry: null; kind: "again" }
  | { kind: "address" };

/** What the tests look at of the Link: the root's types don't reach the phone's packages. */
export interface PhoneLink {
  // The one without parameters first: the other would take its decoder for them.
  call: (<T>(method: string, as: PhoneDecoder<T>) => Promise<T>) &
    (<T = unknown>(
      method: string,
      params?: object,
      as?: PhoneDecoder<T>
    ) => Promise<T>);
  finishSignIn: (back: object, language: string) => Promise<PhoneSignInEnd>;
  incoming: (
    hear: (incoming: { event?: { kind: string }; kind: string }) => void
  ) => () => void;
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
  status: string;
}

export interface PhoneReply {
  attempt: "continue" | "retry" | null;
  conversationId: string;
  id: string;
  proposal: PhoneProposal | null;
  refusal: "access" | "routine" | "unknown" | null;
}

export interface PhoneQuestion {
  id: string;
  text: string;
}

export interface PhoneMessage {
  at: number;
  author: { kind: string };
  conversationId: string;
  id: string;
  /** A routine's request whose run found nothing new. */
  noNews: boolean;
  text: string;
}

export interface PhoneShelf {
  failed: boolean;
  list: { memories: { text: string }[] } | null;
  load: () => Promise<void>;
}

/** What a routine on the phone's screen can look up. */
export interface PhoneSourcesShelf {
  failed: boolean;
  shared: boolean;
  sources: { kinds: string[]; review: boolean } | null;
}

/** What the form of an agent keeps, of what the tests choose. */
export interface PhoneAgentFields {
  readonly instructions: string;
  readonly name: string;
  readonly role: string;
  readonly testing: boolean;
  readonly wiki: string;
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
  /** Asked again, the same import makes nothing twice. */
  repeats: boolean;
  unsure: boolean;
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

export interface PhoneReleases {
  release: (id: string) => Promise<boolean>;
}

/** A wiki page as the app read it. */
export interface PhoneWikiPage {
  readonly body: string;
  readonly hash: string;
}

/** What became of a change of a page: `now` is how the page is, when someone got there first. */
export type PhoneWikiEnd = "done" | { now: PhoneWikiPage | null } | null;

export interface PhoneWikiDesk {
  history: (title: string) => Promise<{
    page: PhoneWikiPage | null;
    versions: readonly { after: string | null; id: number }[];
  }>;
  remove: (seen: PhoneWikiPage) => Promise<PhoneWikiEnd>;
  restore: (
    title: string,
    version: { after: string | null; id: number },
    seen: PhoneWikiPage | null
  ) => Promise<PhoneWikiEnd>;
}

/** What the app holds and shows, live. */
export interface PhoneStore {
  agent: (id: string) => PhoneAgent | null;
  agents: PhoneAgent[];
  allowComputer: (agentId: string, allowed: boolean) => Promise<boolean>;
  arrival: { agentIds: string[]; byId: string | null } | null;
  /** The questions in Today that wait for this person. */
  asked: PhoneQuestion[];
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
  conversations: { id: string; isChannel: boolean; name: string }[];
  createAgent: (
    fields: Record<string, unknown>,
    handleTyped: boolean,
    first: boolean
  ) => Promise<string | null>;
  decideProposal: (
    reply: PhoneReply,
    approve: boolean
  ) => Promise<PhoneProposal | "unconfirmed" | null>;
  dismissQuestion: (question: PhoneQuestion) => Promise<void>;
  draft: (conversationId: string, thread: string | null) => string;
  endArrival: () => Promise<void>;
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
  firstSetup: { agentId: string | null; later: boolean } | null;
  isAdmin: boolean;
  keepDraft: (
    text: string,
    conversationId: string,
    thread: string | null
  ) => void;
  keepInWiki: (message: PhoneMessage) => Promise<boolean>;
  keepsInWiki: (message: PhoneMessage) => boolean;
  lacksFirstAgent: boolean;
  language: string | null;
  leftStep: (step: string, later?: boolean) => Promise<void>;
  library: { active: readonly PhoneSkill[]; standing: string };
  managesAgents: boolean;
  managesComputers: boolean;
  me: { about: string; name: string; picture: string | null } | null;
  messageById: (id: string) => PhoneMessage | null;
  messages: ReadonlyMap<string, PhoneMessage>;
  notice: string | null;
  offline: { pending: PhoneSend[] };
  /** This conversation came on screen. */
  opened: (conversationId: string) => void;
  paused: boolean;
  pausedOver: (conversationId: string, thread: string | null) => boolean;
  phase: string;
  problem: string | null;
  proposals: (conversationId?: string) => PhoneReply[];
  putOffFirstSetup: () => Promise<void>;
  reload: () => Promise<void>;
  removeSkill: (skill: PhoneSkill) => Promise<boolean>;
  /** What shows a button to try again or to go on. */
  replyAttempts: (
    conversationId: string,
    thread: string | null
  ) => PhoneReply[];
  /** What ended badly, with nothing to try: only said. */
  replyOver: (
    conversationId: string,
    thread: string | null
  ) => PhoneReply | null;
  request: (
    method: string,
    params?: Record<string, unknown>
  ) => Promise<unknown>;
  retryPending: (item: PhoneSend) => void;
  setLanguage: (language: string) => Promise<void>;
  setLook: (look: string, keepBlack: (black: boolean) => void) => Promise<void>;
  setMyName: (name: string) => Promise<void>;
  setMyPicture: (picture: string | null) => Promise<void>;
  setPaused: (paused: boolean) => Promise<void>;
  /** The pause is why no agent answers: what the routines, the arrival and the @ say. */
  saysPaused: boolean;
  servesSources: boolean;
  settings: { raw: Record<string, unknown> };
  skillDesk: (existing: PhoneSkill | null) => PhoneSkillDesk;
  skillVersions: (id: string) => Promise<{ body: string }[]>;
  /** Reads it now, and again with the news. Returns how to end it. */
  showsSources: (shelf: PhoneSourcesShelf) => () => void;
  start: () => void;
  stop: () => void;
  team: { id: string; name: string }[];
  tellAbout: (name: string, about: string) => Promise<void>;
  theme: string;
  updateAgent: (
    agent: PhoneAgent,
    was: PhoneAgentFields,
    now: PhoneAgentFields
  ) => Promise<void>;
}

/** The AI accounts connected, as one of the two readings brings them. */
export interface PhoneAiHere {
  accounts: { id: string; name: string; state: string }[];
}

/** A sign-in to a subscription, open on a phone. */
export interface PhoneSignInDesk {
  connect: (provider: string, base: string) => Promise<void>;
  finish: (code: string) => Promise<void>;
  leave: () => Promise<void>;
  name: string;
  step: { kind: string; url?: string; why?: string };
}

/** An invite no one used yet, as the phone lists it. */
export interface PhoneInvite {
  id: string;
  name: string | null;
  teams: readonly string[];
}

/** The link of an invite, ready to send. */
export interface PhoneMadeInvite {
  link: string;
  name: string;
  summary: { teams: readonly string[] };
}

/** Where a phone makes and takes back invites. */
export interface PhoneInviteDesk {
  link: PhoneMadeInvite | null;
  list: readonly PhoneInvite[] | null;
  lost: boolean;
  make: (
    draft: object,
    opened: object,
    now: object,
    here: { agents: never[]; channels: never[]; teams: readonly object[] }
  ) => Promise<PhoneMadeInvite | null>;
  read: () => Promise<void>;
  revoke: (invite: PhoneInvite) => Promise<string | null>;
}

export interface PhoneApp {
  Agent: { decode: (json: unknown) => PhoneAgent };
  AgentReply: { list: (json: unknown) => PhoneReply[] };
  AiHere: {
    installation: PhoneDecoder<PhoneAiHere>;
    own: PhoneDecoder<PhoneAiHere>;
  };
  AgentReleases: new (
    server: { request: PhoneLink["call"] },
    changed: () => void
  ) => PhoneReleases;
  ChannelSummary: PhoneDecoder<object>;
  ConnectionTool: { list: PhoneDecoder<{ name: string; reads: boolean }[]> };
  Connections: PhoneDecoder<PhoneConnections>;
  ExportDesk: new (team: PhoneTeam, first: string) => PhoneExport;
  ImportDesk: new (team: PhoneTeam) => PhoneImport;
  Inbox: {
    decode: (json: unknown) => { serverNow: number | null };
  } & (new () => object);
  InviteDesk: new (
    line: Pick<PhoneStore, "request">,
    origin: string
  ) => PhoneInviteDesk;
  InviteDraft: new (fields: { name?: string; teams?: string[] }) => object;
  InviteRights: { decode: (json: unknown) => object };
  InviteTeam: { list: (json: unknown) => readonly object[] };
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
  Pairing: {
    join: (origin: string, invite: string, name: string) => Promise<string>;
    redeem: (origin: string, code: string, name: string) => Promise<string>;
  };
  SignInDesk: new (line: {
    request: (method: string, params: object) => Promise<unknown>;
  }) => PhoneSignInDesk;
  SignInReturn: { parse: (link: string) => object | null };
  SourcesShelf: new (store: PhoneStore, routine: object) => PhoneSourcesShelf;
  OpenSummary: { channel: (id: string, summary: object) => PhoneSummary };
  Routine: {
    decode: (json: unknown) => object;
    list: PhoneDecoder<object[]>;
  };
  Snapshot: PhoneDecoder<{
    conversations: { id: string; isChannel: boolean }[];
    served: {
      all: (...need: string[]) => boolean;
      has: (area: "memory" | "routines" | "skills" | "wiki") => boolean;
      methods: Set<string> | null;
    };
  }>;
  Store: new (
    server: { id: string; origin: string; pin: null },
    token: string
  ) => PhoneStore;
  agentFields: (
    agent: PhoneAgent,
    conversations: readonly never[]
  ) => PhoneAgentFields;
  changes: (
    id: string,
    was: PhoneAgentFields,
    now: PhoneAgentFields
  ) => Record<string, unknown> | null;
  creation: (
    fields: PhoneAgentFields,
    handleTyped: boolean
  ) => Record<string, unknown>;
  WikiDesk: new (server: {
    request: (method: string, params: object) => Promise<unknown>;
  }) => PhoneWikiDesk;
  connectOutcome: (json: unknown) => PhoneOutcome;
  connectParams: (
    target: PhoneServiceTarget,
    typed: Record<string, string>
  ) => Record<string, unknown>;
  /** Every file the app wrote, by its path. */
  disk: Map<string, string>;
  fetchHttp: PhoneHttp;
  firstAsked: PhoneAgentFields;
  newAgent: Record<string, unknown>;
  /** What saving would replace that someone else changed: the form asks before it. */
  overwritten: (
    was: PhoneAgentFields,
    now: PhoneAgentFields,
    current: PhoneAgent,
    ...known: readonly PhoneAgentFields[]
  ) => string[];
  /** What it keeps outside the files: the texts not sent yet. */
  storage: Map<string, string>;
  signInWait: (
    waited: { page: string; signIn: string; since: number },
    now: {
      now: number;
      refused: null;
      signedIn: string[];
      turnedDown: string[];
    }
  ) => { kind: string };
  withWiki: (fields: PhoneAgentFields, on: boolean) => PhoneAgentFields;
}

const FROM = {
  "app/Store.ts": ["Store"],
  "app/__tests__/phone.ts": ["disk", "storage"],
  "core/AgentForm.ts": [
    "agentFields",
    "changes",
    "creation",
    "firstAsked",
    "newAgent",
    "overwritten",
    "withWiki",
  ],
  "core/AgentRelease.ts": ["AgentReleases"],
  "core/AiAccounts.ts": ["AiHere"],
  "core/InviteDesk.ts": ["InviteDesk"],
  "core/Invites.ts": ["InviteDraft", "InviteRights", "InviteTeam"],
  "core/SignInDesk.ts": ["SignInDesk"],
  "core/index.ts": [
    "Agent",
    "AgentReply",
    "ChannelSummary",
    "ConnectionTool",
    "Connections",
    "ExportDesk",
    "ImportDesk",
    "Inbox",
    "Link",
    "MemoryShelf",
    "OpenSummary",
    "Pairing",
    "Routine",
    "SignInReturn",
    "Snapshot",
    "SourcesShelf",
    "WikiDesk",
    "connectOutcome",
    "connectParams",
    "fetchHttp",
    "signInWait",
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
