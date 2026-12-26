// How a call that fails reaches the page (rpc.ts): a refusal says what it was,
// and a server that broke isn't one, so nothing is taken as decided.
import { beforeAll, expect, test, vi } from "vitest";

import { FAILED } from "../src/shared/rpc";

type Answer = { code?: string; error: string } | { transport: number };

let answer: Answer;
const page = new EventTarget();
const port = {
  onmessage: (_message: { data: object }): void => undefined,
  postMessage: ({ id }: { id: number }): void => {
    queueMicrotask(() => {
      port.onmessage({ data: { id, ...answer } });
    });
  },
};
const connectPage = (): void => {
  const event = new Event("message");
  Object.assign(event, { data: "core:port", ports: [port], source: page });
  page.dispatchEvent(event);
};
Object.assign(globalThis, {
  window: Object.assign(page, { tucano: { connect: connectPage } }),
});

const { call, connect } = await import("../src/renderer/src/rpc");
const { NoAnswer, Refused } = await import("../src/renderer/src/rpc-errors");

beforeAll(async () => {
  await connect(vi.fn<() => void>());
});

const failure = async (given: Answer): Promise<unknown> => {
  answer = given;
  return await call("exportAgents", { agentIds: [] }).catch(
    (error: unknown) => error
  );
};

test("a refusal keeps which one it is", async () => {
  const refused = await failure({ code: "changed", error: "It changed." });
  expect(refused).toBeInstanceOf(Refused);
  expect(refused).toMatchObject({ code: "changed", message: "It changed." });
});

test("a server that failed has its words, and is no refusal", async () => {
  const failed = await failure({ code: FAILED, error: "Try again." });
  expect(failed).toMatchObject({ message: "Try again." });
  expect(failed).not.toBeInstanceOf(Refused);
});

test("no answer is neither", async () => {
  await expect(failure({ transport: 502 })).resolves.toBeInstanceOf(NoAnswer);
});
