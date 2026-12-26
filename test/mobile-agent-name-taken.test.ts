// The phone apps know the refusal of an agent's name by the server's own words: their Links bring no code with it.
// After a change here: `npx vitest run test/mobile-agent-name-taken.test.ts -u`, then the words in both apps, which
// their own tests hold to this file.
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

import { expect, test } from "vitest";

const LOCALES = path.join(import.meta.dirname, "../locales");
const FILE = path.join(import.meta.dirname, "fixtures/agent-name-taken.json");

/** The words in that language, by its code. None while it says them in English there. */
const said = (file: string): [string, string][] => {
  const words: unknown = JSON.parse(
    readFileSync(path.join(LOCALES, file), "utf-8")
  );
  return typeof words === "object" &&
    words !== null &&
    "server.postgresAgents.nameTaken" in words
    ? [
        [
          path.basename(file, ".json"),
          String(words["server.postgresAgents.nameTaken"]),
        ],
      ]
    : [];
};

test("tells the phone apps how the server refuses a name in use", async () => {
  const words = Object.fromEntries(
    readdirSync(LOCALES)
      .filter((file) => file.endsWith(".json"))
      .toSorted()
      .flatMap(said)
  );
  expect(words).toHaveProperty("en");
  await expect(`${JSON.stringify(words, null, 2)}\n`).toMatchFileSnapshot(FILE);
});
