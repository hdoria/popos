import { readdirSync } from "node:fs";

import { expect, test } from "vitest";

import { reached, read, watches } from "./helpers/workflow-paths.ts";

const PHONES = ".github/workflows/phone-proof.yml";
const SERVER = ".github/workflows/postgres-proof.yml";
const APPS = ".github/workflows/mobile.yml";

const proofs = readdirSync(import.meta.dirname)
  .filter((name) => /^postgres-.*\.test\.ts$/u.test(name))
  .map((name) => `test/${name}`);

test.each([
  "mobile/android/src/core/Connections.ts",
  "mobile/android/src/core/Link.ts",
  "mobile/android/src/app/Store.ts",
  "mobile/ios/Tucano/Store.swift",
  "mobile/ios/Core/Sources/TucanoCore/ServerCall.swift",
])(
  "a change to %s alone runs the proofs that use the apps, and not the whole proof",
  (file) => {
    expect([watches(PHONES, file), watches(SERVER, file)]).toStrictEqual([
      true,
      false,
    ]);
  }
);

test("a change to the server or to what runs the app in a proof still runs the whole proof", () => {
  const files = ["src/server/index.ts", "test/helpers/phone-app.ts"];
  expect(files.filter((file) => !watches(SERVER, file))).toStrictEqual([]);
});

test("every proof that runs the app is in the list the workflow makes", () => {
  const pattern = /grep -lE '(?<pattern>[^']+)'/u.exec(read(PHONES))?.groups
    ?.pattern;
  const listed = new RegExp(pattern ?? "^$", "u");
  const using = proofs.filter((file) =>
    reached([file]).includes("test/helpers/phone-app.ts")
  );
  expect(using.length).toBeGreaterThan(5);
  expect(using.filter((file) => !listed.test(read(file)))).toStrictEqual([]);
});

test("a change to how the server keeps a name runs the tests of both apps", () => {
  expect(watches(APPS, "src/shared/names.ts")).toBeTruthy();
});
