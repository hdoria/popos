// Each phone app has its own copy of the failures that stay until someone sees to the AI service. A reason missing
// from one of them, and that app offers to try again what would end the same way.
import { readFileSync } from "node:fs";
import path from "node:path";

import { expect, test } from "vitest";

import { LASTING_FAILURES } from "../src/shared/agents";

const copyIn = (file: string, list: RegExp): string[] => {
  const source = readFileSync(
    path.join(import.meta.dirname, "../mobile", file),
    "utf-8"
  );
  const reasons = list.exec(source)?.groups?.reasons ?? "";
  return [...reasons.matchAll(/["'](?<reason>[a-z-]+)["']/gu)].map(
    (found) => found.groups?.reason ?? ""
  );
};

test.each([
  {
    app: "Android",
    file: "android/src/core/Replies.ts",
    list: /const LASTING = new Set\(\[(?<reasons>[^\]]*)\]\)/u,
  },
  {
    app: "iPhone",
    file: "ios/Core/Sources/TucanoCore/Replies.swift",
    list: /let lastingReasons: Set = \[(?<reasons>[^\]]*)\]/u,
  },
])("the $app app knows the failures that last", ({ file, list }) => {
  expect(copyIn(file, list).toSorted()).toStrictEqual(
    [...LASTING_FAILURES].toSorted()
  );
});
