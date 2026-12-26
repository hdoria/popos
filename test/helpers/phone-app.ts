// The Android app's own Link and what it reads and decides with it (mobile/android/src), for a test against a real
// server. It is bundled apart, because the root's checks run without the phone's packages.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { build } from "vite";

const SOURCE = path.join(import.meta.dirname, "../../mobile/android/src");

/** What comes down the line: an event, already read by the app, or something else of it. */
export interface PhoneNews {
  event?: unknown;
  kind: string;
}

/** What the tests look at of the Link: the root's types don't reach the phone's packages. */
export interface PhoneLink {
  call: (method: string, params?: object) => Promise<unknown>;
  incoming: (hear: (news: PhoneNews) => void) => () => void;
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

export interface PhoneSourcesShelf {
  failed: boolean;
  heard: (event: unknown, before: null) => void;
  load: () => Promise<void>;
  shared: boolean;
  sources: { kinds: string[]; review: boolean } | null;
}

export interface PhoneApp {
  AgentReply: { list: (json: unknown) => { proposal: PhoneProposal | null }[] };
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
  Routine: { decode: (json: unknown) => unknown };
  SourcesShelf: new (
    server: {
      request: PhoneLink["call"];
      routines: unknown[];
      serves: (name: string) => boolean;
    },
    routine: unknown
  ) => PhoneSourcesShelf;
  fetchHttp: unknown;
}

const NAMES = [
  "AgentReply",
  "Link",
  "MemoryShelf",
  "Routine",
  "SourcesShelf",
  "fetchHttp",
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
    throw new Error("the phone's app came without its Link");
  }
  return made;
};
