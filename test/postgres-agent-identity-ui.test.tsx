// What an agent is, edited on its page on PostgreSQL
// (src/renderer/src/components/AgentProfile.tsx): shown as the server says, and
// sent only once touched here.
import { parseHTML } from "linkedom";
import { act } from "react";
import type { Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { AGENT_LIMITS, toAgent } from "../src/shared/agents";
import { AI_CATALOG } from "../src/shared/ai-providers";
import type { AiOptions, KeyProvider } from "../src/shared/ai-providers";
import { FACE } from "../src/shared/felt";
import { L } from "../src/shared/lang";
import type { Agent } from "../src/shared/types";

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

// A drawn face is laid out by the browser, which linkedom is not.
vi.mock(import("open-bot-avatar/dom"), () => ({
  mountAvatar: vi.fn<() => { destroy: () => void; update: () => void }>(() => ({
    destroy: vi.fn<() => void>(),
    update: vi.fn<() => void>(),
  })),
}));

let desk: Agent;
let options: AiOptions;
let refusal: string | undefined;
// Answers waiting to be let go, when a test holds them.
let held: (() => void)[] | undefined;
let sent: Record<string, unknown>[] = [];
const resultOf = (asked: {
  method: string;
  params: Record<string, unknown>;
}): unknown => {
  if (asked.method === "updateAgent") {
    return { ...desk, ...asked.params };
  }
  return asked.method === "aiOptions" ? options : {};
};
const port = {
  onmessage: (_message: { data: object }): void => undefined,
  postMessage: (asked: {
    id: number;
    method: string;
    params: Record<string, unknown>;
  }): void => {
    if (asked.method === "updateAgent") {
      sent.push(asked.params);
    }
    const answer =
      refusal !== undefined && asked.method === "updateAgent"
        ? { error: refusal }
        : { result: resultOf(asked) };
    const reply = (): void => {
      port.onmessage({ data: { id: asked.id, ...answer } });
    };
    if (held === undefined) {
      queueMicrotask(reply);
    } else {
      held.push(reply);
    }
  },
};
const arrive = (): void => {
  const event = new window.Event("message");
  Object.assign(event, { data: "core:port", ports: [port], source: window });
  window.dispatchEvent(event);
};
Object.assign(window, { tucano: { connect: arrive } });

vi.mock(import("../src/renderer/src/store"), async (original) => {
  const real = await original();
  return {
    ...real,
    useStore: (select) => select({ ...real.getState(), agents: [desk] }),
  };
});

const { createRoot } = await import("react-dom/client");
const { PostgresAgentPage } =
  await import("../src/renderer/src/components/PostgresAgentPage");
const { discardEdits } = await import("../src/renderer/src/agent-edits");
const { setAgentAccess } = await import("../src/renderer/src/postgres-agents");
const { connect } = await import("../src/renderer/src/rpc");

const agent = (instructions = ""): Agent =>
  toAgent(
    {
      createdAt: 1,
      handle: "desk",
      id: "a1",
      instructions,
      look: { color: "rose" },
      name: "Desk",
      role: "Answers suppliers",
      updatedAt: 1,
      wiki: "none",
    },
    true
  );

const find = (selector: string): Element => {
  const found = document.querySelector(selector);
  if (found === null) {
    throw new Error(`nothing matches ${selector}`);
  }
  return found;
};
const labelled = (key: string): Element => {
  const found = [...document.querySelectorAll(".field")].find(
    (field) => field.querySelector(".field__label")?.textContent === L(key)
  );
  if (found === undefined) {
    throw new Error(`no field ${key}`);
  }
  return found;
};
const named = (name: string): Element => find(`[aria-label="${name}"]`);
const role = (): Element => named(L("ui.pages.role"));
const valueOf = (field: Element): string | null => field.getAttribute("value");
const type = async (field: Element, value: string): Promise<void> => {
  // React writes the value itself, so the new one goes in under it.
  field.setAttribute("type", "text");
  await act(async () => {
    Reflect.set(Object.getPrototypeOf(field), "value", value, field);
    field.dispatchEvent(new window.Event("input", { bubbles: true }));
    await Promise.resolve();
  });
};
const click = async (target: Element): Promise<void> => {
  await act(async () => {
    target.dispatchEvent(new window.Event("click", { bubbles: true }));
    await Promise.resolve();
  });
};
const pressed = (): (string | null)[] =>
  [...document.querySelectorAll('.agent-hero__look [aria-pressed="true"]')].map(
    (choice) => choice.getAttribute("aria-label")
  );
const bar = (): Element | null => document.querySelector(".agent-page__save");
const press = async (key: string): Promise<void> => {
  const button = [...(bar()?.querySelectorAll("button") ?? [])].find(
    (b) => b.textContent === L(key)
  );
  if (button === undefined) {
    throw new Error(`no button ${key}`);
  }
  await click(button);
};
const save = async (): Promise<Record<string, unknown>> => {
  await press("ui.dialogs.save");
  const params = sent.at(-1);
  if (params === undefined) {
    throw new Error("nothing was saved");
  }
  return params;
};

const using = (model: string, provider: KeyProvider): void => {
  options = {
    accounts: [],
    default: { model, provider },
    providers: [provider],
  };
};
const levels = (): (string | null)[] =>
  [...labelled("ui.agentEffort.label").querySelectorAll("option")].map((o) =>
    o.getAttribute("value")
  );

describe("who an agent is and what it does, on its page", () => {
  let root: Root;
  const open = async (): Promise<void> => {
    await act(async () => {
      root.render(<PostgresAgentPage id="a1" />);
      await Promise.resolve();
    });
  };
  const leave = async (): Promise<void> => {
    await act(async () => {
      root.render(null);
      await Promise.resolve();
    });
  };

  beforeEach(async () => {
    desk = agent();
    options = { accounts: [], default: null, providers: [] };
    refusal = undefined;
    held = undefined;
    sent = [];
    discardEdits("a1");
    await connect(vi.fn<() => void>());
    setAgentAccess({ manage: true, service: "available" });
    root = createRoot(find("#root"));
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
      await Promise.resolve();
    });
  });

  it("shows what the server says, with nothing to save, and sends only what was touched", async () => {
    await open();
    expect(valueOf(role())).toBe("Answers suppliers");
    expect(bar()).toBeNull();
    await type(named(L("ui.pages.name")), " Front desk ");
    await expect(save()).resolves.toStrictEqual({
      id: "a1",
      name: "Front desk",
    });
    expect(bar()).toBeNull();
  });

  it("sends a cleared role and the chosen look, and offers no picture, which the server would refuse", async () => {
    await open();
    await type(role(), "");
    await click(named(L("ui.pages.changeTheLook")));
    expect(document.querySelector("input[type=file]")).toBeNull();
    await click(find(".swatch.c-teal"));
    await click(named(L("ui.pages.felt")));
    const params = await save();
    expect(params).toMatchObject({
      look: { avatar: { id: FACE.id }, avatarFinish: "felt", color: "teal" },
      role: "",
    });
    expect(params.look).not.toHaveProperty("name");
    expect(params.look).not.toHaveProperty("picture");
  });

  it("names each choice of the look and says which one is active", async () => {
    await open();
    await click(named(L("ui.pages.changeTheLook")));
    expect(pressed()).toStrictEqual([
      L("ui.pages.rose"),
      L("ui.pages.defaultFace2"),
      L("ui.pages.flat"),
    ]);
    await click(find(".swatch.c-teal"));
    await click(named(L("ui.pages.felt")));
    expect(pressed()).toStrictEqual([
      L("ui.pages.teal"),
      L("ui.pages.defaultFace2"),
      L("ui.pages.felt"),
    ]);
  });

  it("keeps what was typed while the page is left, until it is discarded", async () => {
    await open();
    await type(role(), "Buys");
    await leave();
    await open();
    expect(valueOf(role())).toBe("Buys");
    expect(bar()?.textContent).toContain(L("ui.agentPage.unsaved"));
    await press("ui.teams.discard");
    expect(valueOf(role())).toBe("Answers suppliers");
    expect(bar()).toBeNull();
    expect(sent).toStrictEqual([]);
  });

  it("asks for a name before sending, and says why the server refused, keeping what was typed", async () => {
    await open();
    await type(named(L("ui.pages.name")), " ");
    await press("ui.dialogs.save");
    expect(sent).toStrictEqual([]);
    expect(bar()?.querySelector('[role="alert"]')?.textContent).toBe(
      L("ui.postgresAgents.nameNeeded")
    );
    refusal = "Taken";
    await type(named(L("ui.pages.name")), "Ana");
    expect(bar()?.querySelector('[role="alert"]')).toBeNull();
    await press("ui.dialogs.save");
    expect(bar()?.querySelector('[role="alert"]')?.textContent).toBe("Taken");
    expect(valueOf(named(L("ui.pages.name")))).toBe("Ana");
  });

  it("says why a save was refused even if more was typed meanwhile", async () => {
    await open();
    refusal = "Taken";
    held = [];
    await type(role(), "Buys");
    await press("ui.dialogs.save");
    await type(role(), "Buys paper");
    await act(async () => {
      for (const answer of held ?? []) {
        answer();
      }
      await Promise.resolve();
    });
    expect(bar()?.querySelector('[role="alert"]')?.textContent).toBe("Taken");
    expect(valueOf(role())).toBe("Buys paper");
  });

  it("still waits for a save after leaving the page and coming back", async () => {
    await open();
    held = [];
    await type(role(), "Buys");
    await press("ui.dialogs.save");
    await leave();
    await open();
    const buttons = [...(bar()?.querySelectorAll("button") ?? [])];
    expect(buttons.map((b) => b.hasAttribute("disabled"))).toStrictEqual([
      true,
      true,
    ]);
    await act(async () => {
      for (const answer of held ?? []) {
        answer();
      }
      await Promise.resolve();
    });
    expect(bar()).toBeNull();
  });

  it("shows an archived agent as it is, with nothing to change", async () => {
    await open();
    await type(role(), "Buys");
    await leave();
    desk = { ...desk, archived: true };
    await open();
    expect(valueOf(role())).toBe("Answers suppliers");
    expect(role().hasAttribute("disabled")).toBeTruthy();
    expect(find("fieldset").hasAttribute("disabled")).toBeTruthy();
    expect(bar()).toBeNull();
  });

  it("takes instructions up to the server's limit and says when they are long", async () => {
    desk = agent("x".repeat(40_000));
    await open();
    expect(find("textarea").getAttribute("maxLength")).toBe(
      String(AGENT_LIMITS.instructions)
    );
    expect(find(".hint--warn").textContent).toContain("40.000");
  });

  it("offers the efforts the model takes and sends the one picked", async () => {
    using(AI_CATALOG.anthropic.models[0].id, "anthropic");
    desk = { ...agent(), effort: "medium" };
    await open();
    expect(levels()).toStrictEqual(["low", "medium", "high"]);
    expect(labelled("ui.agentEffort.label").textContent).toContain(
      L("ui.agentEffort.hint")
    );
    const select = labelled("ui.agentEffort.label").querySelector("select");
    if (select === null) {
      throw new Error("no effort to pick");
    }
    await act(async () => {
      Object.defineProperty(select, "value", {
        configurable: true,
        value: "high",
        writable: true,
      });
      select.dispatchEvent(new window.Event("change", { bubbles: true }));
      await Promise.resolve();
    });
    await expect(save()).resolves.toMatchObject({ effort: "high" });
  });

  it("says when the model takes less than the agent asks, and leaves the agent's choice alone", async () => {
    using("glm-5.4", "zai");
    desk = { ...agent(), effort: "medium" };
    await open();
    // Low stays there to be picked, since it isn't what the agent has.
    expect(levels()).toStrictEqual(["low", "medium", "high"]);
    expect(labelled("ui.agentEffort.label").textContent).toContain(
      "Médio (usa Baixo)"
    );
    expect(labelled("ui.agentEffort.label").textContent).toContain(
      L("ui.agentEffort.less", { asked: "Médio", used: "Baixo" })
    );
    await type(role(), "Buys");
    await expect(save()).resolves.not.toHaveProperty("effort");
  });

  it("offers nothing to pick in a model that takes no effort, and says so only when it matters", async () => {
    using("deepseek-flash", "deepseek");
    await open();
    expect(document.body.textContent).not.toContain(L("ui.agentEffort.label"));
    await leave();
    desk = { ...agent(), effort: "high" };
    await open();
    expect(document.body.textContent).toContain(
      L("ui.agentEffort.none", { model: "DeepSeek Flash" })
    );
  });
});
