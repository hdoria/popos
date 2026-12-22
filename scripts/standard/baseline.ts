// The coding standard's baselines only shrink: oxlint-suppressions.json (findings frozen when the standard came in)
// and oxfmt-legacy.json (files that keep the format they had). oxlint already refuses an entry that no longer
// happens. This refuses any entry a base commit does not have: `node scripts/standard/baseline.ts <base>`, with
// `--allow-growth` for a merge from upstream.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";

const [from = "origin/main", option] = process.argv.slice(2);
const LINT = "oxlint-suppressions.json";
const FORMAT = "oxfmt-legacy.json";

function git(...args: string[]): string {
  return execFileSync("git", args, {
    encoding: "utf-8",
    maxBuffer: 64 * 1024 * 1024,
  });
}

// Where this branch left the base, so what the base did since then is not taken for a change made here.
const base = git("merge-base", from, "HEAD").trim();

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

// The findings frozen for each rule of each file, out of `{ file: { rule: { count } } }`.
function readFindings(text: string): Map<string, Map<string, number>> {
  const files: unknown = JSON.parse(text);
  return new Map(
    Object.entries(files ?? {}).map(([file, rules]: [string, unknown]) => [
      file,
      new Map(
        Object.entries(rules ?? {}).map(
          ([rule, finding]: [string, unknown]) => [
            rule,
            Number(new Map(Object.entries(finding ?? {})).get("count")),
          ]
        )
      ),
    ])
  );
}

// The name each renamed file had at the base, by the name it has now.
function readRenames(): Map<string, string> {
  const names = new Map<string, string>();
  const log = git("diff", "-M", "--diff-filter=R", "--name-status", base);
  for (const line of log.split("\n").filter((text) => text !== "")) {
    const [, before = "", after = ""] = line.split("\t");
    names.set(after, before);
  }
  return names;
}

const problems: string[] = [];
const growth: string[] = [];
const legacy = readLegacy(readFileSync(FORMAT, "utf-8"));
const findings = readFindings(readFileSync(LINT, "utf-8"));
const legacyText = textAtBase(FORMAT);
const findingsText = textAtBase(LINT);

for (const file of legacy.filter((path) => !existsSync(path))) {
  problems.push(`${FORMAT}: ${file} is gone, remove its line`);
}
// oxlint and oxfmt skip what .gitignore matches, even a file that is in the repository.
const skipped = git(
  "ls-files",
  "-c",
  "-i",
  "--exclude-per-directory=.gitignore"
);
for (const file of skipped.split("\n").filter((name) => name !== "")) {
  problems.push(
    `${file} matches .gitignore, so nothing checks it: fix the rule`
  );
}
// A base from before the standard has nothing to compare with.
if (legacyText !== null && findingsText !== null) {
  const legacyBefore = new Set(readLegacy(legacyText));
  const findingsBefore = readFindings(findingsText);
  // A renamed file takes its entries along.
  const renames = readRenames();
  for (const file of legacy) {
    if (!legacyBefore.has(renames.get(file) ?? file)) {
      growth.push(
        `${FORMAT}: ${file} was not listed at the base, format it instead`
      );
    }
  }
  for (const [file, rules] of findings) {
    const before = findingsBefore.get(renames.get(file) ?? file);
    for (const [rule, count] of rules) {
      const allowed = before?.get(rule) ?? 0;
      if (!(count <= allowed)) {
        growth.push(
          `${LINT}: ${file} had ${allowed} ${rule}, now ${count}: fix the code`
        );
      }
    }
  }
}

const messages = [...problems, ...growth];
if (messages.length > 0) {
  console.error(messages.join("\n"));
}
// A merge from upstream may enlarge the baselines, and still says what grew.
if (problems.length > 0 || (growth.length > 0 && option !== "--allow-growth")) {
  process.exitCode = 1;
}
