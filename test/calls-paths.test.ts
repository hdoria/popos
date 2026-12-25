import { expect, test } from "vitest";

import { read, unlisted } from "./helpers/workflow-paths.ts";

const WORKFLOW = ".github/workflows/calls.yml";

// The programs its tests run or build instead of importing.
const RUN = [
  "ops/calls-host.ts",
  "ops/new-client.ts",
  "test/helpers/voice-stand-in.ts",
];

test("a pull request tries the calls of an installation when anything its commands or tests load changes", () => {
  const tests = [...new Set(read(WORKFLOW).match(/test\/[\w-]+\.test\.ts/gu))];
  expect(tests).toHaveLength(4);
  expect(unlisted(WORKFLOW, [...tests, ...RUN])).toStrictEqual([]);
});
