// Changing what an agent proposed before approving it
// (components/PostgresToolApprovals.tsx, ProposalEditor.tsx): the card then
// reads as it would run, and approving sends those words and no others.
// Nothing is approved from the fields themselves.
import { parseHTML } from "linkedom";
import { act } from "react";
import type { Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { State } from "../src/renderer/src/store";
import type { AgentReplyView } from "../src/shared/agents";
import { L } from "../src/shared/lang";
import { editableOf } from "../src/shared/proposal-edits";
import type { Method, Params, Result } from "../src/shared/rpc";
import { proposalView } from "../src/shared/tool-approvals";
import type {
  Proposal,
  ProposalStatus,
  ToolProposalView,
} from "../src/shared/tool-approvals";

const { window, document } = parseHTML(
  '<!doctype html><html><body><div id="root"></div></body></html>'
);
Object.assign(globalThis, {
  document,
  HTMLElement: window.HTMLElement,
  IS_REACT_ACT_ENVIRONMENT: true,
  Node: window.Node,
  window,
});
// What this tab kept from the page before.
const tab = new Map<string, string>();
Object.assign(globalThis, {
  sessionStorage: {
    getItem: (key: string) => tab.get(key) ?? null,
    removeItem: (key: string) => tab.delete(key),
    setItem: (key: string, value: string) => tab.set(key, value),
  },
});
// React checks for it before it listens for typing.
Object.assign(document, { oninput: null });
// linkedom keeps no focus: what was given it last, as in a browser.
const focusing = vi.fn<() => void>();
window.HTMLElement.prototype.focus = focusing;

const sent: unknown[] = [];
let fails = false;
async function fakeCall<M extends Method>(
  method: M,
  ...[params]: Params<M> extends undefined ? [] : [Params<M>]
): Promise<Result<M>> {
  sent.push({ method, params });
  if (fails) {
    throw new Error(L("core.toolApprovals.cantUseText"));
  }
  // oxlint-disable-next-line no-unsafe-type-assertion -- it answers nothing
  return await Promise.resolve(undefined as Result<M>);
}
vi.mock(import("../src/renderer/src/rpc"), async (original) => ({
  ...(await original()),
  call: fakeCall,
}));
// Nobody yet, until the page knows who it is.
let you = "";
vi.mock(import("../src/renderer/src/store"), async (original) => {
  const real = await original();
  return {
    ...real,
    getState: () => ({ ...real.getState(), you }),
    useStore: <T,>(select: (s: State) => T): T =>
      select({ ...real.getState(), agents: [] }),
  };
});
const { createRoot } = await import("react-dom/client");
const { ToolProposalCard, ToolProposals } =
  await import("../src/renderer/src/components/PostgresToolApprovals");
const { keepProposalDraft, proposalDraft } =
  await import("../src/renderer/src/proposal-drafts");

const TASK: Proposal = {
  args: { due: "2027-01-15", notes: "- the price", title: "Call the supplier" },
  tool: "create_task",
};
const MAIL: Proposal = {
  args: {
    arguments: { body: "It is late.", copies: 2, to: "ana@example.com" },
    connectorId: "c1",
    fingerprint: "f1",
    grantedAt: 3,
    service: "Mail",
    signedInAt: 2,
    tool: "send_mail",
  },
  tool: "service_propose",
};
// Of the proposal on the card: what was written stays with it.
let id = "";
let cards = 0;
// As the server sends it: what may change only while it waits.
const from = (
  p: Proposal,
  status: ProposalStatus = "pending"
): ToolProposalView => {
  const editable = status === "pending" ? editableOf(p) : undefined;
  const view = proposalView(
    {
      ...p,
      channelId: null,
      createdAt: 1,
      decidedAt: null,
      expiresAt: 10,
      id,
      status,
    },
    5
  );
  return editable === undefined ? view : { ...view, editable };
};

let root: Root;
const show = async (proposal: ToolProposalView): Promise<void> => {
  await act(async () => {
    root.render(<ToolProposalCard agentId="a1" proposal={proposal} />);
    await Promise.resolve();
  });
};
const away = async (): Promise<void> => {
  await act(async () => {
    root.render(null);
    await Promise.resolve();
  });
};
const said = (): string => document.querySelector("#root")?.textContent ?? "";
// The window over the page, while it asks.
const asking = (): Element | null => document.querySelector('[role="dialog"]');
const button = (
  key: string,
  within: ParentNode = document
): HTMLButtonElement | undefined =>
  [...within.querySelectorAll("button")].find((b) => b.textContent === L(key));
const press = async (key: string, within?: ParentNode): Promise<void> => {
  const at = button(key, within);
  if (at === undefined) {
    throw new Error(`No ${key}`);
  }
  await act(async () => {
    at.dispatchEvent(new window.Event("click", { bubbles: true }));
    await Promise.resolve();
  });
};
const fields = (): Element[] => [
  ...document.querySelectorAll("form input, form textarea"),
];
const labels = (): (string | null)[] =>
  [...document.querySelectorAll("form label")].map((l) => l.textContent);
// linkedom's fields don't reach React's onChange: its own, as typing calls it.
const told = async (
  at: number,
  how: "onChange" | "onKeyDown",
  event: unknown
): Promise<void> => {
  const field = fields()[at] ?? {};
  const key = Object.keys(field).find((k) => k.startsWith("__reactProps"));
  const props: unknown = Reflect.get(field, key ?? "");
  await act(async () => {
    // oxlint-disable-next-line no-unsafe-type-assertion -- React's own props
    (props as Record<typeof how, (e: unknown) => void>)[how](event);
    await Promise.resolve();
  });
};
const typeIn = async (at: number, value: string): Promise<void> => {
  await told(at, "onChange", { target: { value } });
};
const use = async (): Promise<void> => {
  await act(async () => {
    document
      .querySelector("form")
      ?.dispatchEvent(
        new window.Event("submit", { bubbles: true, cancelable: true })
      );
    await Promise.resolve();
  });
};

describe("the words of a proposal, changed on its card", () => {
  beforeEach(() => {
    const at = document.querySelector("#root");
    if (at === null) {
      throw new Error("no root");
    }
    root = createRoot(at);
    sent.length = 0;
    tab.clear();
    you = "";
    fails = false;
    cards += 1;
    id = `p${cards}`;
    focusing.mockClear();
  });
  afterEach(() => {
    act(() => {
      root.unmount();
    });
  });

  it("read as they would run before anything is approved, and go with the approval", async () => {
    await show(from(TASK));
    await press("ui.toolApprovals.edit");
    // Nothing is decided from the fields, and the first has the focus.
    expect(button("ui.conversation.approve")).toBeUndefined();
    expect(button("ui.conversation.refuse")).toBeUndefined();
    expect(focusing.mock.contexts.at(-1)).toBe(fields()[0]);
    expect(labels()).toStrictEqual([
      L("ui.toolApprovals.fieldTitle"),
      L("ui.toolApprovals.fieldNotes"),
    ]);

    await typeIn(0, "  Call\u200B Ana ");
    await use();
    expect(sent).toStrictEqual([]);
    // As it is kept, not as it was typed.
    expect(document.querySelector("strong")?.textContent).toBe("Call Ana");
    expect(said()).not.toContain("Call the supplier");
    expect(said()).toContain("- the price");
    expect(said()).toContain(L("ui.toolApprovals.editedNow"));
    expect(focusing.mock.contexts.at(-1)).toBe(
      document.querySelector(".approval__title")
    );

    await press("ui.conversation.approve");
    expect(sent).toStrictEqual([
      {
        method: "decideApproval",
        params: {
          always: undefined,
          decision: "approved",
          id,
          reason: undefined,
          texts: { title: "Call Ana" },
        },
      },
    ]);
  });

  it("change a call's texts one by one, with the service, the tool and the rest in sight", async () => {
    await show(from(MAIL));
    await press("ui.toolApprovals.edit");
    expect(labels()).toStrictEqual(["body", "to"]);
    expect(said()).toContain("Mail");
    expect(said()).toContain("send_mail");
    expect(said()).toContain(L("ui.toolApprovals.editServiceHint"));
    await typeIn(0, 'It is "here".');
    await use();
    expect(document.querySelector("pre")?.textContent).toBe(
      JSON.stringify(
        { body: 'It is "here".', copies: 2, to: "ana@example.com" },
        null,
        2
      )
    );
    await press("ui.conversation.approve");
    expect(sent).toMatchObject([
      { params: { decision: "approved", texts: { "/body": 'It is "here".' } } },
    ]);
  });

  it("can be left, undone or refused, and then none of them goes", async () => {
    const plain = { always: undefined, id, reason: undefined };
    await show(from(TASK));
    await press("ui.toolApprovals.edit");
    await typeIn(0, "Left behind");
    await press("ui.dialogs.cancel");
    expect(said()).toContain("Call the supplier");
    expect(said()).not.toContain(L("ui.toolApprovals.editedNow"));

    await press("ui.toolApprovals.edit");
    await typeIn(0, "Undone");
    await use();
    expect(said()).toContain("Undone");
    await press("ui.toolApprovals.undoEdit");
    expect(said()).toContain("Call the supplier");
    await press("ui.conversation.approve");
    expect(sent).toStrictEqual([
      { method: "decideApproval", params: { ...plain, decision: "approved" } },
    ]);

    await press("ui.toolApprovals.edit");
    await typeIn(0, "Refused");
    await use();
    await press("ui.conversation.refuse");
    expect(sent.at(-1)).toStrictEqual({
      method: "decideApproval",
      params: { ...plain, decision: "refused" },
    });
  });

  it("stay in the fields when they can't be used, and can be emptied again after", async () => {
    await show(from(TASK));
    await press("ui.toolApprovals.edit");
    await typeIn(1, "Ask for Ana");
    await typeIn(0, " ");
    focusing.mockClear();
    await use();
    const why = document.querySelector('[role="alert"]');
    expect(why?.textContent).toBe(L("ui.toolApprovals.cantUseText"));
    expect(sent).toStrictEqual([]);
    // Which one it is, for those who see it and those who don't.
    expect(focusing.mock.contexts).toStrictEqual([fields()[0]]);
    expect(fields().map((f) => f.getAttribute("aria-invalid"))).toStrictEqual([
      "true",
      null,
    ]);
    expect(fields()[0]?.getAttribute("aria-describedby")).toBe(why?.id);
    await typeIn(0, "Call Ana");
    expect(document.querySelector('[role="alert"]')).toBeNull();
    expect(fields()[0]?.getAttribute("aria-invalid")).toBeNull();
    await typeIn(1, "");
    await use();
    expect(said()).not.toContain("- the price");
    // Opened again, they start from the person's own.
    await press("ui.toolApprovals.edit");
    await typeIn(0, "Call the supplier");
    await typeIn(1, "- the price");
    await use();
    expect(said()).not.toContain(L("ui.toolApprovals.editedNow"));
  });

  it("say what a channel's name needs, when nothing of it can be kept", async () => {
    await show(from({ args: { name: "launch" }, tool: "create_channel" }));
    await press("ui.toolApprovals.edit");
    await typeIn(0, "!!!");
    await use();
    expect(document.querySelector('[role="alert"]')?.textContent).toBe(
      L("ui.toolApprovals.cantUseName")
    );
  });

  it("are there again when they come back to the conversation", async () => {
    await show(from(TASK));
    await press("ui.toolApprovals.edit");
    await typeIn(0, "Call Ana");
    await away();
    focusing.mockClear();
    await show(from(TASK));
    expect(fields()).toHaveLength(2);
    // The conversation's own field keeps the focus.
    expect(focusing).not.toHaveBeenCalled();
    await use();
    await away();
    await show(from(TASK));
    expect(document.querySelector("strong")?.textContent).toBe("Call Ana");
    await press("ui.conversation.approve");
    expect(sent).toMatchObject([{ params: { texts: { title: "Call Ana" } } }]);
  });

  it("are left by Escape, which closes nothing else and asks before it drops any", async () => {
    await show(from(TASK));
    await press("ui.toolApprovals.edit");
    const stopPropagation = vi.fn<() => void>();
    const escape = async (isComposing = false): Promise<void> => {
      await told(0, "onKeyDown", {
        key: "Escape",
        nativeEvent: { isComposing },
        stopPropagation,
      });
    };
    await escape(true);
    expect(fields()).toHaveLength(2);
    expect(stopPropagation).not.toHaveBeenCalled();
    // Nothing written, nothing to ask.
    await escape();
    expect(stopPropagation).toHaveBeenCalledOnce();
    expect(fields()).toStrictEqual([]);
    expect(asking()).toBeNull();

    await press("ui.toolApprovals.edit");
    await typeIn(0, "Call Ana");
    await escape();
    expect(asking()?.getAttribute("aria-label")).toBe(
      L("ui.toolApprovals.discardTitle")
    );
    // Enter, or any way out of the window but one, keeps them.
    expect(focusing.mock.contexts).toContain(
      button("ui.dialogs.cancel", asking() ?? undefined)
    );
    await press("ui.dialogs.cancel", asking() ?? undefined);
    expect(asking()).toBeNull();
    expect(fields()).toHaveLength(2);
    await use();
    expect(said()).toContain("Call Ana");
    // What they had put on the card stays there.
    await press("ui.toolApprovals.edit");
    await typeIn(0, "Left behind");
    await escape();
    await press("ui.toolApprovals.discard", asking() ?? undefined);
    expect(asking()).toBeNull();
    expect(fields()).toStrictEqual([]);
    expect(said()).toContain("Call Ana");
    expect(said()).not.toContain("Left behind");
  });

  it("are there after the page starts over, as they were left", async () => {
    // As the page before this one left them (test/proposal-drafts.test.ts).
    const draft = {
      typed: { title: "Call Ana" },
      words: { title: "Call Bia" },
    };
    tab.set(
      "tucano-proposal-drafts",
      JSON.stringify({
        account: JSON.stringify(["", "ana"]),
        drafts: { [id]: draft },
      })
    );
    you = "ana";
    await show(from(TASK));
    expect(fields()).toHaveLength(2);
    expect(focusing).not.toHaveBeenCalled();
    // Back to what was on the card, and from there to the server.
    await press("ui.dialogs.cancel");
    expect(said()).toContain("Call Bia");
    expect(said()).toContain(L("ui.toolApprovals.editedNow"));
    await press("ui.conversation.approve");
    expect(sent).toMatchObject([{ params: { texts: { title: "Call Bia" } } }]);

    // In the fields too. What they don't say reads as the agent wrote it.
    await away();
    keepProposalDraft(id, draft);
    await show(from(TASK));
    await use();
    expect(document.querySelector("strong")?.textContent).toBe("Call Ana");
    expect(said()).toContain("- the price");
  });

  it("go once the proposal is decided, here or elsewhere", async () => {
    await show(from(TASK));
    await press("ui.toolApprovals.edit");
    await typeIn(0, "Call Ana");
    await use();
    expect(proposalDraft(id)).toStrictEqual({ words: { title: "Call Ana" } });
    await press("ui.conversation.approve");
    expect(proposalDraft(id)).toStrictEqual({});

    cards += 1;
    id = `p${cards}`;
    await show(from(TASK));
    await press("ui.toolApprovals.edit");
    await typeIn(0, "Call Bia");
    expect(proposalDraft(id)).toMatchObject({ typed: { title: "Call Bia" } });
    // On another device, and read with the conversation's other replies.
    const reply: AgentReplyView = {
      agentId: "a1",
      conversationId: "c1",
      createdAt: 1,
      id: "r1",
      proposal: from(TASK, "refused"),
      requestId: "m1",
      status: "done",
    };
    await act(async () => {
      root.render(<ToolProposals replies={[reply]} />);
      await Promise.resolve();
    });
    expect(proposalDraft(id)).toStrictEqual({});
  });

  it("wait on the card when the server refuses them", async () => {
    await show(from(TASK));
    await press("ui.toolApprovals.edit");
    await typeIn(0, "Call Ana");
    await use();
    fails = true;
    await press("ui.conversation.approve");
    expect(document.querySelector("strong")?.textContent).toBe("Call Ana");
    expect(button("ui.conversation.approve")?.disabled).toBeFalsy();
    expect(said()).toContain(L("ui.conversation.couldntConfirmTheDecision"));
    // Changed again, there is no decision to confirm.
    await press("ui.toolApprovals.edit");
    await typeIn(0, "Call Ana today");
    await use();
    expect(said()).not.toContain(
      L("ui.conversation.couldntConfirmTheDecision")
    );
  });

  it("are the server's own once decided, even with the fields open", async () => {
    await show(from(TASK));
    await press("ui.toolApprovals.edit");
    await typeIn(0, "Never sent");
    focusing.mockClear();
    await show(from(TASK, "expired"));
    expect(fields()).toStrictEqual([]);
    // With the fields gone, they go on from what the card says.
    expect(focusing.mock.contexts).toStrictEqual([
      document.querySelector(".approval__title"),
    ]);
    expect(said()).toContain("Call the supplier");
    expect(said()).toContain(L("ui.toolApprovals.expired"));
    expect(said()).not.toContain(L("ui.toolApprovals.editedThen"));

    await show(
      from(
        {
          args: { edited: true, title: "What they approved" },
          tool: "create_task",
        },
        "done"
      )
    );
    expect(said()).toContain("What they approved");
    expect(said()).toContain(L("ui.toolApprovals.editedThen"));
  });

  it("aren't offered by a server that doesn't take them", async () => {
    const { editable, ...older } = from(TASK);
    expect(editable).toBeDefined();
    // Not even the ones written while it did.
    await show(from(TASK));
    await press("ui.toolApprovals.edit");
    await typeIn(0, "Call Ana");
    await use();
    await show(older);
    expect(button("ui.toolApprovals.edit")).toBeUndefined();
    expect(said()).toContain("Call the supplier");
    await press("ui.conversation.approve");
    expect(sent).toStrictEqual([
      {
        method: "decideApproval",
        params: {
          always: undefined,
          decision: "approved",
          id,
          reason: undefined,
        },
      },
    ]);
  });
});
