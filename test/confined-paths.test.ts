import { expect, test } from "vitest";

import { read, unlisted } from "./helpers/workflow-paths.ts";

const WORKFLOW = ".github/workflows/confined.yml";

test("the subscription programs' tests run when anything they load changes", () => {
  const command = /npx vitest run .+/u.exec(read(WORKFLOW))?.[0] ?? "";
  const tests = command.match(/test\/[\w-]+\.test\.ts/gu) ?? [];
  // Each of these is built apart and runs inside the container.
  const drivers = tests.flatMap((file) =>
    (read(file).match(/(?<=serverContainer\(")[\w.-]+/gu) ?? []).map(
      (driver) => `test/helpers/${driver}`
    )
  );
  expect(tests).toHaveLength(7);
  expect(drivers).toHaveLength(5);
  expect(
    unlisted(WORKFLOW, [...tests, ...drivers, "test/helpers/plan-program.ts"])
  ).toStrictEqual([]);
});
