// Changing what an agent proposed before approving it
// (components/PostgresToolApprovals.tsx, ProposalEditor.tsx): the card then
// reads as it would run, and approving sends those words and no others.
// Nothing is approved from the fields themselves.
import { parseHTML } from "linkedom";
import { act } from "react";
import type { Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { State } from "../src/renderer/src/store";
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
vi.mock(import("../src/renderer/src/store"), async (original) => {
  const real = await original();
  return {
    ...real,
    useStore: <T,>(select: (s: State) => T): T =>
      select({ ...real.getState(), agents: [] }),
  };
});
const { createRoot } = await import("react-dom/client");
const { ToolProposalCard } =
  await import("../src/renderer/src/components/PostgresToolApprovals");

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
const button = (key: string): HTMLButtonElement | undefined =>
  [...document.querySelectorAll("button")].find(
    (b) => b.textContent === L(key)
  );
const press = async (key: string): Promise<void> => {
  const at = button(key);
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

  it("are left by Escape, which closes nothing else", async () => {
    await show(from(TASK));
    await press("ui.toolApprovals.edit");
    await typeIn(0, "Left behind");
    const stopPropagation = vi.fn<() => void>();
    const escape = (isComposing: boolean) => ({
      key: "Escape",
      nativeEvent: { isComposing },
      stopPropagation,
    });
    await told(0, "onKeyDown", escape(true));
    expect(fields()).toHaveLength(2);
    expect(stopPropagation).not.toHaveBeenCalled();
    await told(0, "onKeyDown", escape(false));
    expect(stopPropagation).toHaveBeenCalledOnce();
    expect(fields()).toStrictEqual([]);
    expect(said()).toContain("Call the supplier");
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
