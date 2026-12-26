// A runner and a server talking (docs/adr/0016): the real link and the real
// HTTP door, with boxes that are only objects. What the boxes themselves let
// through is in test/runner-docker.test.ts, and who may use one in
// test/postgres-computers.test.ts.
import { once } from "node:events";
import { createServer, IncomingMessage, request as requestTo } from "node:http";
import type { ClientRequest, Server } from "node:http";
import type { Socket } from "node:net";
import { json, text } from "node:stream/consumers";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { RunnerLine } from "../src/core/runners/line.ts";
import { Runners } from "../src/core/runners/runners.ts";
import { serve } from "../src/runner/serve.ts";
import type { ServeOptions } from "../src/runner/serve.ts";
import type { Got, JobRequest, Question } from "../src/runner/wire.ts";
import {
  JobError,
  nextOf,
  questionOf,
  serverUrl,
  WIRE,
} from "../src/runner/wire.ts";
import { answerRunner } from "../src/server/runner-door.ts";
import { FakeBox } from "./helpers/fake-box";

const keyOf = (letter: string): string => `popos-runner-${letter.repeat(43)}`;
const KEY = keyOf("a");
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

// For longer than any test: nothing ends here because its time ran out.
const ask = async (line: RunnerLine, request: JobRequest, data?: Uint8Array) =>
  await line.ask(request, "code", { data, ms: LIFE });

// On a busy machine too.
const soon = async (seen: () => Promise<void> | void): Promise<void> => {
  await vi.waitFor(seen, { timeout: 4000 });
};

// What a question hears, once it does.
const hears = (asked: Promise<unknown>) => {
  const heard = vi.fn<(next: unknown) => void>();
  void (async () => {
    heard(await asked);
  })();
  return heard;
};

const openIn = (boxes: readonly FakeBox[]): string[] =>
  boxes.flatMap(({ env }) => env ?? []);

const BYTES = "application/octet-stream";
const headersOf = (type = "application/json"): Record<string, string> => ({
  authorization: `Bearer ${KEY}`,
  "content-type": type,
  [WIRE.who]: "mine",
});

describe("a runner connected to a server", () => {
  let runners: Runners;
  let server: Server;
  let url: URL;
  let boxes: FakeBox[];
  let keys: Map<string, string>;
  let said: string[];
  let looked: number;
  // What a look at the keys waits for.
  let gate: Promise<unknown>;
  let hungUp: number;
  // How many answers of the link the server is not there to take.
  let missed: number;
  const stops: { done: Promise<void>; stop: AbortController }[] = [];

  const post = async (
    path: string,
    body: string,
    type?: string
  ): Promise<Response> =>
    await fetch(new URL(path, url), {
      body,
      headers: headersOf(type),
      method: "POST",
    });

  const statusOf = async (...o: Parameters<typeof post>): Promise<number> => {
    const { status } = await post(...o);
    return status;
  };

  // A request whose body is not over yet.
  const begin = (path: string, part: string, type?: string): ClientRequest => {
    const req = requestTo(new URL(path, url), {
      headers: headersOf(type),
      method: "POST",
    });
    req.on("error", () => {});
    req.write(part);
    return req;
  };

  const start = (
    own: FakeBox[] = boxes,
    key = KEY,
    o: Partial<ServeOptions> = {}
  ): AbortController => {
    const stop = new AbortController();
    const done = serve({
      boxes: own,
      key,
      say: (line) => {
        said.push(line);
      },
      signal: stop.signal,
      url,
      ...o,
    });
    stops.push({ done, stop });
    return stop;
  };
  const connected = async (): Promise<RunnerLine> => {
    const line = runners.line("runner");
    await soon(() => {
      expect(line.connected).toBeTruthy();
    });
    return line;
  };
  beforeEach(async () => {
    runners = new Runners();
    boxes = [new FakeBox("1"), new FakeBox("2")];
    keys = new Map([[KEY, "runner"]]);
    said = [];
    looked = 0;
    missed = 0;
    gate = Promise.resolve();
    hungUp = 0;
    const door = {
      bodyMs: 1000,
      runnerOf: async (key: string) => {
        looked += 1;
        await gate;
        return keys.get(key);
      },
      runners,
    };
    server = createServer((req, res) => {
      res.once("close", () => {
        hungUp += res.writableFinished ? 0 : 1;
      });
      const at = new URL(req.url ?? "/", "http://x");
      if (at.pathname === "/runner/answer" && missed > 0) {
        missed -= 1;
        res.writeHead(503).end();
        return;
      }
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
    for (const box of boxes) {
      box.careless = true;
    }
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
    await soon(() => {
      expect(openIn(boxes)).toStrictEqual(["one"]);
    });
    line.close("one");
    await expect(running).resolves.toBe("not-open");
    await soon(() => {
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
    expect(line.boxes.map((b) => b.standing)).toStrictEqual(["open", "open"]);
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
    await soon(() => {
      expect(openIn(boxes)).toStrictEqual([]);
    });
    expect(runners.line("runner").connected).toBeFalsy();
  });

  it("does nothing with a key nobody made, and says so without the key", async () => {
    start(boxes, keyOf("b"));
    await soon(() => {
      expect(said.some((s) => s.includes("refused the key"))).toBeTruthy();
    });
    expect(runners.line("runner").connected).toBeFalsy();
    expect(said.join("\n")).not.toContain(keyOf("b"));
  });

  it("ends what a server that started again knows nothing of", async () => {
    start();
    const line = await connected();
    await ask(line, open("one"));
    // The next answer comes from a memory with nothing in it.
    runners.line("runner").end();
    await soon(() => {
      expect(openIn(boxes)).toStrictEqual([]);
    });
  });

  it("lets one link at a time use a key", async () => {
    start();
    const line = await connected();
    await ask(line, open("one"));
    start([new FakeBox("3")]);
    await soon(() => {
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
    await soon(() => {
      expect(line.boxes.map((b) => b.name)).toStrictEqual(["3"]);
    });
  });

  it("is let back in while its old line still looks open", async () => {
    // Something on the way that never says a link hung up.
    const lines = new Set<ClientRequest>();
    const between = createServer((req, res) => {
      const { headers, method } = req;
      const on = requestTo(
        new URL(req.url ?? "/", url),
        { headers, method },
        (answer) => {
          res.writeHead(answer.statusCode ?? 502, answer.headers);
          answer.pipe(res);
        }
      );
      on.on("error", () => {});
      lines.add(on);
      req.pipe(on);
    });
    between.listen(0, "127.0.0.1");
    await once(between, "listening");
    const at = between.address();
    const port = typeof at === "object" ? at?.port : undefined;
    const first = start(boxes, KEY, {
      url: new URL(`http://127.0.0.1:${port}/`),
    });
    const line = await connected();
    await soon(() => {
      expect(said).toContain("Connected to the server");
      expect(line.requests).toBe(1);
    });
    first.abort();
    await stops[0]?.done;
    start([new FakeBox("3")]);
    await soon(() => {
      expect(said).not.toContain("Another runner is using this key");
      expect(line.requests).toBe(2);
    });
    for (const on of lines) {
      on.destroy();
    }
    await soon(() => {
      expect(line.boxes.map((b) => b.name)).toStrictEqual(["3"]);
    });
    expect(said).not.toContain("Another runner is using this key");
    between.closeAllConnections();
    between.close();
  });

  it.each([
    ["no key", {}, 401],
    ["a wrong key", { authorization: `Bearer ${keyOf("b")}` }, 401],
    ["no link", { authorization: `Bearer ${KEY}` }, 400],
    [
      "something else than its boxes",
      { authorization: `Bearer ${KEY}`, [WIRE.who]: "me" },
      400,
    ],
    [
      "nothing about what it holds",
      { authorization: `Bearer ${KEY}`, [WIRE.who]: "me" },
      400,
      '{"boxes":[]}',
    ],
    [
      "something else than what it got",
      { authorization: `Bearer ${KEY}`, [WIRE.who]: "me" },
      400,
      '{"boxes":[],"got":{"jobs":["a"]},"hold":[]}',
    ],
  ])(
    "turns away a request with %s",
    async (_what, headers, status, body = '{"boxes":"all","hold":[]}') => {
      const res = await fetch(new URL("runner/next", url), {
        body,
        headers: { "content-type": "application/json", ...headers },
        method: "POST",
      });
      expect(res.status).toBe(status);
      await expect(res.text()).resolves.toBe("");
    }
  );

  it("looks up nothing that could not be a key", async () => {
    const answers = await Promise.all(
      ["Bearer ", `Bearer ${KEY}b`, "Bearer me", KEY.slice(1)].map(
        async (authorization) =>
          await fetch(new URL("runner/next", url), {
            headers: { authorization },
            method: "POST",
          })
      )
    );
    expect(answers.map((res) => res.status)).toStrictEqual([
      401, 401, 401, 401,
    ]);
    expect(looked).toBe(0);
  });

  it("refuses what no box would take, and nobody else's work with it", async () => {
    start();
    const line = await connected();
    await Promise.all([ask(line, open("one")), ask(line, open("two"))]);
    const [long, other] = await Promise.all([
      problem(ask(line, run("one", "x".repeat(70_000)))),
      problem(ask(line, run("two", "hello"))),
    ]);
    expect([long, other]).toStrictEqual(["invalid", "none"]);
    await expect(problem(ask(line, run("one", "still")))).resolves.toBe("none");
  });

  it("checks again a box that didn't answer, or that reached something", async () => {
    const [slow, leaky] = boxes;
    if (slow === undefined || leaky === undefined) {
      throw new Error("Two boxes are needed");
    }
    slow.slow = true;
    leaky.leak = { leaves: true };
    start(boxes, KEY, { times: { lookMs: 50 } });
    const line = await connected();
    expect(line.boxes.map((b) => b.standing)).toStrictEqual(["silent", "open"]);
    expect(runners.without("code")).toBe("unsafe");
    slow.slow = false;
    leaky.leak = {};
    await soon(() => {
      expect(said).toContain("code 1: closed");
      expect(said).toContain("code 2: closed");
    });
    // The server hears of it with the next question.
    await ask(line, open("one"));
    await soon(() => {
      expect(line.boxes.map((b) => b.standing)).toStrictEqual([
        "closed",
        "closed",
      ]);
    });
    // Said once for each change, however many times it was looked at.
    expect(said.filter((s) => s === "code 1: closed")).toHaveLength(1);
  });

  it("learns nothing of a box someone else is using", async () => {
    const [, leaky] = boxes;
    if (leaky === undefined) {
      throw new Error("Two boxes are needed");
    }
    leaky.leak = { leaves: true };
    start(boxes, KEY, { times: { lookMs: 50 } });
    const line = await connected();
    // As a check by hand does.
    leaky.env = "by hand";
    await soon(() => {
      expect(said).toContain("code 2: in use");
    });
    // The question that brings the second job is asked after that.
    await ask(line, open("one"));
    await ask(line, run("one", "hello"));
    expect(line.boxes.map((b) => b.standing)).toStrictEqual(["closed", "open"]);
  });

  it("tells a runner that doesn't answer from one with no room", async () => {
    for (const box of boxes) {
      box.slow = true;
    }
    start(boxes, KEY, { times: { openMs: 50 } });
    const line = await connected();
    await expect(problem(ask(line, open("one")))).resolves.toBe("away");
    for (const box of boxes) {
      box.slow = false;
    }
    await ask(line, open("two"));
    await ask(line, open("three"));
    await expect(problem(ask(line, open("four")))).resolves.toBe("taken");
  });

  it("says again an answer the server was not there to take", async () => {
    start(boxes, KEY, { times: { firstMs: 10 } });
    const line = await connected();
    await ask(line, open("one"));
    missed = 4;
    const { ran } = await ask(line, run("one", "hello"));
    expect(ran?.stdout).toBe("hello");
    expect(missed).toBe(0);
  });

  it("ends everything on its own when the server is gone for too long", async () => {
    start(boxes, KEY, { times: { lostMs: 300 } });
    const line = await connected();
    await ask(line, open("one"));
    expect(openIn(boxes)).toStrictEqual(["one"]);
    server.close();
    server.closeAllConnections();
    await vi.waitFor(
      () => {
        expect(openIn(boxes)).toStrictEqual([]);
      },
      { timeout: 3000 }
    );
  });

  it("lets the server close while it goes on asking", async () => {
    start();
    await connected();
    const closed = once(server, "close");
    runners.stop();
    server.close();
    await expect(closed).resolves.toBeDefined();
    expect(runners.stopped).toBeTruthy();
  });

  // Something on the way that can take the whole answer to a question, so the
  // server sent it, and then hang up on the link.
  const losing = async () => {
    // How long the one it lost was. -1: none yet.
    const way = { lose: false, lost: -1 };
    const between = createServer((req, res) => {
      const { headers, method } = req;
      const on = requestTo(
        new URL(req.url ?? "/", url),
        { headers, method },
        (answer) => {
          if (way.lose && req.url === "/runner/next") {
            way.lose = false;
            void (async () => {
              const whole = await text(answer);
              way.lost = whole.length;
              res.destroy();
            })();
            return;
          }
          res.writeHead(answer.statusCode ?? 502, answer.headers);
          answer.pipe(res);
        }
      );
      on.on("error", () => {
        res.destroy();
      });
      req.pipe(on);
    });
    between.listen(0, "127.0.0.1");
    await once(between, "listening");
    const at = between.address();
    const port = typeof at === "object" ? at?.port : undefined;
    const stop = start(boxes, KEY, {
      times: { firstMs: 10 },
      url: new URL(`http://127.0.0.1:${port}/`),
    });
    const over = (): void => {
      stop.abort();
      between.closeAllConnections();
      between.close();
    };
    // It heard the first answer, so the next one is what a test asks for.
    await soon(() => {
      expect(said).toContain("Connected to the server");
    });
    return { line: await connected(), over, way };
  };

  it("ends an environment when the answer that said so is lost on its way", async () => {
    const { line, over, way } = await losing();
    await ask(line, open("one"));
    expect(openIn(boxes)).toStrictEqual(["one"]);
    way.lose = true;
    line.close("one");
    await soon(() => {
      expect(openIn(boxes)).toStrictEqual([]);
    });
    expect(way.lose).toBeFalsy();
    over();
  });

  // The server's system takes the shorter ones whole on every platform, and any
  // of them on Windows, so nothing there breaks off.
  it.each([
    ["300 bytes", 300],
    ["100 kB", 100_000],
    ["1 MB", 1_000_000],
  ])(
    "fails at once what was lost on its way in an answer of %s",
    async (_long, size) => {
      const { line, over, way } = await losing();
      await ask(line, open("one"));
      way.lose = true;
      const each = Math.min(size, 50_000);
      const went = await Promise.all(
        Array.from(
          { length: size / each },
          async () => await problem(ask(line, run("one", "x".repeat(each))))
        )
      );
      expect(new Set(went)).toStrictEqual(new Set(["not-open"]));
      expect(way.lost).toBeGreaterThan(size);
      await soon(() => {
        expect(openIn(boxes)).toStrictEqual([]);
      });
      // It was not sent again, and the link goes on with the next.
      await ask(line, open("two"));
      await ask(line, run("two", "hello"));
      expect(boxes.flatMap(({ ran }) => ran)).toStrictEqual(["hello"]);
      over();
    }
  );

  it("fails at once the opening of an environment that was lost on its way", async () => {
    const { line, over, way } = await losing();
    way.lose = true;
    await expect(problem(ask(line, open("one")))).resolves.toBe("not-open");
    expect(boxes.flatMap(({ opened }) => opened)).not.toContain("one");
    over();
  });

  it("goes on with what arrived, once, while other questions come and go", async () => {
    const { line, over, way } = await losing();
    await ask(line, open("one"));
    const long = hears(problem(ask(line, run("one", "wait"))));
    await soon(() => {
      expect(boxes.some(({ busy }) => busy)).toBeTruthy();
    });
    await ask(line, open("two"));
    await ask(line, run("two", "hello"));
    // One of another environment is lost, and only that one ends.
    way.lose = true;
    await expect(problem(ask(line, run("two", "lost")))).resolves.toBe(
      "not-open"
    );
    await soon(() => {
      expect(openIn(boxes)).toStrictEqual(["one"]);
    });
    expect(long).not.toHaveBeenCalled();
    expect(boxes.flatMap(({ ran }) => ran).toSorted()).toStrictEqual([
      "hello",
      "wait",
    ]);
    line.close("one");
    await soon(() => {
      expect(long).toHaveBeenCalledWith("not-open");
    });
    over();
  });

  it("takes its key nowhere the server sends it", async () => {
    const reached = vi.fn<() => void>();
    const elsewhere = createServer((_req, res) => {
      reached();
      res.end();
    });
    elsewhere.listen(0, "127.0.0.1");
    await once(elsewhere, "listening");
    const at = elsewhere.address();
    const port = typeof at === "object" ? at?.port : undefined;
    const sends = createServer((_req, res) => {
      const location = `http://127.0.0.1:${port}/runner/next`;
      res.writeHead(307, { location }).end();
    });
    sends.listen(0, "127.0.0.1");
    await once(sends, "listening");
    const from = sends.address();
    const first = typeof from === "object" ? from?.port : undefined;
    start(boxes, KEY, { url: new URL(`http://127.0.0.1:${first}/`) });
    await soon(() => {
      expect(said).toContain("The server doesn't answer. Trying again");
    });
    expect(reached).not.toHaveBeenCalled();
    for (const one of [sends, elsewhere]) {
      one.closeAllConnections();
      one.close();
    }
  });

  // A link that keeps to no rule but its key.
  describe("facing a link of someone else's making", () => {
    const state = [{ kind: "code", name: "1", standing: "closed" }];
    // Without got, as a link from before it said so.
    const question = async (got?: Got) => {
      const res = await post(
        "runner/next",
        JSON.stringify({ boxes: state, got, hold: [] })
      );
      return nextOf(await res.json());
    };
    // An environment open on it, and the next job it was given.
    const given = async (
      job: JobRequest,
      data?: Uint8Array
    ): Promise<{ id: string; line: RunnerLine; went: Promise<string> }> => {
      await question();
      const line = runners.line("runner");
      const opened = problem(ask(line, open("one")));
      const first = await question();
      const answer = `runner/answer?job=${first?.jobs[0]?.id}`;
      await expect(statusOf(answer, '{"ok":true}')).resolves.toBe(204);
      await expect(opened).resolves.toBe("none");
      const went = problem(ask(line, job, data));
      const second = await question();
      return { id: second?.jobs[0]?.id ?? "", line, went };
    };
    const get: JobRequest = { env: "one", most: 10, op: "get", path: "f" };

    it("reads one answer to a job at a time, and another when that one broke off", async () => {
      const { id, line, went } = await given(get);
      const path = `runner/answer?job=${id}`;
      const cut = begin(path, "abc", BYTES);
      await soon(() => {
        expect(line.requests).toBe(1);
      });
      await expect(statusOf(path, "whole", BYTES)).resolves.toBe(409);
      cut.destroy();
      await soon(async () => {
        await expect(statusOf(path, "whole", BYTES)).resolves.toBe(204);
      });
      await expect(went).resolves.toBe("none");
      await expect(statusOf(path, "whole", BYTES)).resolves.toBe(404);
    });

    it("stops reading an answer longer than was asked for", async () => {
      const { id, went } = await given(get);
      const endless = begin(`runner/answer?job=${id}`, "x".repeat(11), BYTES);
      // One that was only late would leave the job waiting.
      await expect(went).resolves.toBe("broken");
      endless.destroy();
    });

    it("lets go of a body that never ends, and of whoever stops reading", async () => {
      const { id, line } = await given(get);
      const slow = begin(`runner/answer?job=${id}`, "abc", BYTES);
      await soon(() => {
        expect(slow.destroyed).toBeTruthy();
      });

      const size = 20_000_000;
      const put: JobRequest = { env: "one", op: "put", path: "f", size };
      void problem(ask(line, put, Buffer.alloc(size)));
      const asked = await question();
      const path = `runner/file?job=${asked?.jobs[0]?.id}`;
      const file = requestTo(new URL(path, url), {
        headers: headersOf(),
        method: "POST",
      });
      file.on("error", () => {});
      file.end();
      // It starts to come, and nobody reads it.
      file.on("response", (res) => {
        res.on("error", () => {});
      });
      await once(file, "response");
      await soon(() => {
        expect(line.requests).toBe(0);
      });
      // The file is given once.
      await expect(statusOf(path, "")).resolves.toBe(404);
    });

    it("takes a command's result only when it is one", async () => {
      const { id, went } = await given(run("one", "hello"));
      const ran = {
        code: 0,
        cut: false,
        stderr: "",
        stdout: 7,
        timedOut: false,
      };
      await post(`runner/answer?job=${id}`, JSON.stringify({ ok: true, ran }));
      await expect(went).resolves.toBe("broken");
    });

    // A question whose answer has begun to come, and how each job in it goes:
    // more than fits on its way to someone who doesn't read.
    const flooded = async () => {
      await given(run("one", "hello"));
      const line = runners.line("runner");
      const asking = begin("runner/next", "", undefined);
      asking.end(JSON.stringify({ boxes: state, hold: ["one"] }));
      await soon(() => {
        expect(line.requests).toBe(1);
      });
      const jobs = Array.from(
        { length: 200 },
        async () => await problem(ask(line, run("one", "x".repeat(60_000))))
      );
      const came: unknown[] = await once(asking, "response");
      const [answer] = came;
      if (!(answer instanceof IncomingMessage)) {
        throw new TypeError("The question was not answered");
      }
      return { answer, asking, jobs, line };
    };

    it("ends what it was asked when the question broke off on the way back", async () => {
      const { asking, jobs } = await flooded();
      asking.destroy();
      await expect(question({ jobs: [], nth: 1 })).resolves.toStrictEqual({
        hold: [],
        jobs: [],
      });
      const went = await Promise.all(jobs);
      expect(new Set(went)).toStrictEqual(new Set(["not-open"]));
    });

    // Before the link asks again. Counted as written: as before Node 24.20 and
    // 26.7, whichever runs this. Windows takes a whole answer at once, however
    // long, so there it is never cut off midway.
    it.skipIf(process.platform === "win32").each([
      ["", false],
      [" and counted as written", true],
    ])(
      "ends it by itself when the answer was cut off midway%s",
      async (_how, written) => {
        server.prependListener("request", (_req, res) => {
          if (written) {
            Object.defineProperty(res, "writableFinished", { value: true });
          }
        });
        const { asking, jobs } = await flooded();
        asking.destroy();
        const went = await Promise.all(jobs);
        expect(new Set(went)).toStrictEqual(new Set(["not-open"]));
      }
    );

    it("keeps what it was asked when it hung up with the whole answer", async () => {
      let there: Socket | undefined;
      server.on("request", (req) => {
        there = req.socket;
      });
      const { answer, jobs, line } = await flooded();
      const { socket } = answer;
      const next = nextOf(await json(answer));
      expect(next?.jobs).toHaveLength(200);
      await soon(() => {
        expect(line.requests).toBe(0);
      });
      socket.resetAndDestroy();
      await soon(() => {
        expect(there?.closed).toBeTruthy();
      });
      // Its environment is still there, and nothing is given twice.
      await expect(question()).resolves.toStrictEqual({
        hold: ["one"],
        jobs: [],
      });
      const ran = {
        code: 0,
        cut: false,
        stderr: "",
        stdout: "",
        timedOut: false,
      };
      const path = `runner/answer?job=${next?.jobs[0]?.id}`;
      const answered = await statusOf(path, JSON.stringify({ ok: true, ran }));
      expect(answered).toBe(204);
      await expect(jobs[0]).resolves.toBe("none");
    });

    it("gives nothing to a question that hung up as soon as it was asked", async () => {
      await question();
      const line = runners.line("runner");
      const opened = problem(ask(line, open("one")));
      // Between the end of what it says and the server going on with it.
      server.prependOnceListener("request", (req, res) => {
        req.once("end", () => {
          res.destroy();
          res.emit("close");
        });
      });
      await expect(question()).rejects.toThrow("fetch failed");
      await expect(question()).resolves.toMatchObject({
        jobs: [{ env: "one", op: "open" }],
      });
      line.close("one");
      await expect(opened).resolves.toBe("not-open");
    });

    it("counts no request that hung up while its key was looked up", async () => {
      const line = runners.line("runner");
      const keyhole = new EventTarget();
      gate = once(keyhole, "found");
      const gone = begin("runner/next", "{");
      await soon(() => {
        expect(looked).toBe(1);
      });
      gone.destroy();
      await soon(() => {
        expect(hungUp).toBe(1);
      });
      keyhole.dispatchEvent(new Event("found"));
      await question();
      await soon(() => {
        expect(line.requests).toBe(0);
      });
    });

    it("knows nothing of a runner removed while its key was looked up", async () => {
      const keyhole = new EventTarget();
      gate = once(keyhole, "found");
      const asked = statusOf(
        "runner/next",
        JSON.stringify({ boxes: state, hold: [] })
      );
      await soon(() => {
        expect(looked).toBe(1);
      });
      runners.drop("runner");
      keyhole.dispatchEvent(new Event("found"));
      await expect(asked).resolves.toBe(401);
      expect(runners.withRoom("code")).toStrictEqual([]);
    });

    it("has only so many requests under way", async () => {
      await question();
      const line = runners.line("runner");
      expect(line.requests).toBe(0);
      line.requests = WIRE.requests;
      await expect(statusOf("runner/next", "{}")).resolves.toBe(429);
      line.requests = 0;
    });
  });
});

describe("the runners of an installation", () => {
  it("tells once of all a link says in a moment", async () => {
    vi.useFakeTimers();
    const runners = new Runners();
    const changed = vi.fn<() => void>();
    runners.changed = changed;
    const line = runners.line("runner");
    const { signal } = new AbortController();
    for (let n = 0; n < 100; n += 1) {
      const standing = n % 2 === 0 ? "closed" : "open";
      void line.next(
        "me",
        { boxes: [{ kind: "code", name: "1", standing }], hold: [] },
        signal
      );
    }
    await vi.advanceTimersByTimeAsync(1000);
    expect(changed).toHaveBeenCalledOnce();
    runners.stop();
    vi.useRealTimers();
  });
});

describe("the server's side of a line", () => {
  const state = [{ kind: "code", name: "1", standing: "closed" }] as const;
  const never = new AbortController().signal;
  const says = (...hold: string[]) => ({ boxes: [...state], hold });
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  const up = async (): Promise<RunnerLine> => {
    const line = new RunnerLine(vi.fn<() => void>());
    // Let in, it hears at once that there is nothing to hold.
    const first = await line.next("me", says(), never);
    expect(first).toStrictEqual({ hold: [], jobs: [] });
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

  const NOTHING = { hold: [], jobs: [] };

  it("lets a link in as soon as the one before hangs up", async () => {
    const line = await up();
    const gone = new AbortController();
    void line.next("me", says(), gone.signal);
    const heard = hears(line.next("back", says(), never));
    await vi.advanceTimersByTimeAsync(1000);
    expect(heard).not.toHaveBeenCalled();
    gone.abort();
    await vi.advanceTimersByTimeAsync(100);
    expect(heard).toHaveBeenCalledWith(NOTHING);
    expect(line.is("back")).toBeTruthy();
  });

  it("lets a link in soon after the one before stopped between two questions", async () => {
    const line = await up();
    const heard = hears(line.next("back", says(), never));
    // As long as one that is still there may take to ask again.
    await vi.advanceTimersByTimeAsync(1500);
    expect(heard).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1000);
    expect(heard).toHaveBeenCalledWith(NOTHING);
    expect(line.is("back")).toBeTruthy();
  });

  it("turns a second link away and leaves the first at its work", async () => {
    const line = await up();
    const opened = line.ask(open("one"), "code", { ms: LIFE });
    const first = await line.next("me", says(), never);
    line.answered(first?.jobs[0]?.id ?? "", {});
    await opened;
    const mine = line.next("me", says("one"), never);
    const heard = hears(line.next("other", says(), never));
    // The first is given a job meanwhile, and is back in time.
    await vi.advanceTimersByTimeAsync(1000);
    const went = problem(line.ask(run("one", "x"), "code", { ms: LIFE }));
    const { jobs } = (await mine) ?? {};
    await vi.advanceTimersByTimeAsync(900);
    void line.next("me", says("one"), never);
    await vi.advanceTimersByTimeAsync(200);
    expect(heard).toHaveBeenCalledWith(undefined);
    expect(line.is("me")).toBeTruthy();
    expect(line.holds("one")).toBeTruthy();
    const ran = {
      code: 0,
      cut: false,
      stderr: "",
      stdout: "",
      timedOut: false,
    };
    line.answered(jobs?.[0]?.id ?? "", { ran });
    await expect(went).resolves.toBe("none");
  });

  it("waits only once for a link it turned away", async () => {
    const line = await up();
    const gone = new AbortController();
    const mine = line.next("me", says(), gone.signal);
    const heard = hears(line.next("other", says(), never));
    await vi.advanceTimersByTimeAsync(2100);
    expect(heard).toHaveBeenCalledWith(undefined);
    await expect(line.next("other", says(), never)).resolves.toBeUndefined();
    // Between two questions of the first, for longer than one that comes back
    // would have to wait.
    void problem(line.ask(open("one"), "code", { ms: LIFE }));
    await mine;
    await vi.advanceTimersByTimeAsync(5000);
    await expect(line.next("other", says(), never)).resolves.toBeUndefined();
    expect(line.holds("one")).toBeTruthy();
  });

  it("lets in only one of two that come back together", async () => {
    const line = await up();
    const gone = new AbortController();
    void line.next("me", says(), gone.signal);
    const one = hears(line.next("one", says(), never));
    const two = hears(line.next("two", says(), never));
    await vi.advanceTimersByTimeAsync(500);
    gone.abort();
    await vi.advanceTimersByTimeAsync(100);
    void line.next("one", says(), never);
    await vi.advanceTimersByTimeAsync(3000);
    expect(one).toHaveBeenCalledWith(NOTHING);
    expect(two).toHaveBeenCalledWith(undefined);
    expect(line.is("one")).toBeTruthy();
  });

  it("lets in only one of two that come at the same moment", async () => {
    const line = new RunnerLine(vi.fn<() => void>());
    const one = hears(line.next("one", says(), never));
    const two = hears(line.next("two", says(), never));
    await vi.advanceTimersByTimeAsync(10);
    expect(one).toHaveBeenCalledWith(NOTHING);
    expect(two).not.toHaveBeenCalled();
    expect(line.is("one")).toBeTruthy();
  });

  it("lets in no link that hung up while it waited", async () => {
    const line = await up();
    const mine = new AbortController();
    void line.next("me", says(), mine.signal);
    const gone = new AbortController();
    const heard = hears(line.next("back", says(), gone.signal));
    await vi.advanceTimersByTimeAsync(500);
    gone.abort();
    await vi.advanceTimersByTimeAsync(100);
    expect(heard).toHaveBeenCalledWith(undefined);
    // It asks again, and is still one that has just come.
    const again = hears(line.next("back", says(), never));
    await vi.advanceTimersByTimeAsync(500);
    expect(again).not.toHaveBeenCalled();
    mine.abort();
    await vi.advanceTimersByTimeAsync(100);
    expect(again).toHaveBeenCalledWith(NOTHING);
  });

  it("leaves the first its work when both lines break at once", async () => {
    const line = await up();
    void problem(line.ask(open("one"), "code", { ms: LIFE }));
    await line.next("me", says(), never);
    const cut = new AbortController();
    void line.next("me", says("one"), cut.signal);
    void line.next("other", says(), cut.signal);
    await vi.advanceTimersByTimeAsync(500);
    cut.abort();
    await vi.advanceTimersByTimeAsync(1000);
    void line.next("me", says("one"), never);
    expect(line.is("me")).toBeTruthy();
    expect(line.holds("one")).toBeTruthy();
  });

  it("looks once more before it turns a link away", async () => {
    const line = await up();
    const gone = new AbortController();
    void line.next("me", says(), gone.signal);
    const heard = hears(line.next("back", says(), never));
    await vi.advanceTimersByTimeAsync(500);
    // The server stood still, and hears only afterwards that the first hung up.
    vi.setSystemTime(Date.now() + 5000);
    await vi.advanceTimersByTimeAsync(50);
    gone.abort();
    await vi.advanceTimersByTimeAsync(50);
    expect(heard).toHaveBeenCalledWith(NOTHING);
  });

  it("takes one that asks twice while it waits for one link", async () => {
    const line = await up();
    const gone = new AbortController();
    void line.next("me", says(), gone.signal);
    const heard = hears(line.next("back", says(), never));
    await vi.advanceTimersByTimeAsync(500);
    const again = hears(line.next("back", says(), never));
    gone.abort();
    await vi.advanceTimersByTimeAsync(100);
    expect(heard).toHaveBeenCalledWith(NOTHING);
    // The second one is asked as any other, and hears of the next job.
    expect(again).not.toHaveBeenCalled();
    void problem(line.ask(open("one"), "code", { ms: LIFE }));
    await vi.advanceTimersByTimeAsync(100);
    expect(again).toHaveBeenCalledWith(
      expect.objectContaining({ hold: ["one"] })
    );
  });

  it("lets nobody in once its key was taken away", async () => {
    const line = await up();
    void line.next("me", says(), never);
    const heard = hears(line.next("back", says(), never));
    await vi.advanceTimersByTimeAsync(500);
    line.end();
    await vi.advanceTimersByTimeAsync(3000);
    expect(heard).toHaveBeenCalledWith(NOTHING);
    expect(line.connected).toBeFalsy();
  });

  it("shows a job to nobody but the link it was given to", async () => {
    const line = await up();
    const put: JobRequest = { env: "one", op: "put", path: "f", size: 1 };
    void problem(line.ask(open("one"), "code", { ms: 1000 }));
    const data = Buffer.from("x");
    void problem(line.ask(put, "code", { data, ms: 1000 }));
    const next = await line.next("me", says(), never);
    const id = next?.jobs[1]?.id ?? "";
    expect(line.data("other", id)).toBeUndefined();
    expect(line.data("me", id)).toStrictEqual(data);
    expect(line.answering("other", id)).toBeUndefined();
  });

  it("gives up on a job in time, and lets go of its environment", async () => {
    const line = await up();
    const asked = problem(line.ask(open("one"), "code", { ms: 1000 }));
    const next = await line.next("me", says(), never);
    expect(next?.hold).toStrictEqual(["one"]);
    expect(next?.jobs).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1000);
    await expect(asked).resolves.toBe("timeout");
    const after = await line.next("me", says(), never);
    expect(after).toStrictEqual({ hold: [], jobs: [] });
  });

  it("never sends again what may not have arrived", async () => {
    const line = await up();
    const asked = problem(line.ask(open("one"), "code", { ms: 1000 }));
    const next = await line.next("me", says(), never);
    line.undelivered(next?.jobs ?? []);
    await expect(asked).resolves.toBe("not-open");
    const after = await line.next("me", says(), never);
    expect(after).toStrictEqual({ hold: [], jobs: [] });
  });

  const got = (nth: number, ...jobs: string[]) => ({
    ...says("one"),
    got: { jobs, nth },
  });
  // An environment open on it, by a link that says what it got.
  const opened = async (): Promise<RunnerLine> => {
    const line = new RunnerLine(vi.fn<() => void>());
    await line.next("me", { ...says(), got: { jobs: [], nth: 1 } }, never);
    const asked = ask(line, open("one"));
    const next = await line.next("me", got(2), never);
    line.answered(next?.jobs[0]?.id ?? "", {});
    await asked;
    return line;
  };
  // The next job it is given, and how it goes, once it does.
  const handed = async (line: RunnerLine, question: Question) => {
    const went = hears(problem(ask(line, run("one", "x"))));
    const { jobs } = (await line.next("me", question, never)) ?? {};
    expect(jobs).toHaveLength(1);
    return { id: jobs?.[0]?.id ?? "", went };
  };

  it("fails what a link says it did not get, and nothing else", async () => {
    const line = await opened();
    // It was already answered, so the environment is there all the same.
    const { id, went } = await handed(line, got(3));
    // Another question got lost, and this one says the same of the last answer.
    void line.next("me", got(5, id), never);
    await vi.advanceTimersByTimeAsync(10);
    expect(went).not.toHaveBeenCalled();
    // Said once: it is never asked about again.
    const lost = await handed(line, got(6));
    await vi.advanceTimersByTimeAsync(10);
    expect(went).not.toHaveBeenCalled();
    await expect(
      line.next("me", got(7, id, "someone-else"), never)
    ).resolves.toStrictEqual({ hold: [], jobs: [] });
    expect(lost.went).toHaveBeenCalledWith("not-open");
  });

  it("believes nothing a question says that is read after a later one", async () => {
    const line = await opened();
    const { id, went } = await handed(line, got(5));
    const waiting = hears(line.next("me", got(6, id), never));
    // Both the one asked before it and the same one a second time.
    await expect(
      Promise.all([4, 6].map(async (n) => await line.next("me", got(n), never)))
    ).resolves.toStrictEqual([
      { hold: ["one"], jobs: [] },
      { hold: ["one"], jobs: [] },
    ]);
    expect(went).not.toHaveBeenCalled();
    // The one still being asked keeps its turn.
    expect(waiting).not.toHaveBeenCalled();
    void problem(ask(line, run("one", "y")));
    await vi.advanceTimersByTimeAsync(10);
    expect(waiting).toHaveBeenCalledWith(
      expect.objectContaining({
        jobs: [expect.objectContaining({ command: "y" })],
      })
    );
    // Read late now, after a job it can't know of.
    await line.next("me", got(5, id), never);
    expect(line.holds("one")).toBeTruthy();
  });

  it("waits for the time of a job when its link doesn't say what it got", async () => {
    const line = await up();
    const asked = hears(problem(line.ask(open("one"), "code", { ms: 10_000 })));
    await line.next("me", says(), never);
    void line.next("me", says("one"), never);
    await vi.advanceTimersByTimeAsync(9999);
    expect(asked).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(asked).toHaveBeenCalledWith("timeout");
  });

  it("lets a link say nothing of what another runner was given", async () => {
    const [mine, other] = [await opened(), await opened()];
    const kept = await handed(other, got(3));
    const lost = await handed(mine, got(3));
    await mine.next("me", got(4, kept.id), never);
    void other.next("me", got(4, kept.id), never);
    await vi.advanceTimersByTimeAsync(10);
    expect(lost.went).toHaveBeenCalledWith("not-open");
    expect(kept.went).not.toHaveBeenCalled();
    expect(other.holds("one")).toBeTruthy();
  });

  it("starts over with a link that comes after", async () => {
    const line = await opened();
    const { went } = await handed(line, got(9));
    line.end();
    await vi.advanceTimersByTimeAsync(10);
    expect(went).toHaveBeenCalledWith("away");
    // Counting from the start, with ids nobody here knows.
    await line.next("back", { ...says(), got: { jobs: ["x"], nth: 1 } }, never);
    const asked = hears(problem(ask(line, open("two"))));
    const { jobs } = (await line.next("back", got(2), never)) ?? {};
    expect(jobs).toHaveLength(1);
    void line.next("back", got(3, jobs?.[0]?.id ?? ""), never);
    await vi.advanceTimersByTimeAsync(10);
    expect(asked).not.toHaveBeenCalled();
  });

  it("gives no more in one answer than a link may say it got", async () => {
    const line = await opened();
    const all = Array.from({ length: WIRE.jobs + 1 }, (_, i) => i);
    const went = all.map((i) => hears(problem(ask(line, run("one", `${i}`)))));
    const first = await line.next("me", got(3), never);
    expect(first?.jobs).toHaveLength(WIRE.jobs);
    const ids = first?.jobs.map(({ id }) => id) ?? [];
    const rest = await line.next("me", got(4, ...ids), never);
    expect(rest?.jobs).toMatchObject([{ command: `${WIRE.jobs}` }]);
    expect(went.every((one) => one.mock.calls.length === 0)).toBeTruthy();
  });

  it("answers at once a link that holds something else", async () => {
    const line = await up();
    void problem(line.ask(open("one"), "code", { ms: 1000 }));
    await line.next("me", says(), never);
    const heard = vi.fn<(next: unknown) => void>();
    const same = line.next("me", says("one"), never);
    void (async () => {
      heard(await same);
    })();
    await vi.advanceTimersByTimeAsync(10);
    expect(heard).not.toHaveBeenCalled();
    line.close("one");
    await expect(same).resolves.toStrictEqual({ hold: [], jobs: [] });
    // That answer was lost on its way, and nobody here knows.
    void (async () => {
      heard(await line.next("me", says("one"), never));
    })();
    await vi.advanceTimersByTimeAsync(10);
    expect(heard).toHaveBeenCalledTimes(2);
    expect(heard).toHaveBeenLastCalledWith({ hold: [], jobs: [] });
  });

  it("answers at once a link that holds only part of it", async () => {
    const line = await up();
    void problem(line.ask(open("one"), "code", { ms: 1000 }));
    void problem(line.ask(open("two"), "code", { ms: 1000 }));
    await line.next("me", says(), never);
    const heard = vi.fn<(next: unknown) => void>();
    void (async () => {
      heard(await line.next("me", says("one"), never));
    })();
    await vi.advanceTimersByTimeAsync(10);
    expect(heard).toHaveBeenCalledWith({ hold: ["one", "two"], jobs: [] });
  });

  it("keeps the jobs for the question that is still being asked", async () => {
    const line = await up();
    const old = line.next("me", says(), never);
    const now = line.next("me", says(), never);
    await expect(old).resolves.toMatchObject({ jobs: [] });
    void problem(line.ask(open("one"), "code", { ms: 1000 }));
    const { jobs } = (await now) ?? {};
    expect(jobs).toHaveLength(1);
  });

  it("ends an environment at the end of its life", async () => {
    const line = await up();
    const asked = line.ask(open("one"), "code", { ms: 1000 });
    const next = await line.next("me", says(), never);
    line.answered(next?.jobs[0]?.id ?? "", {});
    await asked;
    expect(line.free("code")).toBe(0);
    for (let at = 0; at < LIFE; at += WIRE.waitMs) {
      void line.next("me", says(), never);
      // oxlint-disable-next-line no-await-in-loop -- time goes by in order
      await vi.advanceTimersByTimeAsync(WIRE.waitMs);
    }
    expect(line.free("code")).toBe(1);
  });
});

const jobIds = (length: number): string[] =>
  Array.from({ length }, (_, i) => `job-${i}`);

describe("what a server takes from a link", () => {
  it.each([
    ["nothing, as a link from before it said so", undefined],
    ["none", { jobs: [], nth: 1 }],
    ["as many as an answer brings", { jobs: jobIds(WIRE.jobs), nth: 7 }],
  ])("what it got: %s", (_what, got) => {
    const said = { boxes: [], got, hold: [] };
    expect(questionOf(said)).toStrictEqual(said);
  });

  it.each([
    ["null", null],
    ["a list", []],
    ["no count of its questions", { jobs: [] }],
    ["a count from before the first", { jobs: [], nth: 0 }],
    ["part of a question", { jobs: [], nth: 1.5 }],
    ["a count in words", { jobs: [], nth: "1" }],
    ["a count too long to be exact", { jobs: [], nth: 2 ** 53 }],
    ["no jobs", { nth: 1 }],
    ["jobs that are not a list", { jobs: "job-1", nth: 1 }],
    ["a job that is not an id", { jobs: [7], nth: 1 }],
    ["an id with something else in it", { jobs: ["../a"], nth: 1 }],
    ["an id too long", { jobs: ["a".repeat(65)], nth: 1 }],
    [
      "more jobs than an answer brings",
      { jobs: jobIds(WIRE.jobs + 1), nth: 1 },
    ],
  ])("no question that says it got %s", (_what, got) => {
    expect(questionOf({ boxes: [], got, hold: [] })).toBeUndefined();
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
  ])("orders in the shape it knows: %j", (said, known) => {
    expect(nextOf(said) !== undefined).toBe(known);
  });

  it("does the jobs it knows of those it was given", () => {
    const known = { ...open("one"), id: "a", kind: "code" };
    const jobs = [
      { ...known, id: "b", kind: "other" },
      known,
      { env: "one", id: "c", kind: "code", op: "close" },
    ];
    expect(nextOf({ hold: ["one"], jobs })).toStrictEqual({
      hold: ["one"],
      jobs: [known],
    });
  });
});
