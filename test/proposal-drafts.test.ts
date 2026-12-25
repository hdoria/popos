// What someone wrote over an agent's proposal and has not approved
// (src/renderer/src/proposal-drafts.ts), through the reload a dropped line
// makes, and for nobody else who uses the same browser.
import { beforeEach, describe, expect, it, vi } from "vitest";

const KEY = "tucano-proposal-drafts";
const kept = new Map<string, string>();
Object.assign(globalThis, {
  sessionStorage: {
    getItem: (key: string) => kept.get(key) ?? null,
    removeItem: (key: string) => kept.delete(key),
    setItem: (key: string, value: string) => kept.set(key, value),
  },
});

let you = "ana";
vi.mock(import("../src/renderer/src/store"), async (original) => {
  const real = await original();
  return { ...real, getState: () => ({ ...real.getState(), you }) };
});

type Drafts = typeof import("../src/renderer/src/proposal-drafts");
let page: Drafts;
// Another page in the same tab: only its storage is left.
const start = async (): Promise<void> => {
  vi.resetModules();
  page = await import("../src/renderer/src/proposal-drafts");
};
const reload = async (): Promise<void> => {
  page.stashProposalDrafts();
  await start();
};

const typing = { typed: { notes: "- the price", title: "Call Ana" } };
const using = { words: { "/body": "It is here." } };

describe("what is written over a proposal", () => {
  beforeEach(async () => {
    kept.clear();
    you = "ana";
    await start();
  });

  it("comes back after every reload, in the fields and on the card", async () => {
    page.keepProposalDraft("p1", typing);
    page.keepProposalDraft("p2", using);
    await reload();
    // Out of the tab as soon as the page knows who it is.
    page.restoreProposalDrafts();
    expect(kept.size).toBe(0);
    expect(page.proposalDraft("p1")).toStrictEqual(typing);
    // Again, before anything on the page asked for them.
    await reload();
    await reload();
    expect(page.proposalDraft("p1")).toStrictEqual(typing);
    expect(page.proposalDraft("p2")).toStrictEqual(using);
    expect(page.proposalDraft("p3")).toStrictEqual({});
  });

  it("is never read by another account in the same browser", async () => {
    page.keepProposalDraft("p1", typing);
    page.stashProposalDrafts();
    expect(kept.get(KEY)).toContain("Call Ana");
    await start();
    // Before the page knows who it is, nothing is read and nothing is lost.
    you = "";
    page.restoreProposalDrafts();
    page.stashProposalDrafts();
    expect(kept.size).toBe(1);
    you = "bia";
    page.restoreProposalDrafts();
    expect(kept.size).toBe(0);
    expect(page.proposalDraft("p1")).toStrictEqual({});
    page.stashProposalDrafts();
    expect(kept.size).toBe(0);
  });

  it("stays with its account in a window that goes to another and back", async () => {
    page.keepProposalDraft("p1", typing);
    you = "bia";
    expect(page.proposalDraft("p1")).toStrictEqual({});
    page.keepProposalDraft("p1", using);
    page.stashProposalDrafts();
    expect(kept.get(KEY)).not.toContain("Call Ana");
    you = "ana";
    expect(page.proposalDraft("p1")).toStrictEqual(typing);
    await reload();
    expect(page.proposalDraft("p1")).toStrictEqual(typing);
  });

  it("goes when the proposal is decided or left as the agent wrote it", () => {
    page.keepProposalDraft("p1", typing);
    page.keepProposalDraft("p2", using);
    page.stashProposalDrafts();
    page.dropProposalDraft("p1");
    page.keepProposalDraft("p2", { typed: undefined, words: undefined });
    page.stashProposalDrafts();
    expect(kept.size).toBe(0);
  });

  it("goes when this device is signed out, also from the reload that was coming", () => {
    page.keepProposalDraft("p1", typing);
    page.stashProposalDrafts();
    page.forgetProposalDrafts();
    expect(kept.size).toBe(0);
    page.stashProposalDrafts();
    expect(kept.size).toBe(0);
    expect(page.proposalDraft("p1")).toStrictEqual({});
  });

  // The page still goes for a moment after it hears, and the fields are open.
  it("is not kept again by what is typed after the sign-out", () => {
    page.keepProposalDraft("p1", typing);
    page.stashProposalDrafts();
    page.forgetProposalDrafts();
    page.keepProposalDraft("p1", typing);
    page.keepProposalDraft("p2", using);
    expect(page.proposalDraft("p1")).toStrictEqual({});
    page.stashProposalDrafts();
    expect(kept.size).toBe(0);
  });

  it("is kept again once they sign in again in the same tab", async () => {
    page.keepProposalDraft("p1", typing);
    page.forgetProposalDrafts();
    await reload();
    expect(page.proposalDraft("p1")).toStrictEqual({});
    page.keepProposalDraft("p1", using);
    await reload();
    expect(page.proposalDraft("p1")).toStrictEqual(using);
  });

  it("stays on the page when the tab has no room for it", async () => {
    page.keepProposalDraft("p1", typing);
    const full = vi.spyOn(sessionStorage, "setItem").mockImplementation(() => {
      throw new DOMException("No room", "QuotaExceededError");
    });
    page.stashProposalDrafts();
    expect(full).toHaveBeenCalledOnce();
    full.mockRestore();
    expect(page.proposalDraft("p1")).toStrictEqual(typing);
    // With room again, it goes through the next reload.
    await reload();
    expect(page.proposalDraft("p1")).toStrictEqual(typing);
  });

  it("reads only what it can use of what an earlier version kept", async () => {
    const account = JSON.stringify(["", "ana"]);
    const drafts = {
      p1: { ...typing, words: { title: 3 } },
      p2: "Call Ana",
    };
    kept.set(KEY, JSON.stringify({ account, drafts }));
    expect(page.proposalDraft("p1")).toStrictEqual(typing);
    expect(page.proposalDraft("p2")).toStrictEqual({});
    for (const other of ["not JSON", "null", JSON.stringify({ account })]) {
      kept.set(KEY, other);
      // oxlint-disable-next-line no-await-in-loop -- one page after another
      await start();
      expect(page.proposalDraft("p1")).toStrictEqual({});
      expect(kept.size).toBe(0);
    }
  });
});
