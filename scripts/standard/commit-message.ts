// Conventional Commits, as CONTRIBUTING.md asks. The commit-msg hook passes the message's file; CI passes a range,
// `--range <base>..<head>`, and only that branch's own commits count: what a merge brought in has other rules.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

const HEADER_MAX = 72;
const AUTOMATIC = /^(?:Merge |Revert "|(?:amend|fixup|squash)! )/u;
const CONVENTIONAL =
  /^(?:build|chore|ci|docs|feat|fix|perf|refactor|revert|style|test)(?:\([a-z0-9_.-]+\))?!?: \S/u;

function problem(header: string): string | null {
  if (AUTOMATIC.test(header)) {
    return null;
  }
  if (!CONVENTIONAL.test(header)) {
    return "use <type>(<scope>): <description>, such as fix(web): keep the draft";
  }
  if (header.length > HEADER_MAX) {
    return `${header.length} characters, and the limit is ${HEADER_MAX}`;
  }
  if (/[.\s]$/u.test(header)) {
    return "no full stop or space at the end";
  }
  return null;
}

function headers(option: string, range: string): string[] {
  if (option !== "--range") {
    return readFileSync(option, "utf-8").split(/\r?\n/u).slice(0, 1);
  }
  const log = execFileSync(
    "git",
    ["log", "--first-parent", "--no-merges", "--format=%s", range],
    { encoding: "utf-8" }
  );
  return log.split("\n").filter((line) => line !== "");
}

const [option = "", range = ""] = process.argv.slice(2);
for (const header of headers(option, range)) {
  const why = problem(header);
  if (why !== null) {
    console.error(`Commit message refused: ${header}\n  ${why}`);
    process.exitCode = 1;
  }
}
