// The Android app's own Link and memory list (mobile/android/src), for a test against a real server. It is bundled
// apart, because the root's checks run without the phone's packages.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { build } from "vite";

const SOURCE = path.join(import.meta.dirname, "../../mobile/android/src");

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

export interface PhoneShelf {
  failed: boolean;
  list: { memories: { text: string }[] } | null;
  load: () => Promise<void>;
}

export interface PhoneApp {
  ChannelSummary: PhoneDecoder<object>;
  Inbox: PhoneDecoder<object> & (new () => object);
  Link: {
    new (
      origin: string,
      token: string,
      pin: null,
      opening: undefined,
      http: PhoneHttp
    ): PhoneLink;
    Failure: { Refused: new () => Error };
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
  fetchHttp: PhoneHttp;
}

const NAMES = [
  "ChannelSummary",
  "Inbox",
  "Link",
  "MemoryShelf",
  "OpenSummary",
  "Routine",
  "Snapshot",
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
    throw new Error("the phone's app came without what the tests use");
  }
  return made;
};
