// The Android app's own Link, memory list and proposals (mobile/android/src), for a test against a real server. It is bundled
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
  fetchHttp: unknown;
}

const ENTRY = `export { AgentReply, Link, MemoryShelf, fetchHttp } from ${JSON.stringify(path.join(SOURCE, "core/index.ts"))}`;

const isApp = (made: object): made is PhoneApp =>
  "AgentReply" in made &&
  "Link" in made &&
  "MemoryShelf" in made &&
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
