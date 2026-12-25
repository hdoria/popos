// The worker that reads a link for the wiki (src/server/read-document.ts), run
// here in place of its thread: it goes only where it is told it may.
import { expect, test, vi } from "vitest";

const sent = vi.hoisted(() => vi.fn<(message: unknown) => void>());
vi.mock(import("node:worker_threads"), async (original) => {
  const { MessageChannel } = await original();
  const { port1 } = new MessageChannel();
  return {
    parentPort: Object.assign(port1, { postMessage: sent }),
    workerData: {
      destinations: { domains: ["example.com"], restricted: true, revision: 1 },
      // No such name anywhere: asked for by mistake, it still reaches nothing.
      url: "https://other.invalid/private-path?token=private",
    },
  };
});

test("says only where a link would have gone when the team leaves it out", async () => {
  await import("../src/server/read-document");
  await vi.waitFor(() => {
    expect(sent).toHaveBeenCalledOnce();
  });
  expect(sent).toHaveBeenCalledWith({ blocked: "other.invalid" });
});
