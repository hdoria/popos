// Making an agent in two steps (src/renderer/src/components/NewAgent.tsx): what
// goes to the server, what a template fills in and never erases, and where the
// person lands. Then what an empty conversation offers (AgentFirstSteps.tsx).
import { parseHTML } from "linkedom";
import { act } from "react";
import type { ReactNode } from "react";
import type { Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { DRAFT_JOB } from "../src/shared/agent-draft";
import type { AgentDraft } from "../src/shared/agent-draft";
import { AGENT_TEMPLATES, jobFrom } from "../src/shared/agent-templates";
import { AGENT_LIMITS, toAgent } from "../src/shared/agents";
import type { AiOptions } from "../src/shared/ai-providers";
import { L } from "../src/shared/lang";
import type { Person } from "../src/shared/types";

const { document, window } = parseHTML(
  '<!doctype html><html><body><div id="root"></div></body></html>'
);
Object.assign(globalThis, {
  document,
  Element: window.Element,
  HTMLElement: window.HTMLElement,
  IS_REACT_ACT_ENVIRONMENT: true,
  Node: window.Node,
  window,
});
// React hears a field's `input` events only where the document says it has them.
Object.assign(document, { oninput: null });

vi.mock(import("open-bot-avatar/dom"), () => ({
  mountAvatar: vi.fn<() => { destroy: () => void; update: () => void }>(() => ({
    destroy: vi.fn<() => void>(),
    update: vi.fn<() => void>(),
  })),
}));

const desk = toAgent(
  {
    createdAt: 1,
    handle: "desk",
    id: "a1",
    instructions: "",
    name: "Desk",
    updatedAt: 1,
    wiki: "none",
  },
  true
);
let options: AiOptions;
let refusal: { code?: string; error: string } | undefined;
let held: (() => void) | undefined;
let hold = false;
let sent: Record<string, unknown>[] = [];
let drafts: Record<string, unknown>[] = [];
let draft: { error: string } | { result: AgentDraft };
let role: Person["role"] = "owner";
let access: Person["access"];
let colleagues: Person[] = [];
const DRAFT: AgentDraft = {
  access: [{ kind: "documents", what: "The leave policy" }],
  instructions: "Answer about leave.",
  role: "HR helper",
};
const port = {
  onmessage: (_message: { data: object }): void => undefined,
  postMessage: (asked: {
    id: number;
    method: string;
    params: Record<string, unknown>;
  }): void => {
    const answer = (): void => {
      if (asked.method === "draftAgent") {
        port.onmessage({ data: { ...draft, id: asked.id } });
        return;
      }
      port.onmessage({
        data:
          asked.method === "createAgent" && refusal !== undefined
            ? { ...refusal, id: asked.id }
            : {
                id: asked.id,
                result: asked.method === "aiOptions" ? options : { id: "made" },
              },
      });
    };
    if (asked.method === "createAgent") {
      sent.push(asked.params);
    } else if (asked.method === "draftAgent") {
      drafts.push(asked.params);
    }
    if (hold && asked.method !== "aiOptions") {
      held = answer;
      return;
    }
    queueMicrotask(answer);
  },
};
const arrive = (): void => {
  const event = new window.Event("message");
  Object.assign(event, { data: "core:port", ports: [port], source: window });
  window.dispatchEvent(event);
};
Object.assign(window, { tucano: { connect: arrive } });

const openDm = vi.fn<(id: string) => Promise<void>>();
const navigate = vi.fn<(view: object) => void>();
const toast = vi.fn<(text: string) => void>();
let agents = [desk];
vi.mock(import("../src/renderer/src/store"), async (original) => {
  const real = await original();
  return {
    ...real,
    navigate: (view) => {
      navigate(view);
    },
    getState: () => ({ ...real.getState(), agents }),
    openDm: async (id) => {
      await openDm(id);
    },
    toast: (text) => {
      toast(text);
    },
    useStore: (select) =>
      select({
        ...real.getState(),
        agents,
        people: [
          { about: "", access, id: "me", name: "Ana", role },
          ...colleagues,
        ],
        you: "me",
      }),
  };
});

const { createRoot } = await import("react-dom/client");
const { NewAgentDialog } =
  await import("../src/renderer/src/components/NewAgent");
const { AgentFirstSteps } =
  await import("../src/renderer/src/components/AgentFirstSteps");
const { setAgentAccess } = await import("../src/renderer/src/postgres-agents");
const { setServed } = await import("../src/renderer/src/served");
const { connect } = await import("../src/renderer/src/rpc");

const find = (selector: string): Element => {
  const found = document.querySelector(selector);
  if (found === null) {
    throw new Error(`nothing matches ${selector}`);
  }
  return found;
};
const field = (key: string): Element => {
  const found = [...document.querySelectorAll("label.field")]
    .find((f) => f.querySelector(".field__label")?.textContent === L(key))
    ?.querySelector("input, textarea");
  if (found === undefined || found === null) {
    throw new Error(`no field ${key}`);
  }
  return found;
};
const button = (key: string): Element => {
  const found = [...document.querySelectorAll("button")].find(
    (b) => b.textContent?.trim() === L(key)
  );
  if (found === undefined) {
    throw new Error(`no button ${key}`);
  }
  return found;
};
const settle = async (act_: () => void): Promise<void> => {
  await act(async () => {
    act_();
    await new Promise((resolve) => {
      setTimeout(resolve, 0);
    });
  });
};
const type = async (target: Element, value: string): Promise<void> => {
  if (target.tagName === "INPUT") {
    target.setAttribute("type", "text");
  }
  await settle(() => {
    // React writes the value itself, so the new one goes in under it.
    const { prototype } =
      target.tagName === "TEXTAREA"
        ? window.HTMLTextAreaElement
        : window.HTMLInputElement;
    Reflect.set(prototype, "value", value, target);
    target.dispatchEvent(new window.Event("input", { bubbles: true }));
  });
};
const click = async (target: Element): Promise<void> => {
  await settle(() => {
    target.dispatchEvent(new window.Event("click", { bubbles: true }));
  });
};
// What Enter and the last button do in a browser.
const submit = async (): Promise<void> => {
  await settle(() => {
    find("form").dispatchEvent(
      new window.Event("submit", { bubbles: true, cancelable: true })
    );
  });
};
const main = (): Element => find('button[type="submit"]');
const alert = (): string | undefined =>
  document.querySelector('[role="alert"]')?.textContent ?? undefined;
const toJob = async (name = "Susie"): Promise<void> => {
  await type(field("ui.postgresAgents.name"), name);
  await submit();
};
// The second click of a double click, and whether the dialog stopped it.
const again = async (key: string): Promise<boolean> => {
  const second = new window.Event("click", { bubbles: true, cancelable: true });
  Object.assign(second, { detail: 2 });
  await settle(() => {
    button(key).dispatchEvent(second);
  });
  return second.defaultPrevented;
};
const press = async (detail: number): Promise<void> => {
  const event = new window.Event("mousedown", { bubbles: true });
  Object.assign(event, { detail });
  await settle(() => {
    find(".modal").dispatchEvent(event);
  });
};
const testBox = (): Element | null =>
  document.querySelector(".new-agent__test input");
const places = (): (string | null)[] =>
  [...document.querySelectorAll(".agent-first button")].map(
    (b) => b.textContent
  );

describe("making an agent on PostgreSQL", () => {
  let root: Root;
  const show = async (what: ReactNode): Promise<void> => {
    await settle(() => {
      root.render(what);
    });
  };
  const open = async (onClose = vi.fn<() => void>()): Promise<void> => {
    await show(<NewAgentDialog onClose={onClose} />);
  };

  const describeJob = async (text = "Answers about leave"): Promise<void> => {
    await open();
    await toJob();
    await type(field("ui.newAgent.describeLabel"), text);
  };

  beforeEach(async () => {
    options = { accounts: [], default: null, providers: [] };
    refusal = undefined;
    held = undefined;
    hold = false;
    sent = [];
    drafts = [];
    draft = { result: DRAFT };
    role = "owner";
    access = undefined;
    colleagues = [];
    openDm.mockReset().mockResolvedValue();
    navigate.mockReset();
    toast.mockReset();
    agents = [desk];
    await connect(vi.fn<() => void>());
    setAgentAccess({ manage: true, service: "available" });
    // A server that writes no drafts, but for the tests of one.
    setServed({ postgres: { methods: ["aiOptions", "createAgent"] } });
    root = createRoot(find("#root"));
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await settle(() => {
      root.unmount();
    });
    setServed({});
  });

  it("asks who it is first, then what it does, and opens its conversation", async () => {
    vi.spyOn(Math, "random").mockReturnValueOnce(0.99).mockReturnValue(0);
    const close = vi.fn<() => void>();
    await open(close);
    expect(document.querySelector("textarea")).toBeNull();
    await submit();
    expect(document.querySelector("textarea")).toBeNull();
    await toJob();
    expect(sent).toStrictEqual([]);
    await submit();
    // The color it was shown with goes too, though nobody touched it.
    expect(sent).toStrictEqual([
      { instructions: "", look: { color: "graphite" }, name: "Susie" },
    ]);
    expect(close).toHaveBeenCalledOnce();
    expect(openDm).toHaveBeenCalledWith("made");
  });

  it("sends the look, the job and the options that were chosen", async () => {
    await open();
    await click(find(".swatch.c-teal"));
    await click(find(`[aria-label="${L("ui.pages.felt")}"]`));
    await toJob();
    await type(find("textarea"), "Orders paper.");
    await type(field("ui.pages.role"), "Buyer");
    const box = find('input[type="checkbox"]');
    await settle(() => {
      Reflect.set(box, "checked", true);
      box.dispatchEvent(new window.Event("click", { bubbles: true }));
    });
    await submit();
    expect(sent).toMatchObject([
      {
        instructions: "Orders paper.",
        look: { avatarFinish: "felt", color: "teal" },
        role: "Buyer",
        wiki: "read",
      },
    ]);
  });

  it("makes it in test unless told otherwise, once there is a team to keep it from", async () => {
    const anew = async (name: string): Promise<void> => {
      await show(null);
      await open();
      await toJob(name);
    };
    setServed({
      postgres: { methods: ["aiOptions", "createAgent", "releaseAgent"] },
    });
    await open();
    await toJob();
    expect(testBox()).toBeNull();
    await submit();
    colleagues = [{ about: "", id: "p2", name: "Bia", role: "member" }];
    await anew("Otto");
    await submit();
    await anew("Lia");
    const shown = testBox();
    await settle(() => {
      if (shown !== null) {
        Reflect.set(shown, "checked", false);
        shown.dispatchEvent(new window.Event("click", { bubbles: true }));
      }
    });
    await submit();
    expect(sent.map(({ testing }) => testing)).toStrictEqual([
      undefined,
      true,
      undefined,
    ]);
    // Nobody could show it to a maker who sees only some agents.
    role = "member";
    access = { agents: [], channels: [], mode: "picked", sectors: [] };
    await anew("Eva");
    expect(testBox()).toBeNull();
    role = "owner";
    access = undefined;
    // A server from before the choice is not told of it.
    setServed({ postgres: { methods: ["aiOptions", "createAgent"] } });
    await anew("Rui");
    expect(testBox()).toBeNull();
  });

  it("keeps what was typed when a template is tried, and when going back", async () => {
    await open();
    await toJob();
    await type(find("textarea"), "Mine.");
    await click(button("shared.agentTemplates.support"));
    expect(find("textarea").textContent).toBe(jobFrom("support").instructions);
    expect(field("ui.pages.role").getAttribute("value")).toBe(
      jobFrom("support").role
    );
    await click(button("shared.agentTemplates.blank"));
    expect(find("textarea").textContent).toBe("Mine.");
    await click(button("ui.newAgent.back"));
    expect(field("ui.postgresAgents.name").getAttribute("value")).toBe("Susie");
    await submit();
    await submit();
    expect(sent).toMatchObject([{ instructions: "Mine.", name: "Susie" }]);
    expect(sent[0]).not.toHaveProperty("role");
  });

  it("makes the handle from the name, and asks for one only when it can't", async () => {
    await open();
    await type(field("ui.postgresAgents.name"), "Ana Lúcia");
    expect(document.body.textContent).toContain("@ana-lucia");
    await type(field("ui.postgresAgents.name"), "李");
    await submit();
    expect(alert()).toBe(L("ui.newAgent.badHandle"));
    await type(field("ui.postgresAgents.handle"), "@Li-Wei");
    await submit();
    await submit();
    expect(sent).toMatchObject([{ handle: "li-wei", name: "李" }]);
  });

  // Full width letters and a zero width space, as pasted from elsewhere.
  it("reads the name as the server keeps it", async () => {
    await open();
    await type(field("ui.postgresAgents.name"), "Ｓｕ\u200Bｓｉｅ");
    expect(document.body.textContent).toContain("@susie");
    await submit();
    expect(alert()).toBeUndefined();
    expect(document.querySelector("textarea")).not.toBeNull();
  });

  it("goes back to the name's handle when the typed one is erased", async () => {
    await open();
    await type(field("ui.postgresAgents.name"), "Susie");
    await click(button("ui.newAgent.changeHandle"));
    await type(field("ui.postgresAgents.handle"), "sus");
    await type(field("ui.postgresAgents.handle"), "");
    await submit();
    await submit();
    expect(sent).toMatchObject([{ name: "Susie" }]);
    expect(sent[0]).not.toHaveProperty("handle");
  });

  it("does nothing on the second click of a double click", async () => {
    const close = vi.fn<() => void>();
    await open(close);
    // The name's step again: its button closes the dialog on a single click.
    await again("ui.dialogs.cancel");
    expect(close).not.toHaveBeenCalled();
    await toJob();
    await expect(again("ui.postgresAgents.create")).resolves.toBeTruthy();
    expect(sent).toStrictEqual([]);
  });

  it("says in the first step that another agent has the handle", async () => {
    await open();
    await toJob("Desk");
    expect(alert()).toBe(L("ui.newAgent.takenHandle", { handle: "desk" }));
    expect(document.querySelector("textarea")).toBeNull();
    // Another name brings another handle, as long as nobody typed one.
    await type(field("ui.postgresAgents.name"), "Front desk");
    expect(field("ui.postgresAgents.handle").getAttribute("value")).toBe(
      "front-desk"
    );
    await submit();
    expect(document.querySelector("textarea")).not.toBeNull();
  });

  it("keeps everything and says why when the server refuses, then takes another try", async () => {
    refusal = { error: "Full" };
    const close = vi.fn<() => void>();
    await open(close);
    await toJob();
    await type(find("textarea"), "Mine.");
    await submit();
    expect(alert()).toContain("Full");
    expect(close).not.toHaveBeenCalled();
    expect(find("textarea").textContent).toBe("Mine.");
    refusal = undefined;
    await submit();
    expect(sent).toHaveLength(2);
    expect(close).toHaveBeenCalledOnce();
  });

  it("makes one agent however many times it is sent, and leaves alone whoever closed the dialog", async () => {
    hold = true;
    await open();
    await toJob();
    await submit();
    await submit();
    expect(sent).toHaveLength(1);
    await show(null);
    await settle(() => {
      held?.();
    });
    expect(openDm).not.toHaveBeenCalled();
  });

  it("goes back to the name when the server says it is taken, with the job kept", async () => {
    refusal = { code: "name-taken", error: "In use" };
    await open();
    await toJob("Ana");
    await type(find("textarea"), "Mine.");
    await submit();
    expect(alert()).toBe("In use");
    refusal = undefined;
    await type(field("ui.postgresAgents.name"), "Ada");
    expect(alert()).toBeUndefined();
    await submit();
    await submit();
    expect(sent.at(-1)).toMatchObject({ instructions: "Mine.", name: "Ada" });
    expect(sent.at(-1)).not.toHaveProperty("handle");
  });

  it("shows its page to who may not open a conversation with it", async () => {
    openDm.mockRejectedValue(new Error("Refused"));
    await open();
    await toJob();
    agents = [desk, { ...desk, id: "made" }];
    await submit();
    expect(navigate).toHaveBeenCalledWith({ id: "made", kind: "agent" });
    expect(toast).not.toHaveBeenCalled();
  });

  it("tells who can't see it yet that it was made", async () => {
    openDm.mockRejectedValue(new Error("Refused"));
    await open();
    await toJob();
    await submit();
    expect(navigate).not.toHaveBeenCalled();
    expect(toast).toHaveBeenCalledWith(
      L("ui.newAgent.madeUnseen", { name: "Susie" })
    );
  });

  it("unfolds the options when the model leaves someone without an answer", async () => {
    await open();
    await toJob();
    expect(find("details").hasAttribute("open")).toBeFalsy();
    await show(null);
    options = { accounts: [], default: null, providers: ["anthropic"] };
    await open();
    await toJob();
    expect(find("details").hasAttribute("open")).toBeTruthy();
  });

  describe("from a description", () => {
    beforeEach(() => {
      setServed({
        postgres: { methods: ["aiOptions", "createAgent", "draftAgent"] },
      });
    });

    it("writes a draft to review, and makes the agent only when told to", async () => {
      await describeJob("  Answers about leave ");
      expect(document.querySelectorAll("textarea")).toHaveLength(1);
      expect(main().textContent).toBe(L("ui.newAgent.draft"));
      await submit();
      expect(drafts).toStrictEqual([{ job: "Answers about leave" }]);
      expect(sent).toStrictEqual([]);
      expect(field("ui.newAgent.whatItDoes").textContent).toBe(
        DRAFT.instructions
      );
      expect(field("ui.pages.role").getAttribute("value")).toBe(DRAFT.role);
      expect(find(".new-agent__access").textContent).toContain(
        "The leave policy"
      );
      expect(main().textContent).toBe(L("ui.postgresAgents.create"));
      await type(field("ui.newAgent.whatItDoes"), "Answer about sick leave.");
      await submit();
      expect(drafts).toHaveLength(1);
      expect(sent).toMatchObject([
        { instructions: "Answer about sick leave.", role: DRAFT.role },
      ]);
      // What it seems to need is only shown.
      expect(sent[0]).not.toHaveProperty("access");
      expect(sent[0]).not.toHaveProperty("wiki");
    });

    it("asks for nothing while there is too little to go by", async () => {
      await describeJob(` ${"x".repeat(DRAFT_JOB.min - 1)} `);
      expect(main().hasAttribute("disabled")).toBeTruthy();
      await submit();
      expect(drafts).toStrictEqual([]);
      expect(sent).toStrictEqual([]);
    });

    it("says why there is no draft, keeps the description and takes another try", async () => {
      draft = { error: "Limit reached" };
      await describeJob();
      await submit();
      expect(alert()).toContain("Limit reached");
      expect(field("ui.newAgent.describeLabel").textContent).toBe(
        "Answers about leave"
      );
      // It is the draft's, not the name's.
      await click(button("ui.newAgent.back"));
      expect(alert()).toBeUndefined();
      await submit();
      draft = { result: DRAFT };
      await submit();
      expect(alert()).toBeUndefined();
      expect(field("ui.newAgent.whatItDoes").textContent).toBe(
        DRAFT.instructions
      );
    });

    it("asks once at a time, and keeps the draft for whoever looked elsewhere", async () => {
      hold = true;
      await describeJob();
      await submit();
      await submit();
      expect(drafts).toHaveLength(1);
      expect(main().textContent).toBe(L("ui.newAgent.drafting"));
      await click(button("shared.agentTemplates.blank"));
      await type(field("ui.newAgent.whatItDoes"), "Mine.");
      await settle(() => {
        held?.();
      });
      expect(field("ui.newAgent.whatItDoes").textContent).toBe("Mine.");
      await click(button("ui.newAgent.describe"));
      expect(field("ui.newAgent.whatItDoes").textContent).toBe(
        DRAFT.instructions
      );
      expect(sent).toStrictEqual([]);
    });

    it("writes another over the draft, and leaves it as it was when that fails", async () => {
      await describeJob();
      await submit();
      await type(field("ui.newAgent.whatItDoes"), "Edited.");
      draft = { error: "Failed" };
      await click(button("ui.newAgent.redraft"));
      expect(alert()).toContain("Failed");
      expect(field("ui.newAgent.whatItDoes").textContent).toBe("Edited.");
      draft = { result: { access: [], instructions: "Another.", role: "" } };
      await click(button("ui.newAgent.redraft"));
      expect(field("ui.newAgent.whatItDoes").textContent).toBe("Another.");
      expect(document.querySelector(".new-agent__access")).toBeNull();
    });

    it("is offered only while an AI service can answer", async () => {
      setAgentAccess({ manage: true, service: "unavailable" });
      await open();
      await toJob();
      expect(document.body.textContent).not.toContain(
        L("ui.newAgent.describe")
      );
      expect(main().textContent).toBe(L("ui.postgresAgents.create"));
    });

    it("keeps what was typed on screen when the service is turned off meanwhile", async () => {
      hold = true;
      await describeJob();
      await submit();
      await settle(() => {
        setAgentAccess({ manage: true, service: "unavailable" });
      });
      expect(field("ui.newAgent.describeLabel").textContent).toBe(
        "Answers about leave"
      );
      await click(button("shared.agentTemplates.blank"));
      await type(field("ui.newAgent.whatItDoes"), "Mine.");
      await settle(() => {
        setAgentAccess({ manage: true, service: "available" });
        held?.();
      });
      expect(field("ui.newAgent.whatItDoes").textContent).toBe("Mine.");
      hold = false;
      await submit();
      expect(sent).toMatchObject([{ instructions: "Mine." }]);
    });

    it("still leads back to a draft once the service is off and the description erased", async () => {
      await describeJob();
      await submit();
      await type(field("ui.newAgent.describeLabel"), "");
      await click(button("shared.agentTemplates.blank"));
      await settle(() => {
        setAgentAccess({ manage: true, service: "unavailable" });
      });
      await click(button("ui.newAgent.describe"));
      expect(field("ui.newAgent.whatItDoes").textContent).toBe(
        DRAFT.instructions
      );
    });

    it("drops what the server said of the agent when another draft is asked for", async () => {
      await describeJob();
      await submit();
      refusal = { error: "Full" };
      await submit();
      expect(alert()).toContain("Full");
      await click(button("ui.newAgent.redraft"));
      expect(alert()).toBeUndefined();
    });

    it("writes it with the model picked for the agent", async () => {
      options = { accounts: [], default: null, providers: ["anthropic"] };
      await describeJob();
      const select = find("details select");
      const picked = find("details optgroup option");
      await settle(() => {
        Object.defineProperty(select, "value", {
          value: picked.getAttribute("value"),
        });
        select.dispatchEvent(new window.Event("change", { bubbles: true }));
      });
      await submit();
      expect(drafts).toMatchObject([{ ai: { provider: "anthropic" } }]);
      await click(button("ui.newAgent.redraft"));
      expect(drafts[1]).toStrictEqual(drafts[0]);
    });

    it("leaves the buttons focusable while it writes, and says when it is done", async () => {
      hold = true;
      await describeJob();
      await submit();
      expect(main().hasAttribute("disabled")).toBeFalsy();
      expect(main().getAttribute("aria-disabled")).toBe("true");
      expect(find('[role="status"]').textContent).toBe(
        L("ui.newAgent.drafting")
      );
      await settle(() => {
        held?.();
      });
      expect(find('[role="status"]').textContent).toBe(
        L("ui.newAgent.drafted")
      );
      await click(button("ui.newAgent.redraft"));
      const writing = button("ui.newAgent.drafting");
      expect(writing.hasAttribute("disabled")).toBeFalsy();
      await click(writing);
      await submit();
      expect(drafts).toHaveLength(2);
      expect(sent).toStrictEqual([]);
      await settle(() => {
        held?.();
      });
      // Typing over the description says it no more.
      await type(field("ui.newAgent.describeLabel"), "Answers about pay");
      expect(find('[role="status"]').textContent).toBe("");
    });

    it("asks for no other draft while the agent is being made", async () => {
      await describeJob();
      await submit();
      hold = true;
      await submit();
      expect(sent).toHaveLength(1);
      expect(
        button("ui.newAgent.redraft").hasAttribute("disabled")
      ).toBeTruthy();
    });
  });

  // The first press of a double click may shrink the dialog under the pointer.
  it("closes on a press outside, but not on the second of a double click", async () => {
    const close = vi.fn<() => void>();
    await open(close);
    await press(2);
    expect(close).not.toHaveBeenCalled();
    await press(1);
    expect(close).toHaveBeenCalledOnce();
  });

  it("closes when the person may no longer manage agents", async () => {
    const close = vi.fn<() => void>();
    await open(close);
    await settle(() => {
      setAgentAccess({ manage: false, service: "available" });
    });
    expect(close).toHaveBeenCalledWith();
    expect(document.querySelector('[role="dialog"]')).toBeNull();
  });

  it("offers in an empty conversation only the screens its reader may use", async () => {
    setServed({ postgres: { methods: ["docs", "connections"] } });
    await show(<AgentFirstSteps agent={desk} />);
    expect(places()).toStrictEqual([
      L("ui.hubs.documents"),
      L("ui.connections.title"),
      L("ui.agentCard.viewFullProfile"),
    ]);
    await click(button("ui.agentCard.viewFullProfile"));
    expect(navigate).toHaveBeenCalledWith({ id: "a1", kind: "agent" });
    await show(null);
    role = "member";
    await show(<AgentFirstSteps agent={desk} />);
    expect(places()).toStrictEqual([L("ui.agentCard.viewFullProfile")]);
    await settle(() => {
      setAgentAccess({ manage: false, service: "available" });
    });
    expect(places()).toStrictEqual([]);
  });
});

describe("the templates", () => {
  it.each(AGENT_TEMPLATES.map(({ id }) => id))(
    "%s fits what the server takes",
    (id) => {
      const { instructions, role: job } = jobFrom(id);
      expect(instructions.length).toBeLessThan(AGENT_LIMITS.instructions);
      expect(job.length).toBeLessThanOrEqual(AGENT_LIMITS.role);
      expect(instructions === "").toBe(id === "blank");
    }
  );
});
