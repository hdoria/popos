// Making an agent in two steps (src/renderer/src/components/NewAgent.tsx): what
// goes to the server, what a template fills in and never erases, and where the
// person lands. Then what an empty conversation offers (AgentFirstSteps.tsx).
import { parseHTML } from "linkedom";
import { act } from "react";
import type { ReactNode } from "react";
import type { Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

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
let role: Person["role"] = "owner";
const port = {
  onmessage: (_message: { data: object }): void => undefined,
  postMessage: (asked: {
    id: number;
    method: string;
    params: Record<string, unknown>;
  }): void => {
    const answer = (): void => {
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
      if (hold) {
        held = answer;
        return;
      }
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
        people: [{ about: "", id: "me", name: "Ana", role }],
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

  beforeEach(async () => {
    options = { accounts: [], default: null, providers: [] };
    refusal = undefined;
    held = undefined;
    hold = false;
    sent = [];
    role = "owner";
    openDm.mockReset().mockResolvedValue();
    navigate.mockReset();
    toast.mockReset();
    agents = [desk];
    await connect(vi.fn<() => void>());
    setAgentAccess({ manage: true, service: "available" });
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
