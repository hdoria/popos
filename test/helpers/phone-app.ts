// The Android app's own Link, memory list and agent form (mobile/android/src), for a test against a real server. It is bundled
// apart, because the root's checks run without the phone's packages.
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
}

export interface PhoneShelf {
  failed: boolean;
  list: { memories: { text: string }[] } | null;
  load: () => Promise<void>;
}

/** What the form of an agent keeps, of what the tests choose. */
export interface PhoneAgentFields {
  readonly instructions: string;
  readonly name: string;
  readonly role: string;
  readonly testing: boolean;
  readonly wiki: string;
}

export interface PhoneAgent {
  readonly id: string;
}

export interface PhoneReleases {
  release: (id: string) => Promise<boolean>;
}

export interface PhoneApp {
  Agent: { decode: (json: unknown) => PhoneAgent };
  AgentReleases: new (
    server: { request: PhoneLink["call"] },
    changed: () => void
  ) => PhoneReleases;
  Link: new (
    origin: string,
    token: string,
    pin: null,
    opening: undefined,
    http: unknown
  ) => PhoneLink;
  MemoryShelf: new (
    server: { request: PhoneLink["call"]; you: string },
    agentId: string | null
  ) => PhoneShelf;
  agentFields: (
    agent: PhoneAgent,
    conversations: readonly never[]
  ) => PhoneAgentFields;
  changes: (
    id: string,
    was: PhoneAgentFields,
    now: PhoneAgentFields
  ) => object | null;
  creation: (fields: PhoneAgentFields, handleTyped: boolean) => object;
  fetchHttp: unknown;
  firstAsked: PhoneAgentFields;
  withWiki: (
    fields: PhoneAgentFields,
    was: PhoneAgentFields,
    on: boolean
  ) => PhoneAgentFields;
}

const NAMES = [
  "Agent",
  "AgentReleases",
  "Link",
  "MemoryShelf",
  "agentFields",
  "changes",
  "creation",
  "fetchHttp",
  "firstAsked",
  "withWiki",
];

const ENTRY = `export { ${NAMES.join(", ")} } from ${JSON.stringify(path.join(SOURCE, "core/index.ts"))}`;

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
        resolveId: (id) => (id === "phone-app" ? "\0phone-app" : null),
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
