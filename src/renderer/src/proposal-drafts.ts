// What someone wrote over an agent's proposal and has not approved
// (components/PostgresToolApprovals.tsx): by proposal, for the account that
// wrote it, kept while the page is open, so going to another conversation
// loses none of it.
//
// On a server the page reloads by itself to reconnect (src/server's bridge).
// For that moment they are kept in this tab, as the message field's are
// (composer-drafts.ts), and come back once, to the same account only.
import type { ProposalTexts } from "../../shared/proposal-edits";
import { TAB_TEXTS } from "../../shared/tab-texts";
import { sessionScope } from "./session";
import { getState } from "./store";

export interface ProposalDraft {
  // In the fields, while they are open.
  typed?: ProposalTexts | undefined;
  // On the card, in place of the agent's.
  words?: ProposalTexts | undefined;
}

const KEY = TAB_TEXTS.proposalDrafts;
const NONE: ProposalDraft = {};

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const isTexts = (v: unknown): v is ProposalTexts =>
  isObject(v) && Object.values(v).every((text) => typeof text === "string");

// An earlier version of the page may have written what this one reads.
const readDraft = (v: unknown): ProposalDraft =>
  isObject(v)
    ? {
        ...(isTexts(v.typed) ? { typed: v.typed } : {}),
        ...(isTexts(v.words) ? { words: v.words } : {}),
      }
    : NONE;

const accountNow = (): string =>
  JSON.stringify([sessionScope(), getState().you]);

// By account, and in each by proposal: a window that goes to another account
// and back finds its own again.
const drafts = new Map<string, Map<string, ProposalDraft>>();
let stashed = true;
// Until this page goes, which is a moment after it hears that this device was
// signed out. Signing in again opens another page, which starts without this.
let signedOut = false;

// What the last reload kept, once the page knows who it is (App.tsx). Someone
// else's goes unread.
export function restoreProposalDrafts(): void {
  if (!stashed || getState().you === "") {
    return;
  }
  stashed = false;
  try {
    const raw = sessionStorage.getItem(KEY);
    sessionStorage.removeItem(KEY);
    const kept: unknown = JSON.parse(raw ?? "null");
    if (
      isObject(kept) &&
      kept.account === accountNow() &&
      isObject(kept.drafts)
    ) {
      drafts.set(
        accountNow(),
        new Map(
          Object.entries(kept.drafts).map(([id, d]) => [id, readDraft(d)])
        )
      );
    }
  } catch {
    // Nothing kept, or storage is off: the cards read as the agent wrote them.
  }
}

function mine(): Map<string, ProposalDraft> {
  restoreProposalDrafts();
  const account = accountNow();
  const held = drafts.get(account) ?? new Map<string, ProposalDraft>();
  drafts.set(account, held);
  return held;
}

export const proposalDraft = (id: string): ProposalDraft =>
  mine().get(id) ?? NONE;

export const dropProposalDraft = (id: string): void => {
  mine().delete(id);
};

// The only way in, so a page that was signed out has none to stash either.
export const keepProposalDraft = (id: string, draft: ProposalDraft): void => {
  if (signedOut) {
    return;
  }
  if (draft.typed === undefined && draft.words === undefined) {
    dropProposalDraft(id);
  } else {
    mine().set(id, draft);
  }
};

// Before the page reloads: this account's only.
export function stashProposalDrafts(): void {
  if (getState().you === "") {
    return;
  }
  const held = mine();
  try {
    if (held.size === 0) {
      sessionStorage.removeItem(KEY);
    } else {
      sessionStorage.setItem(
        KEY,
        JSON.stringify({
          account: accountNow(),
          drafts: Object.fromEntries(held),
        })
      );
    }
  } catch {
    // Storage is off or full: there is nowhere to keep them through a reload.
  }
}

// This device was signed out: nothing they wrote stays in it.
export function forgetProposalDrafts(): void {
  signedOut = true;
  stashed = false;
  drafts.clear();
  try {
    sessionStorage.removeItem(KEY);
  } catch {
    // Storage is off: nothing was kept.
  }
}
