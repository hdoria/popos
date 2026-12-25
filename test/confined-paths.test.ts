// confined.yml runs only when something its tests load changes, so its list of
// files has to follow what they import. This reads both and says what is missing.
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

import { expect, test } from "vitest";

const REPO = path.join(import.meta.dirname, "..");
const read = (file: string): string =>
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

const reached = (from: readonly string[]): string[] => {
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

const workflow = read(".github/workflows/confined.yml");
// `push` repeats the list by reference.
const listed =
  /paths: &paths\n(?<list>(?: +- "[^"]+"\n)+)/u
    .exec(workflow)
    ?.groups?.list?.match(/(?<=")[^"\n]+(?=")/gu) ?? [];

test("the subscription programs' tests run when anything they load changes", () => {
  const command = /npx vitest run .+/u.exec(workflow)?.[0] ?? "";
  const tests = command.match(/test\/[\w-]+\.test\.ts/gu) ?? [];
  // Each of these is built apart and runs inside the container.
  const drivers = tests.flatMap((file) =>
    (read(file).match(/(?<=serverContainer\(")[\w.-]+/gu) ?? []).map(
      (driver) => `test/helpers/${driver}`
    )
  );
  expect(tests).toHaveLength(7);
  expect(drivers).toHaveLength(5);

  const missing = reached([
    ...tests,
    ...drivers,
    "test/helpers/plan-program.ts",
    "vitest.config.ts",
  ]).filter(
    (file) =>
      !file.startsWith("locales/") &&
      !listed.some((glob) => path.matchesGlob(file, glob))
  );
  expect(missing).toStrictEqual([]);
});
