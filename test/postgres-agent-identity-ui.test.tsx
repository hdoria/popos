// The agent editor's role, look and long instructions on PostgreSQL
// (src/renderer/src/components/AgentIdentityFields.tsx): shown as the server
// says, and sent only once touched here.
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
let sent: Record<string, unknown>[] = [];
const port = {
  onmessage: (_message: { data: object }): void => undefined,
  postMessage: (asked: {
    id: number;
    method: string;
    params: Record<string, unknown>;
  }): void => {
    if (asked.method === "createAgent" || asked.method === "updateAgent") {
      sent.push(asked.params);
    }
    const result = asked.method === "aiOptions" ? options : {};
    queueMicrotask(() => {
      port.onmessage({ data: { id: asked.id, result } });
    });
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
const { AgentEditor } =
  await import("../src/renderer/src/components/PostgresAgents");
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
const input = (key: string): Element => {
  const found = labelled(key).querySelector("input");
  if (found === null) {
    throw new Error(`no input in ${key}`);
  }
  return found;
};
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
const escape = async (target: Element): Promise<void> => {
  const pressed = new window.Event("keydown", { bubbles: true });
  Object.assign(pressed, { key: "Escape" });
  await act(async () => {
    target.dispatchEvent(pressed);
    await Promise.resolve();
  });
};
const pressed = (): (string | null)[] =>
  [
    ...document.querySelectorAll('.agent-look__panel [aria-pressed="true"]'),
  ].map((choice) => choice.getAttribute("aria-label"));
const save = async (): Promise<Record<string, unknown>> => {
  await click(find(".modal__foot .btn--primary"));
  const [params] = sent;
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

describe("an agent's role, look and instructions in its editor", () => {
  let root: Root;
  const open = async (
    id?: string,
    onClose = vi.fn<() => void>()
  ): Promise<void> => {
    await act(async () => {
      root.render(
        <AgentEditor onClose={onClose} {...(id === undefined ? {} : { id })} />
      );
      await Promise.resolve();
    });
  };

  beforeEach(async () => {
    desk = agent();
    options = { accounts: [], default: null, providers: [] };
    sent = [];
    await connect(vi.fn<() => void>());
    setAgentAccess({ manage: true, service: "available" });
    root = createRoot(find("#root"));
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await act(async () => {
      root.unmount();
      await Promise.resolve();
    });
  });

  it("shows what the server says, and leaves out of a save what was not touched", async () => {
    await open("a1");
    expect(input("ui.pages.role").getAttribute("value")).toBe(
      "Answers suppliers"
    );
    expect(labelled("ui.pages.look").textContent).toContain(L("ui.pages.rose"));
    const params = await save();
    expect(params).not.toHaveProperty("role");
    expect(params).not.toHaveProperty("look");
  });

  it("sends a cleared role and the chosen look, and offers no picture, which the server would refuse", async () => {
    await open("a1");
    await type(input("ui.pages.role"), "");
    await click(find(".agent-look button"));
    expect(document.querySelector("input[type=file]")).toBeNull();
    await click(find(".swatch.c-teal"));
    await click(find(`[aria-label="${L("ui.pages.felt")}"]`));
    const params = await save();
    expect(params).toMatchObject({
      look: { avatar: { id: FACE.id }, avatarFinish: "felt", color: "teal" },
      role: "",
    });
    expect(params.look).not.toHaveProperty("name");
    expect(params.look).not.toHaveProperty("picture");
  });

  it("closes only the look on Esc, then the dialog on the next one", async () => {
    const close = vi.fn<() => void>();
    await open("a1", close);
    await type(input("ui.pages.role"), "Buys");
    await click(find(".agent-look button"));
    const focus = vi.spyOn(window.HTMLElement.prototype, "focus");
    // The page behind the dialog, which closes its own panels on Esc.
    const behind = vi.fn<() => void>();
    window.addEventListener("keydown", behind);
    // A clicked button has no focus in Safari, so the key can come from anywhere.
    await escape(document.body);
    expect(document.querySelector(".agent-look__panel")).toBeNull();
    expect(close).not.toHaveBeenCalled();
    expect(behind).not.toHaveBeenCalled();
    window.removeEventListener("keydown", behind);
    expect(focus).toHaveBeenCalledOnce();
    expect(input("ui.pages.role").getAttribute("value")).toBe("Buys");
    await escape(find(".agent-look button"));
    expect(close).toHaveBeenCalledOnce();
  });

  it("names each choice and says which one is active", async () => {
    await open("a1");
    await click(find(".agent-look button"));
    expect(pressed()).toStrictEqual([
      L("ui.pages.rose"),
      L("ui.pages.defaultFace2"),
      L("ui.pages.flat"),
    ]);
    await click(find(".swatch.c-teal"));
    await click(find(`[aria-label="${L("ui.pages.felt")}"]`));
    expect(pressed()).toStrictEqual([
      L("ui.pages.teal"),
      L("ui.pages.defaultFace2"),
      L("ui.pages.felt"),
    ]);
  });

  it("saves the color a new agent is shown with, though nobody touched it", async () => {
    vi.spyOn(Math, "random").mockReturnValueOnce(0.99).mockReturnValue(0);
    await open();
    await type(input("ui.postgresAgents.name"), "Helper");
    expect(labelled("ui.pages.look").textContent).toContain(
      L("ui.pages.graphite")
    );
    await expect(save()).resolves.toStrictEqual({
      instructions: "",
      look: { color: "graphite" },
      name: "Helper",
    });
  });

  it("keeps the color of a new agent when only a face is picked", async () => {
    vi.spyOn(Math, "random").mockReturnValue(0.99);
    await open();
    expect(labelled("ui.pages.look").textContent).toContain(
      L("ui.pages.graphite")
    );
    await type(input("ui.postgresAgents.name"), "Helper");
    await click(find(".agent-look button"));
    await click(find(`[aria-label="${L("ui.pages.felt")}"]`));
    await expect(save()).resolves.toMatchObject({
      look: { avatarFinish: "felt", color: "graphite" },
      name: "Helper",
    });
  });

  it("takes instructions up to the server's limit and says when they are long", async () => {
    desk = agent("x".repeat(40_000));
    await open("a1");
    expect(find("textarea").getAttribute("maxLength")).toBe(
      String(AGENT_LIMITS.instructions)
    );
    expect(find(".hint--warn").textContent).toContain("40.000");
  });

  it("offers the efforts the model takes and sends the one picked", async () => {
    using(AI_CATALOG.anthropic.models[0].id, "anthropic");
    desk = { ...agent(), effort: "medium" };
    await open("a1");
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
    await open("a1");
    // Low stays there to be picked, since it isn't what the agent has.
    expect(levels()).toStrictEqual(["low", "medium", "high"]);
    expect(labelled("ui.agentEffort.label").textContent).toContain(
      "Médio (usa Baixo)"
    );
    expect(labelled("ui.agentEffort.label").textContent).toContain(
      L("ui.agentEffort.less", { asked: "Médio", used: "Baixo" })
    );
    await expect(save()).resolves.not.toHaveProperty("effort");
  });

  it("offers nothing to pick in a model that takes no effort, and says so only when it matters", async () => {
    using("deepseek-flash", "deepseek");
    await open("a1");
    expect(document.body.textContent).not.toContain(L("ui.agentEffort.label"));
    await act(async () => {
      root.render(null);
      await Promise.resolve();
    });
    desk = { ...agent(), effort: "high" };
    await open("a1");
    expect(document.body.textContent).toContain(
      L("ui.agentEffort.none", { model: "DeepSeek Flash" })
    );
  });
});
