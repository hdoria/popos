// A workflow with a `paths` list runs only when a listed file changes, so the
// list has to follow what its tests load. This reads both.
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

import { isSeq, parseDocument } from "yaml";

const REPO = path.join(import.meta.dirname, "../..");
export const read = (file: string): string =>
  readFileSync(path.join(REPO, file), "utf-8");

// Types are gone by the time it runs.
const TYPES = /^(?:import|export) type [^"']+["'][^"']+["']/gmu;

// What a file loads of this repository. A package is in package-lock.json.
const loads = (file: string): string[] =>
  [
    ...read(file)
      .replaceAll(TYPES, "")
      .matchAll(/(?:from |import |import\()["'](?<to>\.[^"']+)["']/gu),
  ]
    .map(({ groups }) =>
      path.posix.join(path.posix.dirname(file), groups?.to ?? "")
    )
    .map(
      (to) =>
        [to, `${to}.ts`, `${to}.tsx`, `${to}/index.ts`].find(
          (name) =>
            path.extname(name) !== "" && existsSync(path.join(REPO, name))
        ) ?? to
    );

/** These files and all they load of this repository. */
export const reached = (from: readonly string[]): string[] => {
  const found = new Set(from);
  for (const file of found) {
    if (/\.tsx?$/u.test(file)) {
      for (const next of loads(file)) {
        found.add(next);
      }
    }
  }
  return [...found];
};

// Vitest loads these around every test file, by name and not by import.
const CONFIG = "vitest.config.ts";
const around = (): string[] => [
  CONFIG,
  ...(read(CONFIG).match(/(?<=(?:globalSetup|setupFiles): \[.*'\.\/)[^']+/gu) ??
    []),
];

/** The files these load, and that the first `paths` of the workflow lacks. */
export const unlisted = (
  workflow: string,
  from: readonly string[]
): string[] => {
  const listed =
    /paths:(?: &paths)?\n(?<list>(?: +- "[^"]+"\n)+)/u
      .exec(read(workflow))
      ?.groups?.list?.match(/(?<=- ")[^"\n]+(?=")/gu) ?? [];
  return reached([...from, ...around()]).filter(
    (file) =>
      !file.startsWith("locales/") &&
      !listed.some((glob) => path.matchesGlob(file, glob))
  );
};

/** Whether a pull request that changes only this file starts the workflow. */
export const watches = (workflow: string, file: string): boolean => {
  const paths = parseDocument(read(workflow)).getIn([
    "on",
    "pull_request",
    "paths",
  ]);
  return (
    isSeq(paths) &&
    paths.items.some((glob) => path.matchesGlob(file, String(glob)))
  );
};
