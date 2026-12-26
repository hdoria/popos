import { readFileSync } from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vitest";

import { cleanName as asServerKeeps } from "../../../../../src/shared/names";
import { Settings } from "../Models";
import {
  Picks,
  appLanguage,
  arrivalOf,
  arrivalPeople,
  firstSetupOf,
  limited,
  lookOf,
  openingGoes,
  openingKept,
  openingLeaves,
  openingSteps,
  profileHas,
  teamSays,
} from "../Preferences";

describe("preferences picked here", () => {
  it("show at once, and give way to the server's when refused", () => {
    const picks = new Picks();
    expect(picks.pick("theme", "dark")).toBe(true);
    expect(picks.shown("theme", "light")).toBe("dark");
    expect(picks.ended("theme", false)).toStrictEqual({ failed: true });
    expect(picks.shown("theme", "light")).toBe("light");
  });

  it("go one at a time, and the last one stays", () => {
    const picks = new Picks();
    picks.pick("theme", "dark");
    expect(picks.pick("theme", "light")).toBe(false);
    expect(picks.pick("theme", "system")).toBe(false);
    expect(picks.shown("theme", "x")).toBe("system");
    expect(picks.ended("theme", false)).toStrictEqual({
      failed: false,
      next: "system",
    });
    picks.heard("theme");
    expect(picks.ended("theme", true)).toStrictEqual({ failed: false });
  });

  it("aren't sent twice when the person comes back to the one on its way", () => {
    const picks = new Picks();
    picks.pick("theme", "dark");
    picks.pick("theme", "light");
    picks.pick("theme", "dark");
    expect(picks.ended("theme", false)).toStrictEqual({ failed: true });
  });

  it("don't touch one another", () => {
    const picks = new Picks();
    picks.pick("theme", "dark");
    expect(picks.pick("language", "en")).toBe(true);
    expect(picks.ended("language", false).failed).toBe(true);
    expect(picks.shown("theme", "light")).toBe("dark");
    expect(picks.pick("theme", "system")).toBe(false);
  });

  it("are taken as said when accepted before the server's word, or after a state from before", () => {
    const picks = new Picks();
    picks.pick("theme", "dark");
    expect(picks.ended("theme", true).keep).toBe("dark");
    picks.pick("theme", "light");
    picks.heard("theme");
    picks.reread("theme", "dark");
    expect(picks.ended("theme", true).keep).toBe("light");
  });

  it("leave what another device said after them", () => {
    const picks = new Picks();
    picks.pick("theme", "dark");
    picks.heard("theme");
    picks.heard("theme");
    expect(picks.ended("theme", true)).toStrictEqual({ failed: false });
  });

  it("are read again when a state read meanwhile had another value", () => {
    const picks = new Picks();
    picks.pick("theme", "dark");
    picks.reread("theme", "light");
    expect(picks.landed("theme")).toBe(true);
    // Read after the server took it: what it brings is later.
    picks.reread("theme", "light");
    expect(picks.ended("theme", true)).toStrictEqual({ failed: false });

    picks.pick("theme", "dark");
    expect(picks.landed("theme")).toBe(false);
    picks.reread("theme", "dark");
    expect(picks.landed("theme")).toBe(false);
    picks.reread("theme", "light");
    picks.heard("theme");
    expect(picks.landed("theme")).toBe(false);
  });

  it("stay in view when their answer is lost, until the server says", () => {
    const picks = new Picks();
    picks.pick("theme", "dark", true);
    expect(picks.ended("theme", false, false)).toStrictEqual({
      failed: false,
      lost: true,
      own: true,
    });
    expect([picks.shown("theme", "light"), picks.going("theme")]).toStrictEqual(
      ["dark", true]
    );
    expect(picks.unsure("theme", "light")).toBe(true);
    picks.opened({ theme: "light" });
    expect([picks.shown("theme", "light"), picks.going("theme")]).toStrictEqual(
      ["light", false]
    );
    expect(picks.unsure("theme", "light")).toBe(true);

    picks.pick("theme", "dark");
    picks.ended("theme", false, false);
    picks.heard("theme");
    expect(picks.unsure("theme", "dark")).toBe(false);
  });

  it("whose answer is lost say nothing of one picked since", () => {
    const picks = new Picks();
    picks.pick("theme", "dark");
    picks.ended("theme", false, false);
    expect(picks.pick("theme", "system")).toBe(true);
    expect(picks.shown("theme", "light")).toBe("system");
    expect(picks.unsure("theme", "light")).toBe(false);
  });

  it("take what a whole state leaves out for off", () => {
    const picks = new Picks();
    picks.pick("paused", false);
    picks.ended("paused", false, false);
    picks.opened({ theme: "light" });
    expect(picks.unsure("paused", undefined)).toBe(false);
    picks.pick("paused", true);
    picks.ended("paused", false, false);
    picks.opened({});
    expect(picks.shown("paused", false)).toBe(false);
    expect(picks.unsure("paused", undefined)).toBe(true);
  });

  it("give way to a later one the server says instead of them", () => {
    const picks = new Picks();
    picks.pick("theme", "dark");
    // Changed again elsewhere before the word of this one went out: only the later one comes.
    picks.heard("theme");
    expect(picks.ended("theme", true)).toStrictEqual({ failed: false });
    expect(picks.shown("theme", "light")).toBe("light");
  });
});

it("a profile was saved when all that was sent is what the server has", () => {
  const me = { about: "Sales", name: "Ana", picture: null };
  expect(profileHas(me, { about: "Sales", name: "Ana" })).toBe(true);
  expect(profileHas(me, { about: "Support", name: "Ana" })).toBe(false);
  expect(profileHas(me, { picture: null })).toBe(true);
  expect(profileHas(me, { picture: "data:x" })).toBe(false);
  expect(profileHas(null, { name: "Ana" })).toBe(false);
});

it("a name was saved when the server has it as it keeps names", () => {
  // The same table runs on the iPhone's Core (PreferencesTests.swift).
  const names: { kept: string; typed: string }[] = JSON.parse(
    readFileSync(
      path.join(import.meta.dirname, "../../../../name-cases.json"),
      "utf-8"
    )
  );
  const me = { about: "", picture: null };
  for (const { kept, typed } of names) {
    expect([typed, asServerKeeps(typed)]).toStrictEqual([typed, kept]);
    expect([typed, profileHas({ ...me, name: kept }, { name: typed })]).toStrictEqual([typed, true]);
  }
  expect(profileHas({ ...me, name: "Ana Prado" }, { name: "AnaPrado" })).toBe(
    false
  );
});

describe("a text with a limit", () => {
  const saved = "s".repeat(320);

  it("stays whole when it was saved longer, until the person changes it", () => {
    expect(limited("", saved, { max: 200, saved })).toBe(saved);
    expect(limited(saved, `${saved}x`, { max: 200, saved })).toBe(saved);
    expect(limited(saved, `x${saved}`, { max: 200, saved })).toBe(saved);
    const shorter = saved.slice(1);
    expect(limited(saved, shorter, { max: 200, saved })).toBe(shorter);
    expect(limited(shorter, saved, { max: 200, saved })).toBe(saved);
  });

  it("is cut only where it grows past the limit", () => {
    const typed = (before: string, now: string) =>
      limited(before, now, { max: 5, saved: "" });
    expect(typed("abcd", "abcde")).toBe("abcde");
    expect(typed("abcde", "abXcde")).toBe("abcde");
    expect(typed("ab", "abcdefgh")).toBe("abcde");
    expect(typed("abcde", "abc")).toBe("abc");
    expect(typed("abcd", "abcd😀")).toBe("abcd");
    expect(typed("abc", "abc😀")).toBe("abc😀");
  });
});

describe("what the apps draw of them", () => {
  it("takes black for dark only on this phone", () => {
    expect(
      ["system", "light", "dark", "?"].map((theme) => [
        lookOf(theme, false),
        lookOf(theme, true),
      ])
    ).toStrictEqual([
      ["system", "system"],
      ["light", "light"],
      ["dark", "oled"],
      ["system", "system"],
    ]);
  });

  it("follows the phone's language when the app has no words in the account's", () => {
    expect(["pt", "en", "tr", undefined].map(appLanguage)).toStrictEqual([
      "pt",
      "en",
      null,
      null,
    ]);
  });
});

it("a person's settings keep what they come without", () => {
  const was = Settings.decode({
    language: "pt",
    paused: true,
    workspacePicture: "data:image/png;base64,AA",
  });
  const now = Settings.decode({ language: "en", theme: "dark" }).after(was);
  expect(now.raw).toStrictEqual({
    language: "en",
    paused: true,
    theme: "dark",
    workspacePicture: "data:image/png;base64,AA",
  });
  expect(now.theme).toBe("dark");
  expect(Settings.decode({ paused: false }).after(was).raw.paused).toBe(false);
  expect(was.having("theme", "light").theme).toBe("light");
  expect(was.having("paused", false).raw.paused).toBe(false);
});

describe("the first opening", () => {
  const plan = (postgres: Parameters<typeof firstSetupOf>[0], more = {}) =>
    openingSteps({
      agents: [],
      arrival: arrivalOf(postgres),
      joined: false,
      named: true,
      setup: firstSetupOf(postgres),
      ...more,
    });

  it("asks an owner for the first agent while the server says it is missing", () => {
    expect(plan({ firstSetup: { later: false } })).toStrictEqual([
      "found",
      "deal",
      "firstAgent",
    ]);
    expect(plan({ firstSetup: { later: false } }, { named: false })).toContain(
      "you"
    );
    const opened = ["found", "deal"];
    expect(plan({ firstSetup: { later: true } })).toStrictEqual(opened);
    expect(
      plan({ firstSetup: { agentId: "a", later: false } })
    ).toStrictEqual(opened);
    expect(plan({})).toStrictEqual(opened);
  });

  it("doesn't ask for an agent someone already made", () => {
    const agents = [{ id: "a" }];
    expect(plan({ firstSetup: { later: false } }, { agents })).toStrictEqual([
      "found",
      "deal",
    ]);
  });

  it("goes past the first agent, both ways, once there is one", () => {
    const steps = ["found", "deal", "firstAgent", "team"] as const;
    expect(openingGoes(steps, 1, 1, true)).toBe(2);
    expect(openingGoes(steps, 1, 1, false)).toBe(3);
    expect(openingGoes(steps, 3, -1, false)).toBe(1);
    expect(openingGoes(steps, 3, -1, true)).toBe(2);
    expect(openingGoes(steps, 0, -1, true)).toBeNull();
    expect(openingGoes(steps, 3, 1, true)).toBeNull();
    expect(openingGoes(["found", "deal", "firstAgent"], 1, 1, false)).toBeNull();
  });

  it("tells the server only of a team met and of an agent left for later", () => {
    const leaves = (
      step: Parameters<typeof openingLeaves>[0],
      later: boolean,
      lacksAgent: boolean
    ) => openingLeaves(step, { lacksAgent, later });
    expect(leaves("team", false, false)).toBe("endArrival");
    expect(leaves("firstAgent", true, true)).toBe("putOffFirstSetup");
    expect(leaves("firstAgent", true, false)).toBeNull();
    expect(leaves("firstAgent", false, true)).toBeNull();
    expect(leaves("deal", false, true)).toBeNull();
  });

  it("knows a step left was kept by what the server says next", () => {
    const setup = (later: boolean, agentId: string | null = null) => ({
      arrival: null,
      setup: { agentId, later },
    });
    expect(openingKept("putOffFirstSetup", setup(true))).toBe(true);
    expect(openingKept("putOffFirstSetup", setup(false))).toBe(false);
    // Made on another device meanwhile, or nothing is missing any more: there is nothing to put off.
    expect(openingKept("putOffFirstSetup", setup(false, "a"))).toBe(true);
    const over = { arrival: null, setup: null };
    expect(openingKept("putOffFirstSetup", over)).toBe(true);
    expect(openingKept("endArrival", over)).toBe(true);
    const arrival = { agentIds: [], byId: null };
    expect(openingKept("endArrival", { arrival, setup: null })).toBe(false);
  });

  it("shows who an invite brought the agents that answer them, or that none does", () => {
    const arrival = { agentIds: ["b", 1, "a"], byId: "p" };
    expect(arrivalOf({ arrival })).toStrictEqual({
      agentIds: ["b", "a"],
      byId: "p",
    });
    expect(arrivalOf({ arrival: { agentIds: [] } })).toStrictEqual({
      agentIds: [],
      byId: null,
    });
    expect(arrivalOf({})).toBeNull();
    expect(plan({ arrival }, { joined: true })).toStrictEqual(["deal", "team"]);
    expect(plan({ arrival })).toStrictEqual(["found", "deal", "team"]);
    expect(plan({}, { joined: true })).toStrictEqual(["deal"]);
  });

  it("names for help who can do something about it, and nobody who left", () => {
    const owner = { id: "o", role: "owner" };
    const admin = { id: "a", role: "admin" };
    const member = { id: "m", role: "member" };
    const people = [member, admin, owner];
    const by = (byId: string | null) =>
      arrivalPeople({ agentIds: [], byId }, people);
    expect(by("a")).toStrictEqual({ by: admin, helps: admin });
    expect(by("m")).toStrictEqual({ by: member, helps: owner });
    expect(by("gone")).toStrictEqual({ by: null, helps: owner });
    expect(by(null)).toStrictEqual({ by: null, helps: owner });
    expect(arrivalPeople(null, [])).toStrictEqual({ by: null, helps: null });
  });
});

it("meets the team in the arrival, unless it is paused or there is no one to meet", () => {
  expect([
    teamSays(2, false),
    teamSays(2, true),
    teamSays(0, true),
    teamSays(0, false),
  ]).toStrictEqual(["meet", "paused", "nobody", "nobody"]);
});
