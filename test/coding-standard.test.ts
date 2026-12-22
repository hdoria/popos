import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, beforeEach, expect, test } from "vitest";

const scripts = path.resolve(import.meta.dirname, "../scripts/standard");
let repo = "";

function git(...args: string[]): void {
  execFileSync("git", args, { cwd: repo, stdio: "ignore" });
}

function commit(message: string): void {
  git("add", "-A");
  git("commit", "--allow-empty", "-m", message);
}

function write(file: string, content: unknown): void {
  const text = typeof content === "string" ? content : JSON.stringify(content);
  writeFileSync(path.join(repo, file), text);
}

function run(script: string, ...args: string[]) {
  const { status, stderr } = spawnSync(
    process.execPath,
    [path.join(scripts, script), ...args],
    { cwd: repo, encoding: "utf-8" }
  );
  return { status, stderr };
}

beforeEach(() => {
  repo = mkdtempSync(path.join(tmpdir(), "coding-standard-"));
  git("init", "-b", "main");
  git("config", "user.name", "Example Person");
  git("config", "user.email", "person@example.com");
  git("config", "commit.gpgsign", "false");
  write("old.ts", "export const old = 1\nexport const other = 2\n");
  write("oxfmt-legacy.json", ["old.ts"]);
  write("oxlint-suppressions.json", { "old.ts": { curly: { count: 2 } } });
  commit("chore: start");
});

afterEach(() => {
  rmSync(repo, { force: true, recursive: true });
});

test("a baseline that stays or shrinks passes", () => {
  expect(run("baseline.ts", "HEAD").status).toBe(0);

  write("oxfmt-legacy.json", []);
  write("oxlint-suppressions.json", { "old.ts": { curly: { count: 1 } } });

  expect(run("baseline.ts", "HEAD").status).toBe(0);
});

test("more findings in a frozen file are refused", () => {
  write("oxlint-suppressions.json", { "old.ts": { curly: { count: 3 } } });

  const { status, stderr } = run("baseline.ts", "HEAD");

  expect(status).toBe(1);
  expect(stderr).toContain("old.ts had 2 curly, now 3");
});

test("a new file cannot enter a baseline, even when it does not grow", () => {
  write("new.ts", "export const fresh = 1\n");
  write("oxfmt-legacy.json", ["new.ts"]);
  git("add", "-A");

  const { status, stderr } = run("baseline.ts", "HEAD");

  expect(status).toBe(1);
  expect(stderr).toContain("new.ts was not listed at the base");
});

test("findings cannot move to another file or rule under the same total", () => {
  write("second.ts", "export const second = 1\n");
  write("oxlint-suppressions.json", {
    "old.ts": { curly: { count: 2 } },
    "second.ts": { curly: { count: 2 } },
  });
  commit("chore: freeze a second file");

  write("oxlint-suppressions.json", {
    "old.ts": { curly: { count: 1 }, eqeqeq: { count: 1 } },
    "second.ts": { curly: { count: 1 } },
  });
  const rule = run("baseline.ts", "HEAD");
  write("oxlint-suppressions.json", { "old.ts": { curly: { count: 3 } } });
  const file = run("baseline.ts", "HEAD");

  expect(rule.stderr).toContain("old.ts had 0 eqeqeq, now 1");
  expect(file.stderr).toContain("old.ts had 2 curly, now 3");
});

test("a file cannot take another's place among the unformatted ones", () => {
  write("clean.ts", "export const clean = 1;\n");
  commit("chore: add a formatted file");
  write("oxfmt-legacy.json", ["clean.ts"]);

  const { status, stderr } = run("baseline.ts", "HEAD");

  expect(status).toBe(1);
  expect(stderr).toContain("clean.ts was not listed at the base");
});

test("a renamed file takes its entries along", () => {
  renameSync(path.join(repo, "old.ts"), path.join(repo, "moved.ts"));
  write("oxfmt-legacy.json", ["moved.ts"]);
  write("oxlint-suppressions.json", { "moved.ts": { curly: { count: 2 } } });
  git("add", "-A");

  expect(run("baseline.ts", "HEAD")).toStrictEqual({ status: 0, stderr: "" });
});

test("a merge from upstream may grow a baseline, and nothing else", () => {
  write("oxlint-suppressions.json", { "old.ts": { curly: { count: 3 } } });
  const grown = run("baseline.ts", "HEAD", "--allow-growth");
  rmSync(path.join(repo, "old.ts"));
  const gone = run("baseline.ts", "HEAD", "--allow-growth");
  const unknown = run("baseline.ts", "nowhere", "--allow-growth");

  expect(grown.status).toBe(0);
  expect(grown.stderr).toContain("old.ts had 2 curly, now 3");
  expect(gone.status).toBe(1);
  expect(unknown.status).not.toBe(0);
});

test("a line for a file that is gone is refused", () => {
  rmSync(path.join(repo, "old.ts"));

  expect(run("baseline.ts", "HEAD").stderr).toContain("old.ts is gone");
});

test("what the base fixed after the branch left is not growth", () => {
  git("switch", "-c", "feature");
  commit("feat: start a branch");
  git("switch", "main");
  write("oxfmt-legacy.json", []);
  write("oxlint-suppressions.json", {});
  commit("style: adopt the standard in old.ts");
  git("switch", "feature");

  expect(run("baseline.ts", "main")).toStrictEqual({ status: 0, stderr: "" });
});

test("a base from before the standard has nothing to compare", () => {
  git("rm", "--cached", "oxfmt-legacy.json", "oxlint-suppressions.json");
  git("commit", "-m", "chore: before the standard");

  expect(run("baseline.ts", "HEAD")).toStrictEqual({ status: 0, stderr: "" });
});

test("a file in the repository that .gitignore hides is refused", () => {
  write(".gitignore", "old*\n");

  expect(run("baseline.ts", "HEAD").stderr).toContain(
    "old.ts matches .gitignore"
  );
});

test("a base that does not exist fails instead of passing", () => {
  expect(run("baseline.ts", "nowhere").status).not.toBe(0);
});

test.each([
  ["fix(web): keep the draft", 0],
  ["feat!: drop the old API", 0],
  ["Merge branch 'main' into feat/teams", 0],
  ["Keep the draft", 1],
  ["fix(web): keep the draft.", 1],
  [`fix: ${"a".repeat(68)}`, 1],
])("the hook reads the message %s", (header, status) => {
  write("message", `${header}\n\nWhy it changed.\n`);

  expect(run("commit-message.ts", "message").status).toBe(status);
});

test("a range counts the branch's own commits, not what a merge brought", () => {
  git("switch", "-c", "upstream");
  commit("Upstream writes it another way");
  git("switch", "-c", "feature", "main");
  commit("feat: add a screen");
  git("merge", "--no-ff", "--no-edit", "upstream");

  const range = run("commit-message.ts", "--range", "main..feature");
  commit("Forget the standard");
  const broken = run("commit-message.ts", "--range", "main..feature");

  expect(range).toStrictEqual({ status: 0, stderr: "" });
  expect(broken.stderr).toContain("Forget the standard");
});
