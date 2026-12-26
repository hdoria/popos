// The link's calls to a box (src/runner/boxes.ts), with a box that is only a
// socket. What a real one does is in runner-docker.test.ts.
import { getEventListeners, once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import type { Server, Socket } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { Box } from "../src/runner/boxes.ts";

// What is still held once all that isn't was let go of.
const held = (): number => {
  setFlagsFromString("--expose-gc");
  const collect: unknown = runInNewContext("gc");
  if (typeof collect !== "function") {
    throw new TypeError("No way to collect");
  }
  Reflect.apply(collect, undefined, []);
  return process.memoryUsage().heapUsed;
};

// It dials the very file it looked at, which only Linux has a way to say, and
// the link runs nowhere else.
describe.runIf(process.platform === "linux")("a call to a box", () => {
  let dir: string;
  let door: Server;
  let box: Box;
  let answers: string | undefined;
  const lines = new Set<Socket>();

  beforeEach(async () => {
    answers = '{"ok":true}\n';
    dir = await mkdtemp(path.join(tmpdir(), "box-"));
    door = createServer((line) => {
      lines.add(line);
      line
        .on("error", () => {})
        .on("close", () => {
          lines.delete(line);
        });
      line.once("data", () => {
        if (answers !== undefined) {
          line.write(answers);
        }
      });
    });
    door.listen(path.join(dir, "s"));
    await once(door, "listening");
    box = new Box("code", "1", path.join(dir, "s"));
  });

  afterEach(async () => {
    for (const line of lines) {
      line.destroy();
    }
    door.close();
    await rm(dir, { force: true, recursive: true });
  });

  it("leaves nothing behind when it is over, however long it could have been", async () => {
    const { signal } = new AbortController();
    const some = async (many: number): Promise<void> => {
      for (let n = 0; n < many; n += 1) {
        // oxlint-disable-next-line no-await-in-loop -- one after the other
        const line = await box.out("one", signal);
        line.destroy();
      }
    };
    await some(500);
    const before = held();
    await some(20_000);
    expect(held() - before).toBeLessThan(5_000_000);
    expect(getEventListeners(signal, "abort")).toHaveLength(0);
  }, 60_000);

  it("ends when it is told to, and at its time", async () => {
    answers = undefined;
    const stop = new AbortController();
    const line = box.out("one", stop.signal);
    setTimeout(() => {
      stop.abort();
    }, 20);
    await expect(line).rejects.toThrow("aborted");
    await expect(box.out("one", stop.signal)).rejects.toThrow("aborted");
    expect(getEventListeners(stop.signal, "abort")).toHaveLength(0);
    // What a command may take, and ten seconds.
    await expect(
      box.run("one", { command: "true", timeoutMs: -9900 })
    ).rejects.toMatchObject({ code: "timeout" });
  });
});
