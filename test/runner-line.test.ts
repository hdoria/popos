// A runner and a server talking (docs/adr/0016): the real link and the real
// HTTP door, with boxes that are only objects. What the boxes themselves let
// through is in test/runner-docker.test.ts, and who may use one in
// test/postgres-computers.test.ts.
import { once } from "node:events";
import { createServer } from "node:http";
import type { Server } from "node:http";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { RunnerLine } from "../src/core/runners/line.ts";
import { Runners } from "../src/core/runners/runners.ts";
import { serve, serverUrl } from "../src/runner/serve.ts";
import type { JobRequest } from "../src/runner/wire.ts";
import { JobError, nextOf, WIRE } from "../src/runner/wire.ts";
import { answerRunner } from "../src/server/runner-door.ts";
import { FakeBox } from "./helpers/fake-box";

const KEY = "fixture-runner-key-that-opens-nothing";
const LIFE = 120_000;

const problem = async (work: Promise<unknown>): Promise<string> => {
  try {
    await work;
    return "none";
  } catch (error) {
    return error instanceof JobError ? error.code : String(error);
  }
};

const open = (env: string): JobRequest => ({ env, lifeMs: LIFE, op: "open" });
const run = (env: string, command: string): JobRequest => ({
  command,
  env,
  op: "run",
  output: 1000,
  timeoutMs: 5000,
});

const ask = async (line: RunnerLine, request: JobRequest, data?: Uint8Array) =>
  await line.ask(request, "code", { data, ms: 5000 });

const openIn = (boxes: readonly FakeBox[]): string[] =>
  boxes.flatMap(({ env }) => env ?? []);

describe("a runner connected to a server", () => {
  let runners: Runners;
  let server: Server;
  let url: URL;
  let boxes: FakeBox[];
  let keys: Map<string, string>;
  let said: string[];
  const stops: { done: Promise<void>; stop: AbortController }[] = [];

  const start = (own: FakeBox[] = boxes, key = KEY): AbortController => {
    const stop = new AbortController();
    const done = serve({
      boxes: own,
      key,
      say: (line) => {
        said.push(line);
      },
      signal: stop.signal,
      url,
    });
    stops.push({ done, stop });
    return stop;
  };
  const connected = async (): Promise<RunnerLine> => {
    const line = runners.line("runner");
    await vi.waitFor(() => {
      expect(line.connected).toBeTruthy();
    });
    return line;
  };
  beforeEach(async () => {
    runners = new Runners();
    boxes = [new FakeBox("1"), new FakeBox("2")];
    keys = new Map([[KEY, "runner"]]);
    said = [];
    const door = {
      runnerOf: async (key: string) => await Promise.resolve(keys.get(key)),
      runners,
    };
    server = createServer((req, res) => {
      const at = new URL(req.url ?? "/", "http://x");
      void answerRunner(door, req, res, at);
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const at = server.address();
    if (at === null || typeof at === "string") {
      throw new Error("The server has no port");
    }
    url = new URL(`http://127.0.0.1:${at.port}/`);
  });

  afterEach(async () => {
    for (const { stop } of stops) {
      stop.abort();
    }
    await Promise.all(
      stops.splice(0).map(async ({ done }) => {
        await done;
      })
    );
    runners.stop();
    server.closeAllConnections();
    server.close();
  });

  it("opens a box, runs a command and moves files in and out", async () => {
    start();
    const line = await connected();
    await ask(line, open("one"));
    const { ran } = await ask(line, run("one", "hello"));
    expect(ran?.stdout).toBe("hello");
    const file = Buffer.from([0, 1, 2, 255]);
    await ask(
      line,
      { env: "one", op: "put", path: "in.bin", size: file.length },
      file
    );
    const got = await ask(line, {
      env: "one",
      most: 100,
      op: "get",
      path: "in.bin",
    });
    expect(Buffer.from(got.file ?? [])).toStrictEqual(file);
  });

  it("says what went wrong, and keeps the environment when only that did", async () => {
    start();
    const line = await connected();
    await ask(line, open("one"));
    const missing: JobRequest = {
      env: "one",
      most: 100,
      op: "get",
      path: "none",
    };
    await expect(problem(ask(line, missing))).resolves.toBe("missing");
    await expect(problem(ask(line, run("one", "still")))).resolves.toBe("none");
    await expect(problem(ask(line, run("other", "x")))).resolves.toBe(
      "not-open"
    );
  });

  it("refuses a file longer than was asked for", async () => {
    start();
    const line = await connected();
    await ask(line, open("one"));
    const file = Buffer.alloc(50);
    await ask(line, { env: "one", op: "put", path: "f", size: 50 }, file);
    const get: JobRequest = { env: "one", most: 10, op: "get", path: "f" };
    await expect(problem(ask(line, get))).resolves.toBe("broken");
  });

  it("ends an environment on the box, with what it was running", async () => {
    start();
    const line = await connected();
    await ask(line, open("one"));
    const running = problem(ask(line, run("one", "wait")));
    await vi.waitFor(() => {
      expect(openIn(boxes)).toStrictEqual(["one"]);
    });
    line.close("one");
    await expect(running).resolves.toBe("not-open");
    await vi.waitFor(() => {
      expect(openIn(boxes)).toStrictEqual([]);
    });
  });

  it("never opens the same box twice", async () => {
    start();
    const line = await connected();
    await Promise.all([ask(line, open("one")), ask(line, open("two"))]);
    expect(new Set(openIn(boxes))).toStrictEqual(new Set(["one", "two"]));
    expect(line.free("code")).toBe(0);
  });

  it("uses no box that reaches something it shouldn't", async () => {
    for (const box of boxes) {
      box.leak = { leaves: true };
    }
    start();
    const line = await connected();
    expect(line.boxes.map((b) => b.closed)).toStrictEqual([false, false]);
    expect(runners.withRoom("code")).toStrictEqual([]);
    await expect(problem(ask(line, open("one")))).resolves.toBe("unsafe");
    expect(openIn(boxes)).toStrictEqual([]);
  });

  it("ends everything when its key is taken away", async () => {
    start();
    const line = await connected();
    await ask(line, open("one"));
    const running = problem(ask(line, run("one", "wait")));
    keys.clear();
    runners.drop("runner");
    await expect(running).resolves.toBe("away");
    await vi.waitFor(() => {
      expect(openIn(boxes)).toStrictEqual([]);
    });
    expect(runners.line("runner").connected).toBeFalsy();
  });

  it("does nothing with a key nobody made, and says so without the key", async () => {
    start(boxes, "another-key-that-opens-nothing-either");
    await vi.waitFor(() => {
      expect(said.some((s) => s.includes("refused the key"))).toBeTruthy();
    });
    expect(runners.line("runner").connected).toBeFalsy();
    expect(said.join("\n")).not.toContain("another-key");
  });

  it("ends what a server that started again knows nothing of", async () => {
    start();
    const line = await connected();
    await ask(line, open("one"));
    // The next answer comes from a memory with nothing in it.
    runners.line("runner").end();
    await vi.waitFor(() => {
      expect(openIn(boxes)).toStrictEqual([]);
    });
  });

  it("lets one link at a time use a key", async () => {
    start();
    const line = await connected();
    await ask(line, open("one"));
    start([new FakeBox("3")]);
    await vi.waitFor(() => {
      expect(said).toContain("Another runner is using this key");
    });
    await expect(problem(ask(line, run("one", "mine")))).resolves.toBe("none");
  });

  it("is let back in at once after it stopped", async () => {
    const first = start();
    const line = await connected();
    first.abort();
    await stops[0]?.done;
    const other = new FakeBox("3");
    start([other]);
    await vi.waitFor(() => {
      expect(line.boxes.map((b) => b.name)).toStrictEqual(["3"]);
    });
  });

  it.each([
    ["no key", {}, 401],
    ["a wrong key", { authorization: "Bearer wrong-key-wrong-key-wrong" }, 401],
    ["no link", { authorization: `Bearer ${KEY}` }, 400],
    [
      "something else than its boxes",
      { authorization: `Bearer ${KEY}`, [WIRE.who]: "me" },
      400,
    ],
  ])("turns away a request with %s", async (_what, headers, status) => {
    const res = await fetch(new URL("runner/next", url), {
      body: '{"boxes":"all"}',
      headers: { "content-type": "application/json", ...headers },
      method: "POST",
    });
    expect(res.status).toBe(status);
    await expect(res.text()).resolves.toBe("");
  });
});

describe("the server's side of a line", () => {
  const state = [{ closed: true, kind: "code", name: "1" }] as const;
  const never = new AbortController().signal;
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  const up = async (): Promise<RunnerLine> => {
    const line = new RunnerLine(vi.fn<() => void>());
    const first = line.next("me", [...state], never);
    await vi.advanceTimersByTimeAsync(WIRE.waitMs);
    await expect(first).resolves.toStrictEqual({ hold: [], jobs: [] });
    return line;
  };

  it("takes a link that went silent for gone, and fails what it was asked", async () => {
    const line = await up();
    const asked = problem(line.ask(open("one"), "code", { ms: 600_000 }));
    await vi.advanceTimersByTimeAsync(WIRE.lostMs - 1);
    expect(line.connected).toBeTruthy();
    await vi.advanceTimersByTimeAsync(1);
    expect(line.connected).toBeFalsy();
    await expect(asked).resolves.toBe("away");
    await expect(
      problem(line.ask(open("two"), "code", { ms: 1000 }))
    ).resolves.toBe("away");
  });

  it("shows a job to nobody but the link it was given to", async () => {
    const line = await up();
    const put: JobRequest = { env: "one", op: "put", path: "f", size: 1 };
    void problem(line.ask(open("one"), "code", { ms: 1000 }));
    const data = Buffer.from("x");
    void problem(line.ask(put, "code", { data, ms: 1000 }));
    const next = await line.next("me", [...state], never);
    const id = next?.jobs[1]?.id ?? "";
    expect(line.data("me", id)).toStrictEqual(data);
    expect(line.data("other", id)).toBeUndefined();
    expect(line.job("other", id)).toBeUndefined();
  });

  it("gives up on a job in time, and lets go of its environment", async () => {
    const line = await up();
    const asked = problem(line.ask(open("one"), "code", { ms: 1000 }));
    const next = await line.next("me", [...state], never);
    expect(next?.hold).toStrictEqual(["one"]);
    expect(next?.jobs).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1000);
    await expect(asked).resolves.toBe("timeout");
    const after = await line.next("me", [...state], never);
    expect(after).toStrictEqual({ hold: [], jobs: [] });
  });

  it("never sends again what may not have arrived", async () => {
    const line = await up();
    const asked = problem(line.ask(open("one"), "code", { ms: 1000 }));
    const next = await line.next("me", [...state], never);
    line.undelivered(next?.jobs ?? []);
    await expect(asked).resolves.toBe("not-open");
    const after = await line.next("me", [...state], never);
    expect(after).toStrictEqual({ hold: [], jobs: [] });
  });

  it("keeps the jobs for the question that is still being asked", async () => {
    const line = await up();
    const old = line.next("me", [...state], never);
    const now = line.next("me", [...state], never);
    await expect(old).resolves.toMatchObject({ jobs: [] });
    void problem(line.ask(open("one"), "code", { ms: 1000 }));
    const { jobs } = (await now) ?? {};
    expect(jobs).toHaveLength(1);
  });

  it("ends an environment at the end of its life", async () => {
    const line = await up();
    const asked = line.ask(open("one"), "code", { ms: 1000 });
    const next = await line.next("me", [...state], never);
    line.answered(next?.jobs[0]?.id ?? "", {});
    await asked;
    expect(line.free("code")).toBe(0);
    for (let at = 0; at < LIFE; at += WIRE.waitMs) {
      void line.next("me", [...state], never);
      // oxlint-disable-next-line no-await-in-loop -- time goes by in order
      await vi.advanceTimersByTimeAsync(WIRE.waitMs);
    }
    expect(line.free("code")).toBe(1);
  });
});

describe("what a link takes from a server", () => {
  it.each([
    ["https://popos.example", "https://popos.example/"],
    ["https://example.com/chat", "https://example.com/chat/"],
    ["http://popos:8787/", "http://popos:8787/"],
    ["http://127.0.0.1:8787", "http://127.0.0.1:8787/"],
    ["http://host.docker.internal:1", "http://host.docker.internal:1/"],
  ])("an address like %s", (typed, url) => {
    expect(serverUrl(typed)?.href).toBe(url);
  });

  it.each([
    "",
    "popos.example",
    "http://popos.example",
    "http://203.0.113.7",
    "http://127.evil.example",
    "https://me:secret@popos.example",
    "ftp://popos.example",
  ])("no key goes to %s", (typed) => {
    expect(serverUrl(typed)).toBeUndefined();
  });

  it.each([
    [{ hold: [], jobs: [{ ...open("one"), id: "a", kind: "code" }] }, true],
    [{ hold: ["one"] }, false],
    [{ hold: [1], jobs: [] }, false],
    [{ hold: [], jobs: [{ ...open("one"), id: "a", kind: "other" }] }, false],
    [
      { hold: [], jobs: [{ env: "one", id: "a", kind: "code", op: "close" }] },
      false,
    ],
  ])("only orders it knows: %j", (said, known) => {
    expect(nextOf(said) !== undefined).toBe(known);
  });
});
