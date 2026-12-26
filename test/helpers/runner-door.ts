// Computers linked to a server's runners on this machine: the HTTP door and the
// link are the real ones, and the boxes only objects (fake-box.ts).
import { createServer } from "node:http";

import type { PostgresComputers } from "../../src/core/postgres/computers";
import type { Runners } from "../../src/core/runners/runners.ts";
import { serve } from "../../src/runner/serve.ts";
import { answerRunner } from "../../src/server/runner-door.ts";
import type { FakeBox } from "./fake-box";

const quiet = (): void => undefined;

export interface RunnerDoor {
  close: () => Promise<void>;
  // The program on the other machine, with this key.
  link: (key: string, boxes: FakeBox[]) => void;
}

export async function runnerDoor(
  computers: PostgresComputers,
  runners: Runners
): Promise<RunnerDoor> {
  const at = {
    runnerOf: async (key: string) => await computers.runnerOf(key),
    runners,
  };
  const door = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://x");
    answerRunner(at, req, res, url).catch(() => {
      res.writeHead(503).end();
    });
  });
  // oxlint-disable-next-line promise/avoid-new -- listen has no promise
  await new Promise<void>((resolve) => {
    door.listen(0, "127.0.0.1", resolve);
  });
  const address = door.address();
  if (address === null || typeof address === "string") {
    throw new Error("The door has no port");
  }
  const url = new URL(`http://127.0.0.1:${address.port}/`);
  const links: { done: Promise<void>; stop: AbortController }[] = [];
  return {
    close: async () => {
      for (const { stop } of links) {
        stop.abort();
      }
      await Promise.all(
        links.map(async ({ done }) => {
          await done;
        })
      );
      runners.stop();
      door.closeAllConnections();
      door.close();
    },
    link: (key, boxes) => {
      const stop = new AbortController();
      const { signal } = stop;
      const done = serve({ boxes, key, say: quiet, signal, url });
      links.push({ done, stop });
    },
  };
}
