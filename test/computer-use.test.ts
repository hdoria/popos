// One answer's computer (src/core/postgres/computer-use.ts): when it opens, what
// goes there, what the model is told of each end, and that it closes. The
// computer is only an object.
import { describe, expect, it, vi } from "vitest";

import { ComputerUse } from "../src/core/postgres/computer-use";
import type { ComputerFile } from "../src/core/postgres/computer-use";
import { OneEachError } from "../src/core/postgres/one-each-error";
import type { Computer } from "../src/core/postgres/open-computer";
import type { Ran } from "../src/runner/protocol.ts";
import { JobError } from "../src/runner/wire.ts";
import { AdministrationRefusal } from "../src/shared/administration";
import { RUN_LIMITS } from "../src/shared/agent-computer-tools";
import { MESSAGE_ATTACHMENTS } from "../src/shared/message-attachments";

const ok: Ran = {
  code: 0,
  cut: false,
  stderr: "",
  stdout: "42",
  timedOut: false,
};
const SHEET = { data: Buffer.from("a;b"), path: "/work/sheet.csv" };

const told = (output: string): Record<string, unknown> => {
  const said: unknown = JSON.parse(output);
  if (typeof said !== "object" || said === null) {
    throw new Error("Not an object");
  }
  return { ...said };
};

const does = (script: string, ...attach: string[]) => ({ attach, script });

const setup = (left = () => 60_000) => {
  const close = vi.fn<() => void>();
  const put = vi.fn<(to: string, data: Uint8Array) => Promise<void>>(
    async () => {}
  );
  const run = vi.fn<Computer["run"]>(async () => ok);
  const get = vi.fn<Computer["get"]>(async () => Buffer.from("a,b\n1,2\n"));
  const files = vi.fn<() => Promise<ComputerFile[]>>(async () => [SHEET]);
  const open = vi.fn<
    (
      over: AbortSignal
    ) => Promise<Pick<Computer, "close" | "get" | "put" | "run">>
  >(async () => ({ close, get, put, run }));
  return {
    close,
    files,
    get,
    open,
    put,
    run,
    use: new ComputerUse({ files, left, open }),
  };
};
const time = () => 30_000;

describe("the computer of an answer", () => {
  it("says that the computer is in use, and not that this person has it elsewhere", async () => {
    const { open, use } = setup();
    open.mockRejectedValueOnce(new OneEachError());
    const said = told(await use.run(does("one"), time));
    expect(said.error).toBe("computer_busy");
    expect(said.fix).toBe(
      "The computer is in use, and nothing ran. Say so, and that they can ask again in a few minutes."
    );
    // The next one asks again.
    expect(told(await use.run(does("two"), time))).toMatchObject({
      stdout: "42",
    });
  });

  it("opens with the first script, with the files, and is the same for the next", async () => {
    const { close, open, put, run, use } = setup();
    expect(use.used).toBeFalsy();
    use.close();
    expect(open).not.toHaveBeenCalled();

    expect(told(await use.run(does("one"), time))).toMatchObject({
      exitCode: 0,
      stdout: "42",
    });
    await use.run(does("two"), time);
    expect(use.used).toBeTruthy();
    expect(open).toHaveBeenCalledOnce();
    expect(put.mock.calls).toStrictEqual([[SHEET.path, SHEET.data]]);
    expect(run.mock.calls.map(([job]) => job)).toMatchObject([
      { command: "one", timeoutMs: 30_000 },
      { command: "two", timeoutMs: 30_000 },
    ]);
    expect(close).not.toHaveBeenCalled();
    use.close();
    use.close();
    expect(close).toHaveBeenCalledOnce();
  });

  it("says how a script failed, was cut or ran out of time", async () => {
    const { run, use } = setup();
    run.mockResolvedValueOnce({ ...ok, code: 1, cut: true, stderr: "no file" });
    const failed = told(await use.run(does("x"), time));
    expect(failed).toMatchObject({ cut: true, exitCode: 1, stderr: "no file" });
    run.mockResolvedValueOnce({
      ...ok,
      code: 137,
      stdout: "so far",
      timedOut: true,
    });
    const late = told(await use.run(does("x"), time));
    expect(late).toMatchObject({ stdout: "so far" });
    expect(late.error).toContain("too long");
    expect(late).not.toHaveProperty("exitCode");
  });

  it.each([
    ["ended badly", async () => ({ ...ok, code: 1 })],
    ["ran out of time", async () => ({ ...ok, code: 137, timedOut: true })],
    [
      "took the computer with it",
      async () => await Promise.reject(new JobError("away")),
    ],
  ])("counts a script that %s as run", async (_how, end) => {
    const { run, use } = setup();
    run.mockImplementationOnce(end);
    await use.run(does("x"), time);
    expect(use.ran).toBeTruthy();
  });

  it("tells no room apart from no answer, and tries again the next time", async () => {
    const { open, use } = setup();
    open.mockRejectedValueOnce(new JobError("taken"));
    expect(told(await use.run(does("x"), time)).error).toBe("computer_busy");
    open.mockRejectedValueOnce(new JobError("away"));
    expect(told(await use.run(does("x"), time)).error).toBe(
      "computer_unavailable"
    );
    expect(told(await use.run(does("x"), time)).stdout).toBe("42");
  });

  it("starts another with the files again once one ended", async () => {
    const { close, files, open, put, run, use } = setup();
    await use.run(does("x"), time);
    run.mockRejectedValueOnce(new JobError("away"));
    expect(told(await use.run(does("x"), time)).error).toBe("computer_ended");
    expect(close).toHaveBeenCalledOnce();
    await use.run(does("x"), time);
    expect(open).toHaveBeenCalledTimes(2);
    expect(files).toHaveBeenCalledTimes(2);
    expect(put).toHaveBeenCalledTimes(2);
  });

  it("leaves none open when a file doesn't arrive", async () => {
    const { close, put, run, use } = setup();
    put.mockRejectedValueOnce(new JobError("away"));
    expect(told(await use.run(does("x"), time)).error).toBe(
      "computer_unavailable"
    );
    expect(close).toHaveBeenCalledOnce();
    expect(run).not.toHaveBeenCalled();
  });

  it("closes and says so when it may no longer be used", async () => {
    const { close, files, open, run, use } = setup();
    await use.run(does("x"), time);
    run.mockRejectedValueOnce(new AdministrationRefusal("not-allowed", "no"));
    expect(told(await use.run(does("x"), time)).error).toBe("not_allowed");
    expect(close).toHaveBeenCalledOnce();
    files.mockRejectedValueOnce(new AdministrationRefusal("not-allowed", "no"));
    expect(told(await use.run(does("x"), time)).error).toBe("not_allowed");
    expect(open).toHaveBeenCalledOnce();
  });

  it("hides no fault of its own from the reply", async () => {
    const { close, run, use } = setup();
    run.mockRejectedValueOnce(new Error("a bug"));
    await expect(use.run(does("x"), time)).rejects.toThrow("a bug");
    expect(close).toHaveBeenCalledOnce();
  });

  it("keeps what a script made for the answer, also once it closed", async () => {
    const { get, use } = setup();
    const made = told(await use.run(does("x", "/work/out/sums.csv"), time));
    expect(made).toMatchObject({ attached: ["sums.csv"], stdout: "42" });
    expect(made).not.toHaveProperty("notAttached");
    expect(get).toHaveBeenCalledWith(
      "/work/out/sums.csv",
      MESSAGE_ATTACHMENTS.bytes
    );
    // Taken again from the same place, it is the same file, changed.
    get.mockResolvedValueOnce(Buffer.from("a,b\n3,4\n"));
    await use.run(does("y", "/work/out/sums.csv"), time);
    use.close();
    expect(
      use.attached.map(({ data, kind, name }) => [name, kind, data.toString()])
    ).toStrictEqual([["sums.csv", "csv", "a,b\n3,4\n"]]);
  });

  it("takes nothing from a script that failed", async () => {
    const { get, run, use } = setup();
    run.mockResolvedValueOnce({ ...ok, code: 1 });
    run.mockResolvedValueOnce({ ...ok, timedOut: true });
    const why = [{ file: "/work/a.csv", why: "The script failed." }];
    for (const script of ["x", "y"]) {
      // oxlint-disable-next-line no-await-in-loop -- one script after the other
      const said = told(await use.run(does(script, "/work/a.csv"), time));
      expect(said).toMatchObject({ notAttached: why });
    }
    expect(get).not.toHaveBeenCalled();
    expect(use.attached).toStrictEqual([]);
  });

  it.each([
    ["missing", "no such file"],
    ["too-big", "5 MB"],
    ["timeout", "could not be read"],
  ] as const)(
    "says that a file is %s, and still what the script said",
    async (code, why) => {
      const { get, use } = setup();
      get.mockRejectedValueOnce(new JobError(code));
      const said = told(await use.run(does("x", "/work/a.csv"), time));
      expect(said.stdout).toBe("42");
      expect(JSON.stringify(said.notAttached)).toContain(why);
      expect(use.attached).toStrictEqual([]);
    }
  );

  it.each([
    [
      "can't be taken",
      ({ get }: ReturnType<typeof setup>) =>
        get.mockRejectedValueOnce(new JobError("too-big")),
    ],
    [
      "is no longer what its name says",
      ({ get }: ReturnType<typeof setup>) =>
        get.mockResolvedValueOnce(Buffer.from([0, 1])),
    ],
    [
      "comes from a script that failed",
      ({ run }: ReturnType<typeof setup>) =>
        run.mockResolvedValueOnce({ ...ok, code: 1 }),
    ],
    [
      "goes with the computer",
      ({ run }: ReturnType<typeof setup>) =>
        run.mockRejectedValueOnce(new JobError("away")),
    ],
  ])(
    "sends no file as it was before when the new one %s",
    async (_why, fails) => {
      const made = setup();
      const { use } = made;
      await use.run(does("x", "/work/a.csv", "/work/b.csv"), time);
      fails(made);
      const said = await use.run(does("y", "/work/a.csv"), time);
      expect(told(said)).not.toHaveProperty("attached");
      expect(use.attached.map(({ name }) => name)).toStrictEqual(["b.csv"]);
    }
  );

  it("keeps what it had when nothing ran", async () => {
    const { open, run, use } = setup();
    await use.run(does("x", "/work/a.csv"), time);
    run.mockRejectedValueOnce(new JobError("away"));
    await use.run(does("y"), time);
    open.mockRejectedValueOnce(new JobError("taken"));
    await use.run(does("z", "/work/a.csv"), time);
    expect(use.attached.map(({ name }) => name)).toStrictEqual(["a.csv"]);
  });

  it("runs all the same when it names too many files, or one too far", async () => {
    const { get, use } = setup();
    const far = `/work/${"a".repeat(RUN_LIMITS.path)}.csv`;
    const seven = Array.from({ length: 7 }, (_, n) => `/work/${n}.csv`);
    const said = told(await use.run(does("x", far, ...seven), time));
    expect(said).toMatchObject({
      attached: seven.slice(0, 6).map((file) => file.slice("/work/".length)),
      notAttached: [
        { file: far, why: "Where it is has more than 1000 characters." },
        { file: seven[6], why: "An answer carries at most 6 files." },
      ],
      stdout: "42",
    });
    expect(get).toHaveBeenCalledTimes(6);
  });

  it("takes no file once it may no longer be used", async () => {
    const { close, get, use } = setup();
    get.mockRejectedValueOnce(new AdministrationRefusal("not-allowed", "no"));
    const said = told(await use.run(does("x", "/work/a.csv"), time));
    expect(said.error).toBe("not_allowed");
    expect(close).toHaveBeenCalledOnce();
    expect(use.attached).toStrictEqual([]);
  });

  it("is as new after a reset", async () => {
    const { close, use } = setup();
    await use.run(does("x", "/work/a.csv"), time);
    expect(use.ran).toBeTruthy();
    use.reset();
    expect(use.used).toBeFalsy();
    expect(use.ran).toBeFalsy();
    expect(use.attached).toStrictEqual([]);
    expect(close).toHaveBeenCalledOnce();
  });

  it("ends a script with the time of the answer, asked anew for each", async () => {
    vi.useFakeTimers();
    try {
      const left = vi.fn<() => number>(() => 60_000);
      const { open, run, use } = setup(left);
      await use.run(does("x"), time);
      const over = open.mock.lastCall?.[0];
      // Between two scripts, the model has its own limits.
      vi.advanceTimersByTime(90_000);
      expect(over?.aborted).toBeFalsy();
      left.mockReturnValue(5000);
      run.mockImplementationOnce(async () => {
        vi.advanceTimersByTime(4999);
        expect(over?.aborted).toBeFalsy();
        vi.advanceTimersByTime(1);
        expect(over?.aborted).toBeTruthy();
        return await Promise.reject(new JobError("away"));
      });
      expect(told(await use.run(does("x"), time)).error).toBe("computer_ended");
    } finally {
      vi.useRealTimers();
    }
  });
});
