import { expect, test } from "vitest";

import { read, unlisted } from "./helpers/workflow-paths.ts";

const WORKFLOW = ".github/workflows/installation.yml";

// It doesn't follow what the server inside the image loads (most of src/core).
// The PostgreSQL proof starts that server in every pull request, and the
// installation runs with it on every push of code to main.
test("a pull request tries the installation when anything its commands or tests load changes", () => {
  const tests = [...new Set(read(WORKFLOW).match(/test\/[\w-]+\.test\.ts/gu))];
  // The tests run these as programs, and import only some of them.
  const commands =
    read("package.json").match(/(?<=tsx@[\d.]+ )ops\/[\w-]+\.ts/gu) ?? [];
  expect(tests).toHaveLength(4);
  expect(commands).toHaveLength(5);
  expect(unlisted(WORKFLOW, [...tests, ...commands])).toStrictEqual([]);
});
