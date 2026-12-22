// The coding standard's baselines only shrink: oxlint-suppressions.json (findings frozen when the standard came in)
// and oxfmt-legacy.json (files that keep the format they had). oxlint already refuses an entry that no longer
// happens. This refuses growth against a base commit: `node scripts/standard/baseline.ts <base>`.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";

const LINT = "oxlint-suppressions.json";
const FORMAT = "oxfmt-legacy.json";
const base = process.argv[2] ?? "origin/main";

function git(...args: string[]): string {
  return execFileSync("git", args, {
    encoding: "utf-8",
    maxBuffer: 64 * 1024 * 1024,
  });
}

function textAtBase(path: string): string | null {
  const found = git("ls-tree", "--name-only", base, "--", path);
  return found === "" ? null : git("show", `${base}:${path}`);
}

function readLegacy(text: string): string[] {
  const files: unknown = JSON.parse(text);
  if (!Array.isArray(files)) {
    throw new TypeError(`${FORMAT} is not a list of files`);
  }
  return files.map(String);
}

// The findings frozen in each file, out of `{ file: { rule: { count } } }`.
function readFindings(text: string): Map<string, number> {
  const perFile = new Map<string, number>();
  const files: unknown = JSON.parse(text);
  for (const [file, rules] of Object.entries(files ?? {})) {
    const counts = JSON.stringify(rules).matchAll(/"count":(?<count>\d+)/gu);
    let sum = 0;
    for (const { groups } of counts) {
      sum += Number(groups?.count);
    }
    perFile.set(file, sum);
  }
  return perFile;
}

function total(findings: Map<string, number>): number {
  let sum = 0;
  for (const count of findings.values()) {
    sum += count;
  }
  return sum;
}

const problems: string[] = [];
const legacy = readLegacy(readFileSync(FORMAT, "utf-8"));
const findings = readFindings(readFileSync(LINT, "utf-8"));
const legacyText = textAtBase(FORMAT);
const findingsText = textAtBase(LINT);

for (const file of legacy.filter((path) => !existsSync(path))) {
  problems.push(`${FORMAT}: ${file} is gone, remove its line`);
}
// A base from before the standard has nothing to compare with.
if (legacyText !== null && findingsText !== null) {
  const files = readLegacy(legacyText).length;
  if (legacy.length > files) {
    problems.push(`${FORMAT} grew from ${files} to ${legacy.length} files`);
  }
  const before = total(readFindings(findingsText));
  const after = total(findings);
  if (after > before) {
    problems.push(`${LINT} grew from ${before} to ${after} findings`);
  }
  // A renamed file takes its entries along. Any other file the base did not have starts with none.
  const added = git("diff", "-M", "--diff-filter=A", "--name-only", base);
  const listed = new Set([...legacy, ...findings.keys()]);
  for (const file of added.split("\n").filter((name) => listed.has(name))) {
    problems.push(`${file} is new, so it follows the standard from the start`);
  }
}

if (problems.length > 0) {
  console.error(problems.join("\n"));
  console.error("Fix the code instead of adding it to a baseline.");
  process.exitCode = 1;
}
