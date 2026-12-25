// Where agents run code, in People and roles: what is said before there is any
// computer, the key that is shown once, how each one stands, and which agents
// may use it.
import { parseHTML } from "linkedom";
import { act } from "react";
import type { Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { ComputersView, RunnerView } from "../src/shared/computers";
import { L } from "../src/shared/lang";

const { document, window } = parseHTML(
  '<!doctype html><html><body><div id="root"></div></body></html>'
);
Object.assign(globalThis, {
  document,
  HTMLElement: window.HTMLElement,
  IS_REACT_ACT_ENVIRONMENT: true,
  Node: window.Node,
  window,
});

const main: RunnerView = {
  connected: true,
  id: "main",
  name: "Main server",
  ready: 2,
  refused: 0,
  silent: 0,
};
const KEY = "popos-runner-fixture-that-opens-nothing";

let view: ComputersView;
let refused: string | undefined;
const sent: { method: string; params?: unknown }[] = [];
interface Asked {
  id: number;
  method: string;
  params?: unknown;
}
const answer = (method: string): unknown => {
  if (method === "agentComputers") {
    return view;
  }
  return method === "addRunner" ? { id: "new", key: KEY } : undefined;
};
const port = {
  onmessage: (_message: { data: object }): void => undefined,
  postMessage: ({ id, method, params }: Asked): void => {
    const change = method !== "agentComputers";
    if (change) {
      sent.push({ method, params });
    }
    const data =
      change && refused !== undefined
        ? { error: refused, id }
        : { id, result: answer(method) };
    queueMicrotask(() => {
      port.onmessage({ data });
    });
  },
};
Object.assign(window, {
  tucano: {
    connect: () => {
      const event = new window.Event("message");
      const data = "core:port";
      Object.assign(event, { data, ports: [port], source: window });
      window.dispatchEvent(event);
    },
  },
});

const { createRoot } = await import("react-dom/client");
const { AgentComputersCard } =
  await import("../src/renderer/src/components/AgentComputers");
const { connect } = await import("../src/renderer/src/rpc");
const { setServed } = await import("../src/renderer/src/served");
const { getState } = await import("../src/renderer/src/store");

let root: Root;
const settle = async (): Promise<void> => {
  await act(async () => {
    await new Promise((resolve) => {
      setTimeout(resolve, 5);
    });
  });
};
const show = async (o: Partial<ComputersView>): Promise<void> => {
  view = {
    agents: [],
    reaches: true,
    runners: [],
    server: "https://popos.example",
    ...o,
  };
  await act(async () => {
    root.render(<AgentComputersCard />);
    await Promise.resolve();
  });
  await settle();
};
const text = (selector = "body"): string =>
  document.querySelector(selector)?.textContent ?? "";
const button = (label: string): Element => {
  const found = [...document.querySelectorAll("button")].find((b) =>
    (b.getAttribute("aria-label") ?? b.textContent).includes(label)
  );
  if (found === undefined) {
    throw new Error(`no button ${label}`);
  }
  return found;
};
const press = async (label: string): Promise<void> => {
  await act(async () => {
    button(label).dispatchEvent(new window.Event("click", { bubbles: true }));
    await Promise.resolve();
  });
  await settle();
};
// What React gave a field: this document keeps no value of its own.
interface Field {
  onChange?: (e: object) => void;
  value: string;
}
const isField = (props: unknown): props is Field =>
  typeof props === "object" && props !== null && "value" in props;
const field = (selector: string): Field => {
  const kept = Object.values(document.querySelector(selector) ?? {});
  const props = kept.find(isField);
  if (props === undefined) {
    throw new Error(`no field ${selector}`);
  }
  return props;
};
const nameIt = async (value: string): Promise<void> => {
  await press(L("ui.computers.connect"));
  await act(async () => {
    field("form input").onChange?.({ target: { value } });
    await Promise.resolve();
  });
  await act(async () => {
    document
      .querySelector("form")
      ?.dispatchEvent(
        new window.Event("submit", { bubbles: true, cancelable: true })
      );
    await Promise.resolve();
  });
  await settle();
};

beforeEach(async () => {
  refused = undefined;
  sent.length = 0;
  setServed({
    postgres: {
      methods: [
        "agentComputers",
        "addRunner",
        "checkRunner",
        "removeRunner",
        "setComputerAccess",
      ],
    },
  });
  await connect(vi.fn<() => void>());
  root = createRoot(document.querySelector("#root")!);
});
afterEach(async () => {
  await act(async () => {
    root.unmount();
    await Promise.resolve();
  });
});

describe("the agents' computer", () => {
  it("starts off, with nothing to choose until there is one", async () => {
    await show({});
    expect(text()).toContain(L("ui.computers.empty"));
    expect(text()).not.toContain(L("ui.computers.access"));
  });

  it("shows the key once, with the lines the program needs", async () => {
    await show({});
    await nameIt("  Main server ");
    expect(sent).toStrictEqual([
      { method: "addRunner", params: { name: "Main server" } },
    ]);
    expect(field("textarea").value).toBe(
      `POPOS_SERVER_URL=https://popos.example\nPOPOS_RUNNER_KEY=${KEY}`
    );
    expect(text()).toContain(L("ui.computers.keyOnce"));
    expect(text()).not.toContain(L("ui.computers.keyAddress"));
    await press(L("ui.computers.done"));
    expect(document.querySelector("textarea")).toBeNull();
    expect(text()).not.toContain(KEY);
  });

  it("says when the address only works inside the server", async () => {
    await show({ reaches: false, server: "http://localhost:7337" });
    await nameIt("Main server");
    expect(text()).toContain(L("ui.computers.keyAddress"));
  });

  it("keeps the name when the server refuses it", async () => {
    refused = L("core.computers.nameTaken");
    await show({});
    await nameIt("Main server");
    expect(text('[role="alert"]')).toBe(refused);
    expect(field("form input").value).toBe("Main server");
  });

  it("says how each one stands, and tests only one that is there", async () => {
    const away = { ...main, connected: false, id: "away", name: "Away" };
    const open = { ...main, id: "open", name: "Open", ready: 0, refused: 2 };
    const slow = { ...main, id: "slow", name: "Slow", ready: 1, silent: 1 };
    await show({ runners: [main, away, open, slow] });
    expect(text('[data-runner="main"]')).toContain(L("ui.computers.on"));
    expect(text('[data-runner="main"]')).toContain(
      L("ui.computers.ready", { n: 2 })
    );
    expect(text('[data-runner="away"]')).toContain(L("ui.computers.offHint"));
    expect(
      document
        .querySelector('[data-runner="away"] button')
        ?.hasAttribute("disabled")
    ).toBeTruthy();
    expect(text('[data-runner="open"]')).toContain(
      L("ui.computers.refusedHint", { n: 2 })
    );
    expect(text('[data-runner="open"]')).toContain(L("ui.computers.refused"));
    expect(text('[data-runner="slow"]')).toContain(L("ui.computers.on"));
    expect(text('[data-runner="slow"]')).toContain(
      L("ui.computers.silentHint", { n: 1 })
    );
    expect(text()).toContain(L("ui.computers.notYet"));
    await press(L("ui.computers.test"));
    expect(sent).toStrictEqual([
      { method: "checkRunner", params: { id: "main" } },
    ]);
  });

  it("still shows who may use one when the last is gone", async () => {
    await show({ agents: ["Bia"] });
    expect(text()).toContain(L("ui.computers.empty"));
    expect(text()).toContain(L("ui.computers.access"));
  });

  it("lets an agent use it, or stops it", async () => {
    const was = getState().agents;
    const agents = ["Ana", "Bia"].map((name) => ({
      createdAt: 1,
      handle: name.toLowerCase(),
      id: name,
      name,
    }));
    Object.assign(getState(), { agents });
    await show({ agents: ["Bia"], runners: [main] });
    expect(button("Ana").getAttribute("aria-checked")).toBe("false");
    expect(button("Bia").getAttribute("aria-checked")).toBe("true");
    await press("Ana");
    await press("Bia");
    expect(sent).toStrictEqual([
      {
        method: "setComputerAccess",
        params: { agentId: "Ana", allowed: true },
      },
      {
        method: "setComputerAccess",
        params: { agentId: "Bia", allowed: false },
      },
    ]);
    Object.assign(getState(), { agents: was });
  });
});
