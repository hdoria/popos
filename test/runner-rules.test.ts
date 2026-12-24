// The runner's rules that need no container: what a box takes as a request,
// what its probe has to say, and what is kept of a command's output
// (docs/adr/0015). test/runner-docker.test.ts tries the boxes themselves.
import { Readable } from "node:stream";
import { buffer } from "node:stream/consumers";

import { describe, expect, it } from "vitest";

import { openDoors } from "../src/runner/closed.ts";
import { Output } from "../src/runner/output.ts";
import {
  BOX_LIMITS,
  boxRequest,
  Counted,
  firstLine,
  ranOf,
} from "../src/runner/protocol.ts";

const CLOSED = {
  capabilities: "0000000000000000",
  filtered: true,
  interfaces: ["lo"],
  leaves: false,
  limits: { cpu: "100000", memory: "1073741824", processes: "256", swap: "0" },
  namespaces: false,
  privileges: false,
  reads: [],
  signals: false,
  sockets: [],
  user: 10_002,
  writes: [],
};

const pieces = (...texts: string[]): Readable =>
  Readable.from(
    texts.map((text) => Buffer.from(text)),
    { objectMode: false }
  );

const through = async (size: number): Promise<Buffer> =>
  await buffer(pieces("12345").compose(new Counted(size)));

describe("a box's doors", () => {
  it("are shut when the probe found nothing", () => {
    expect(openDoors(CLOSED)).toStrictEqual([]);
  });

  it.each([
    [{ interfaces: ["lo", "eth0"] }, "network interfaces"],
    [{ leaves: true }, "a way to the network"],
    [{ sockets: ["/var/run/docker.sock"] }, "the container engine"],
    [{ capabilities: "00000000a80425fb" }, "capabilities"],
    [{ user: 0 }, "root"],
    [{ filtered: false }, "every system call"],
    [{ signals: true }, "a way to stop the box"],
    [{ writes: ["/etc"] }, "the system's files"],
    [{ limits: { ...CLOSED.limits, memory: "max" } }, "unlimited memory"],
    [{ limits: { ...CLOSED.limits, swap: "max" } }, "unlimited swap"],
  ])("name the one left open: %j", (found, door) => {
    expect(openDoors({ ...CLOSED, ...found })).toStrictEqual([door]);
  });

  it.each(Object.keys(CLOSED))("count as open when nothing says %s", (key) => {
    const found = Object.fromEntries(
      Object.entries(CLOSED).filter(([name]) => name !== key)
    );
    expect(openDoors(found)).not.toStrictEqual([]);
  });

  it.each([undefined, null, "closed", []])("are all open for %j", (found) => {
    expect(openDoors(found).length).toBeGreaterThan(10);
  });
});

describe("a request to a box", () => {
  const run = {
    command: "ls",
    env: "a-1",
    op: "run",
    output: 100,
    timeoutMs: 1000,
  };

  it("keeps only what it knows", () => {
    expect(boxRequest({ ...run, user: 0 })).toStrictEqual(run);
    expect(boxRequest({ env: "a", op: "close" })).toStrictEqual({
      op: "close",
    });
  });

  it.each([
    undefined,
    [],
    { ...run, env: "../a" },
    { ...run, env: undefined },
    { ...run, command: "" },
    { ...run, command: "ls\0" },
    { ...run, command: "x".repeat(BOX_LIMITS.command + 1) },
    { ...run, timeoutMs: BOX_LIMITS.runMs + 1 },
    { ...run, timeoutMs: "1000" },
    { ...run, op: "exec" },
    { env: "a", lifeMs: BOX_LIMITS.lifeMs + 1, op: "open" },
    { env: "a", op: "put", path: "x", size: -1 },
    { env: "a", op: "put", path: "x", size: BOX_LIMITS.file + 1 },
    { env: "a", most: 1.5, op: "get", path: "x" },
    { env: "a", most: 1, op: "get", path: "" },
  ])("is refused when it isn't one: case %#", (request) => {
    expect(boxRequest(request)).toBeUndefined();
  });
});

describe("a box's answer", () => {
  const ran = {
    code: 0,
    cut: false,
    stderr: "",
    stdout: "hi",
    timedOut: false,
  };

  it("isn't trusted to be one", () => {
    expect(ranOf({ ...ran, more: 1 })).toStrictEqual(ran);
    expect(ranOf({ ...ran, code: "0" })).toBeUndefined();
    expect(ranOf({ ...ran, stdout: ["hi"] })).toBeUndefined();
  });

  it("is read a line at a time, whatever the pieces", async () => {
    const stream = pieces('{"a"', ":1}\nre", "st");
    await expect(firstLine(stream)).resolves.toBe('{"a":1}');
    await expect(buffer(stream)).resolves.toStrictEqual(Buffer.from("rest"));
  });

  it("ends when its line is too long or never comes", async () => {
    await expect(firstLine(pieces("12345\n"), 4)).rejects.toThrow("too long");
    await expect(firstLine(pieces("1234"))).rejects.toThrow("whole");
  });

  it("passes no more bytes than it said", async () => {
    await expect(through(5)).resolves.toStrictEqual(Buffer.from("12345"));
    await expect(through(4)).rejects.toThrow("More bytes");
  });
});

describe("a command's output", () => {
  it("is whole when it fits, across a character cut in two", () => {
    const output = new Output(100);
    const bytes = Buffer.from("ação");
    output.add(bytes.subarray(0, 2));
    output.add(bytes.subarray(2));
    expect([output.text(), output.cut]).toStrictEqual(["ação", false]);
  });

  it("keeps its start and mostly its end, and says how much is missing", () => {
    const output = new Output(10);
    for (const letter of "abcdefghijklmnopqrstuvwxyz") {
      output.add(Buffer.from(letter));
    }
    expect(output.text()).toBe("ab\n[16 characters left out]\nstuvwxyz");
    expect(output.cut).toBeTruthy();
  });
});
