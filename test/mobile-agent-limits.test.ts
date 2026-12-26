// The phone apps carry the limits of an agent's fields, to cut what is typed where the server would refuse it.
// After a change here: `npx vitest run test/mobile-agent-limits.test.ts -u`, then the limits in both apps, which
// their own tests hold to this file.
import path from "node:path";

import { expect, test } from "vitest";

import { DRAFT_JOB } from "../src/shared/agent-draft";
import { AGENT_MEMORY_LIMITS } from "../src/shared/agent-memories";
import { AGENT_LIMITS, HANDLE } from "../src/shared/agents";

const FILE = path.join(import.meta.dirname, "fixtures/agent-limits.json");

const longestHandle = (): number => {
  let length = 2;
  while (HANDLE.test("a".repeat(length + 1))) {
    length += 1;
  }
  return length;
};

test("tells the phone apps the limits that the server holds an agent to", async () => {
  const limits = {
    handle: longestHandle(),
    instructions: AGENT_LIMITS.instructions,
    jobMax: DRAFT_JOB.max,
    jobMin: DRAFT_JOB.min,
    memory: AGENT_MEMORY_LIMITS.text,
    name: AGENT_LIMITS.name,
    role: AGENT_LIMITS.role,
  };
  await expect(`${JSON.stringify(limits, null, 2)}\n`).toMatchFileSnapshot(
    FILE
  );
});
