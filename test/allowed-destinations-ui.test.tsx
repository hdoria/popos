// Where agents may reach, under the connectors: what the owner sees before
// anyone set a list, what is checked before it is saved, and which connector
// the list stops.
import { parseHTML } from "linkedom";
import { act } from "react";
import type { Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, test, vi } from "vitest";

import type {
  ConnectionsView,
  ConnectionView,
} from "../src/shared/connections";
import { ANY_DESTINATION } from "../src/shared/destinations";
import type { DestinationRules } from "../src/shared/destinations";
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

const linear: ConnectionView = {
  access: [],
  auth: "token",
  checkedAt: 1,
  id: "linear",
  leftOut: 0,
  name: "Linear",
  origin: "https://mcp.linear.app",
  reads: 1,
  state: "ready",
  writes: 0,
};

let view: ConnectionsView;
let refused: string | undefined;
const saved: unknown[] = [];
interface Asked {
  id: number;
  method: string;
  params?: unknown;
}
const port = {
  onmessage: (_message: { data: object }): void => undefined,
  postMessage: ({ id, method, params }: Asked): void => {
    if (method === "setDestinations") {
      saved.push(params);
    }
    const data =
      method === "setDestinations" && refused !== undefined
        ? { error: refused, id }
        : { id, result: view };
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
const { ConnectionsCard } =
  await import("../src/renderer/src/components/Connections");
const { connect } = await import("../src/renderer/src/rpc");
const { setServed } = await import("../src/renderer/src/served");

let root: Root;
const settle = async (): Promise<void> => {
  await act(async () => {
    await new Promise((resolve) => {
      setTimeout(resolve, 5);
    });
  });
};
const show = async (
  destinations: DestinationRules,
  connections: ConnectionsView["connections"] = []
): Promise<void> => {
  view = {
    callback: "",
    connections,
    destinations,
    refused: [],
    signedIn: [],
  };
  await act(async () => {
    root.render(<ConnectionsCard />);
    await Promise.resolve();
  });
  await settle();
};
const form = (): Element | null => document.querySelector(".destinations");
const text = (el: Element | null = form()): string => el?.textContent ?? "";
// What React gave a field: this document keeps no value of its own.
interface Field {
  onChange: (e: object) => void;
  value: string;
}
const isField = (props: unknown): props is Field =>
  typeof props === "object" &&
  props !== null &&
  "onChange" in props &&
  "value" in props;
const field = (selector: string): Field => {
  const kept = Object.values(form()?.querySelector(selector) ?? {});
  const props = kept.find(isField);
  if (props === undefined) {
    throw new Error(`no field ${selector}`);
  }
  return props;
};
const type = async (selector: string, value: string): Promise<void> => {
  await act(async () => {
    field(selector).onChange({ target: { value } });
    await Promise.resolve();
  });
};
const save = (): Element | null | undefined =>
  form()?.querySelector('button[type="submit"]');
const submit = async (): Promise<void> => {
  await act(async () => {
    form()?.dispatchEvent(
      new window.Event("submit", { bubbles: true, cancelable: true })
    );
    await Promise.resolve();
  });
  await settle();
};

beforeEach(async () => {
  refused = undefined;
  saved.length = 0;
  setServed({ postgres: { methods: ["connections", "setDestinations"] } });
  await connect(vi.fn<() => void>());
  root = createRoot(document.querySelector("#root")!);
});
afterEach(async () => {
  await act(async () => {
    root.unmount();
    await Promise.resolve();
  });
});

describe("the allowed destinations", () => {
  it("start as any address, with no list and nothing to save", async () => {
    await show(ANY_DESTINATION);
    expect(form()?.querySelector("textarea")).toBeNull();
    expect(save()?.hasAttribute("disabled")).toBeTruthy();
    expect(text()).toContain(L("ui.destinations.covers"));
    await submit();
    expect(saved).toStrictEqual([]);
  });

  it("say what an empty list stops, and are saved as typed over the ones seen", async () => {
    await show({ domains: [], restricted: false, revision: 3 });
    await type("select", "listed");
    expect(text()).toContain(L("ui.destinations.none"));
    expect(save()?.hasAttribute("disabled")).toBeFalsy();
    await type(
      "textarea",
      "example.com\n  *.example.com, api.example.org:8443"
    );
    expect(text()).not.toContain(L("ui.destinations.none"));
    await submit();
    expect(saved).toStrictEqual([
      {
        domains: ["example.com", "*.example.com", "api.example.org:8443"],
        restricted: true,
        revision: 3,
      },
    ]);
  });

  it("say which line isn't a domain before anything is sent", async () => {
    const domains = ["example.com"];
    await show({ domains, restricted: true, revision: 1 });
    expect(field("textarea").value).toBe("example.com");
    await type("textarea", "example.com\n*.com");
    expect(form()?.querySelector('[role="alert"]')?.textContent).toBe(
      L("shared.destinations.invalid", { typed: "*.com" })
    );
    expect(save()?.hasAttribute("disabled")).toBeTruthy();
    await submit();
    expect(saved).toStrictEqual([]);
  });

  it("keep the list when any address is let in again", async () => {
    const domains = ["example.com"];
    await show({ domains, restricted: true, revision: 1 });
    await type("textarea", "half typ/ed*");
    await type("select", "any");
    await submit();
    expect(saved).toStrictEqual([{ domains, restricted: false, revision: 1 }]);
  });

  it("keep what was typed when the server refuses it", async () => {
    await show({ domains: [], restricted: true, revision: 1 });
    await type("textarea", "example.com");
    refused = L("core.destinations.changed");
    await submit();
    expect(saved).toHaveLength(1);
    expect(save()?.hasAttribute("disabled")).toBeFalsy();
  });

  it("aren't offered where the server doesn't keep them", async () => {
    setServed({ postgres: { methods: ["connections"] } });
    await show(ANY_DESTINATION);
    expect(form()).toBeNull();
  });
});

const row = (id: string): string =>
  text(document.querySelector(`[data-connection="${id}"]`));

test("says which connector the list stops, and where it would go", async () => {
  const blocked = ["mcp.linear.app"];
  const renews = ["login.linear.app"];
  const rules = { domains: [], restricted: true, revision: 1 };
  await show(rules, [
    { ...linear, blocked },
    { ...linear, blocked: renews, id: "renewal" },
    { ...linear, id: "other" },
  ]);
  const places = blocked.join(", ");
  expect(row("linear")).toContain(L("ui.connections.blocked"));
  expect(row("linear")).toContain(L("ui.connections.blockedHint", { places }));
  // Agents still use one that only can't renew its sign-in.
  expect(row("renewal")).toContain(L("ui.connections.renewalBlocked"));
  expect(row("renewal")).toContain(
    L("ui.connections.renewalBlockedHint", { places: renews.join(", ") })
  );
  expect(row("other")).toContain(L("ui.connections.ready"));
});
