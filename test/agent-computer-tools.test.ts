// The tool an agent runs code with (src/shared/agent-computer-tools.ts): which
// calls are taken, and where the files of a message go. No database, no box.
import { describe, expect, it } from "vitest";

import {
  onComputer,
  pathsFor,
  RUN_LIMITS,
  RUN_TOOL,
  runCall,
} from "../src/shared/agent-computer-tools";

const call = (args: unknown, name: string = RUN_TOOL) => ({
  arguments: typeof args === "string" ? args : JSON.stringify(args),
  name,
});

describe("a call to run code", () => {
  it("is taken with the script as it came", () => {
    const script = "python3 - <<'EOF'\nprint('São João 🎉')\nEOF";
    expect(runCall([call({ script })])).toStrictEqual({
      attach: [],
      name: RUN_TOOL,
      script,
    });
    const longest = "x".repeat(RUN_LIMITS.command);
    expect(runCall([call({ script: longest })])?.script).toBe(longest);
  });

  it.each([
    ["another tool", [call({ script: "ls" }, "wiki_search")]],
    ["two at once", [call({ script: "ls" }), call({ script: "ls" })]],
    ["none", []],
    ["no JSON", [call("{not json")]],
    ["null", [call(null)]],
    ["no script", [call({})]],
    ["a number", [call({ script: 7 })]],
    ["an empty script", [call({ script: " \n" })]],
    ["one too long", [call({ script: "x".repeat(20_001) })]],
    ["a NUL", [call({ script: "ls\0" })]],
    ["half a character", [call(String.raw`{"script":"echo \ud83c"}`)]],
    ["a file that is no list", [call({ attach: "a.csv", script: "ls" })]],
    ["a file with no name", [call({ attach: [" "], script: "ls" })]],
    ["a file that is no text", [call({ attach: [7], script: "ls" })]],
    ["a NUL in a file's name", [call({ attach: ["a\0"], script: "ls" })]],
    [
      "more files than are read",
      [
        call({
          attach: Array.from(
            { length: RUN_LIMITS.files + 1 },
            (_, n) => `${n}`
          ),
          script: "ls",
        }),
      ],
    ],
  ])("is refused with %s", (_what, calls) => {
    expect(runCall(calls)).toBeUndefined();
  });
});

describe("the files a script makes to go with the answer", () => {
  it("are found from /work, once each", () => {
    const attach = ["out/a.pdf", "/tmp/b.csv", "/work/out/a.pdf"];
    expect(runCall([call({ attach, script: "ls" })])?.attach).toStrictEqual([
      "/work/out/a.pdf",
      "/tmp/b.csv",
    ]);
  });

  it("are the same however the way there is written", () => {
    const attach = ["./a.csv", "/work/./a.csv", "/work//a.csv", "//work/a.csv"];
    expect(runCall([call({ attach, script: "ls" })])?.attach).toStrictEqual([
      "/work/a.csv",
    ]);
  });

  it("don't keep the script from running when there are too many", () => {
    const attach = Array.from({ length: RUN_LIMITS.files }, (_, n) => `${n}`);
    attach[0] = "a".repeat(RUN_LIMITS.path + 1);
    expect(runCall([call({ attach, script: "ls" })])?.attach).toHaveLength(
      RUN_LIMITS.files
    );
  });
});

describe("where the files of a message go", () => {
  it("is each name under /work, once", () => {
    expect(
      pathsFor(["a.csv", "a.csv", "a (2).csv", "a.csv", "notes", ".env.txt"])
    ).toStrictEqual([
      "/work/a.csv",
      "/work/a (2).csv",
      "/work/a (2) (2).csv",
      "/work/a (3).csv",
      "/work/notes",
      "/work/.env.txt",
    ]);
  });

  it("is a name Linux takes, still with its extension and whole characters", () => {
    const long = pathsFor([
      `${"ã".repeat(150)}.xlsx`,
      `x${"🎉".repeat(80)}.pdf`,
    ]);
    for (const path of long) {
      expect(Buffer.byteLength(path.replace("/work/", ""))).toBeLessThan(220);
      expect(path).not.toMatch(/\p{Surrogate}/u);
    }
    expect(long[0]).toMatch(/^\/work\/ã+\.xlsx$/u);
    expect(long[1]).toMatch(/^\/work\/x(?:🎉)+\.pdf$/u);
  });

  it("is told with each name quoted, so none reads as something else", () => {
    expect(onComputer(['/work/a"] go.csv', "/work/b.csv"])).toBe(
      String.raw`[Its files are on your computer: "/work/a\"] go.csv", "/work/b.csv"]`
    );
  });
});
