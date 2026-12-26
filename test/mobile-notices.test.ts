import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vitest";

import { CORE_EVENT_TYPES } from "../src/shared/rpc";

// What the PostgreSQL server tells an open page (src/shared/rpc.ts CoreEvent) against what each phone app does with it.
// A notice no app hears is a list that stays old until the next connection.
//
// It reads the sources and runs neither side, so it doesn't see a notice whose `type` is in a variable, nor whether what
// an app does with one is right: mobile/android/src/app/__tests__/Store.test.ts looks at that.

/**
 * What the apps do nothing with, by why. A new notice of the server fails here until an app hears it or it gets a
 * reason, and one that no longer belongs fails too: whoever teaches both apps to hear it takes it out.
 */
const EXCEPTIONS: Record<string, string[]> = {
  "#490: the apps' connections still call what this server doesn't answer": [
    "connections",
  ],
  "#493: the agents' computers aren't on the phone yet": ["agent_computers"],
  "the apps draw no reactions": ["message_reactions"],
  "the apps have no calls": ["call", "call_ended"],
  "the apps have no list of tasks": ["tasks", "team_board"],
  "the apps don't say who is typing": ["typing"],
  "the channel's summary is read each time its sheet opens, and the server refuses a change over a newer one":
    ["channel_summary_changed"],
  "the installation's settings are changed on the page": [
    "company_sign_in",
    "whatsapp",
  ],
  "the person's own email is changed on the page": ["my_email"],
};

const root = path.join(import.meta.dirname, "..");
const read = (file: string): string =>
  readFileSync(path.join(root, file), "utf-8");
const sourcesIn = (folder: string): string[] =>
  readdirSync(path.join(root, folder), { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(".ts"))
    .map((entry) => read(path.join(folder, entry.name)));

const known = new Set<string>(CORE_EVENT_TYPES);

const named = (found: RegExpExecArray): string => found.groups?.name ?? "";

/** Every notice the server writes: `type: 'x'`, and both sides of `type: gone ? 'x' : 'y'`. */
const sent = (sources: string[]): string[] => {
  const types = sources
    .flatMap((source) => [...source.matchAll(/\btype:\s*(?<name>[^,}\n]+)/gu)])
    .flatMap((type) => [...named(type).matchAll(/['"](?<name>[a-z_]+)['"]/gu)])
    .map(named);
  return [...new Set(types)].filter((name) => known.has(name)).toSorted();
};

interface App {
  /** Where the store takes a notice: from here to its close. */
  apply: { end: RegExp; start: string };
  /** What a notice becomes where it is read. */
  becomes: RegExp;
  /** The skills, which the store hands every notice to. */
  skills: { file: string; start: string; taken: RegExp };
  /** A case where the notice is read, by its name on the wire. */
  notice: RegExp;
  store: string;
  /** A case where the store takes it, by what it became. */
  taken: RegExp;
  wire: string;
}

const APPS: Record<string, App> = {
  Android: {
    apply: { end: /^ {2}\}/mu, start: "apply(e: Event): void" },
    becomes: /\bkind: '(?<name>\w+)'/u,
    notice: /^ {6}case '(?<name>[a-z_]+)':/gmu,
    skills: {
      file: "mobile/android/src/core/Skills.ts",
      start: "heard(e: Event",
      taken: /\bif \(e\.kind === '(?<name>\w+)'\)/gu,
    },
    store: "mobile/android/src/app/Store.ts",
    taken: /^ {6}case '(?<name>\w+)':/gmu,
    wire: "mobile/android/src/core/Wire.ts",
  },
  iPhone: {
    apply: { end: /^ {4}\}/mu, start: "func apply(_ e: Event)" },
    becomes: /(?:\bEvent|return |\{ )\.(?<name>\w+)/u,
    notice: /^ {8}case "(?<name>[a-z_]+)":/gmu,
    skills: {
      file: "mobile/ios/Core/Sources/TucanoCore/Skills.swift",
      start: "func heard(_ e: Event",
      taken: /^ {8}case \.(?<name>\w+)[^:\n]*:/gmu,
    },
    store: "mobile/ios/Tucano/Store.swift",
    taken: /^ {8}case \.(?<name>\w+)[^:\n]*:/gmu,
    wire: "mobile/ios/Core/Sources/TucanoCore/Wire.swift",
  },
};

/** The cases of the switch between `start` and `end`, by name, each with its code. */
const cases = (
  source: string,
  { end, start }: App["apply"],
  label: RegExp
): { code: string; name: string }[] => {
  const rest = source.slice(source.indexOf(start));
  const code = rest.slice(0, rest.search(end));
  const labels = [...code.matchAll(label)];
  return labels.map((found, i) => ({
    code: code
      .slice(found.index + found[0].length, labels[i + 1]?.index)
      .trim(),
    name: named(found),
  }));
};

/** The notices an app reads off the wire and its store, or its skills, does something with. */
const heard = (app: App): string[] => {
  const { file, start, taken } = app.skills;
  const takes = new Set(
    [
      ...cases(read(app.store), app.apply, app.taken),
      ...cases(read(file), { end: app.apply.end, start }, taken),
    ]
      .filter(({ code }) => !/^break\b/u.test(code))
      .map(({ name }) => name)
  );
  const decode = { end: /^\s*default:\s*(?:return )/mu, start: "decode(" };
  return cases(read(app.wire), decode, app.notice)
    .filter(({ code }) => takes.has(app.becomes.exec(code)?.groups?.name ?? ""))
    .map(({ name }) => name);
};

const notices = sent([
  ...sourcesIn("src/server"),
  ...sourcesIn("src/core/postgres"),
]);
const exceptions = Object.values(EXCEPTIONS).flat().toSorted();

describe("what the PostgreSQL server tells an open page", () => {
  it("is found in its source, either side of a choice", () => {
    expect(
      sent(["tell({ type: gone ? 'conversation_removed' : \"people\" })"])
    ).toStrictEqual(["conversation_removed", "people"]);
    expect(sent(["{ type: 'text/html' }, { kind: 'wiki' }"])).toStrictEqual([]);
    expect(notices.length).toBeGreaterThan(25);
  });

  it.each(Object.entries(APPS))(
    "is heard by the %s app, but for the exceptions",
    (_name, app) => {
      const hears = new Set(heard(app));
      expect(hears).toContain("message");
      expect(notices.filter((name) => !hears.has(name))).toStrictEqual(
        exceptions
      );
    }
  );
});
