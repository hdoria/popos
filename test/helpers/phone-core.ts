// Files of the Android app's own core (mobile/android/src/core), for a test
// against a real server. They are bundled apart, because the root's checks run
// without the phone's packages and the app's tsconfig extends one of those.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { build } from "vite";

const CORE = path.join(import.meta.dirname, "../../mobile/android/src/core");
const ENTRY = "\0phone-core";

/** Everything the files export, by name. */
export async function phoneCore(files: readonly string[]): Promise<object> {
  const outDir = mkdtempSync(path.join(tmpdir(), "phone-core-"));
  await build({
    build: {
      minify: false,
      outDir,
      rolldownOptions: {
        input: "phone-core",
        output: { codeSplitting: false, entryFileNames: "phone-core.mjs" },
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
          id === ENTRY
            ? files
                .map(
                  (file) =>
                    `export * from ${JSON.stringify(path.join(CORE, file))}`
                )
                .join("\n")
            : null,
        name: "phone-core",
        resolveId: (id) => (id === "phone-core" ? ENTRY : null),
      },
    ],
    ssr: { noExternal: true },
  });
  const made: unknown = await import(
    pathToFileURL(path.join(outDir, "phone-core.mjs")).href
  );
  if (typeof made !== "object" || made === null) {
    throw new Error("The app's core came with nothing");
  }
  return made;
}
