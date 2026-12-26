// The Android app's own Link, memory list and agents in a file (mobile/android/src), for a test against a real server. It is bundled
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

export interface PhoneApp {
  ExportDesk: new (team: PhoneTeam, first: string) => PhoneExport;
  ImportDesk: new (team: PhoneTeam) => PhoneImport;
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
  fetchHttp: unknown;
}

const ENTRY = `export { ExportDesk, ImportDesk, Link, MemoryShelf, fetchHttp } from ${JSON.stringify(path.join(SOURCE, "core/index.ts"))}`;

const isApp = (made: object): made is PhoneApp =>
  ["ExportDesk", "ImportDesk", "Link", "MemoryShelf", "fetchHttp"].every(
    (name) => name in made
  );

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
