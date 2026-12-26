// The key agents search the web with, in People and roles (src/renderer/src/components/WebSearchKey.tsx): put, changed,
// checked and taken away by the owner and administrators alone, and never shown again.
import { parseHTML } from "linkedom";
import { act } from "react";
import type { Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { L } from "../src/shared/lang";
import type { Person, Role } from "../src/shared/types";
import { SEARCH_SERVICE } from "../src/shared/web-search";
import type { WebSearchSettings } from "../src/shared/web-search";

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

const KEY = "exa-key-0123456789abcdef";
interface Asked {
  id: number;
  method: string;
  params: unknown;
}
let settings: WebSearchSettings = { key: null };
let role: Role = "owner";
const answers = (): Record<string, object> => ({
  peopleAndRoles: {
    access: { id: "me", permissions: [], role, roles: [] },
    members: [],
    people: [{ id: "me", name: "Me", permissions: [], role }],
    roles: [],
    suspended: [],
  },
  webSearch: settings,
});
const asked: Asked[] = [];
// What the server says no to, and with which words.
const refuses = new Map<string, string>();
// What it answers only once the test says so.
const waits = new Map<string, () => void>();
const port = {
  onmessage: (_message: { data: object }): void => undefined,
  postMessage: (request: Asked): void => {
    asked.push(request);
    const refusal = refuses.get(request.method);
    const result = answers()[request.method] ?? {};
    const answer = (): void => {
      port.onmessage({
        data: {
          id: request.id,
          ...(refusal === undefined ? { result } : { error: refusal }),
        },
      });
    };
    if (waits.has(request.method)) {
      waits.set(request.method, answer);
    } else {
      queueMicrotask(answer);
    }
  },
};
const arrive = (): void => {
  const event = new window.Event("message");
  Object.assign(event, { data: "core:port", ports: [port], source: window });
  window.dispatchEvent(event);
};
Object.assign(window, { tucano: { connect: arrive } });

let connectionsRev = 0;
const toasts = vi.fn<(text: string) => void>();
vi.mock(import("../src/renderer/src/store"), async (original) => {
  const real = await original();
  // The same list each time, or the page would read its people again for ever.
  const people = new Map<Role, Person[]>(
    (["owner", "admin", "member"] as const).map((as) => [
      as,
      [{ about: "", id: "me", name: "Me", role: as }],
    ])
  );
  return {
    ...real,
    toast: (text) => {
      toasts(text);
    },
    useStore: (select) =>
      select({
        ...real.getState(),
        connectionsRev,
        people: people.get(role) ?? [],
        you: "me",
      }),
  };
});
let sure = true;
const confirmed = vi.fn<(o: object) => void>();
vi.mock(import("../src/renderer/src/components/Dialogs"), async (original) => ({
  ...(await original()),
  confirmDialog: async (o) => {
    confirmed(o);
    return await Promise.resolve(sure);
  },
}));

const { createRoot } = await import("react-dom/client");
const { connect } = await import("../src/renderer/src/rpc");
const { setServed } = await import("../src/renderer/src/served");
const { PeopleRolesPage } =
  await import("../src/renderer/src/components/PeopleRoles");
const { WebSearchCard } =
  await import("../src/renderer/src/components/WebSearchKey");

let root: Root;
const settle = async (): Promise<void> => {
  await act(async () => {
    await new Promise((resolve) => {
      setTimeout(resolve, 5);
    });
  });
};
// People and roles as this role finds it.
const page = async (as: Role): Promise<string> => {
  role = as;
  asked.length = 0;
  await act(async () => {
    root.render(<PeopleRolesPage key={as} />);
    await Promise.resolve();
  });
  await settle();
  return text();
};
const show = async (): Promise<void> => {
  await act(async () => {
    root.render(<WebSearchCard />);
    await Promise.resolve();
  });
  await settle();
};
const text = (): string => document.body.textContent;
const button = (label: string): Element | undefined =>
  [...document.querySelectorAll("button")].find(
    (b) => b.textContent.trim().startsWith(label) || b.title === label
  );
const click = async (label: string): Promise<void> => {
  const target = button(label);
  if (target === undefined) {
    throw new Error(`no button ${label}`);
  }
  await act(async () => {
    target.dispatchEvent(new window.Event("click", { bubbles: true }));
    await Promise.resolve();
  });
  await settle();
};
const field = (): HTMLInputElement | null =>
  document.querySelector('[role="dialog"] input');
const handler = (
  of: Element | null,
  name: string
): ((event: object) => void) => {
  const props: unknown = Object.entries(of ?? {}).find(([key]) =>
    key.startsWith("__reactProps")
  )?.[1];
  const found: unknown =
    typeof props === "object" && props !== null
      ? Reflect.get(props, name)
      : undefined;
  if (typeof found !== "function") {
    throw new TypeError(`no ${name}`);
  }
  return (event) => {
    Reflect.apply(found, undefined, [event]);
  };
};
const type = async (value: string): Promise<void> => {
  await act(async () => {
    handler(field(), "onChange")({ target: { value } });
    await Promise.resolve();
  });
};
const save = async (): Promise<void> => {
  await act(async () => {
    handler(
      document.querySelector('[role="dialog"] form'),
      "onSubmit"
    )({ preventDefault: vi.fn<() => void>() });
    await Promise.resolve();
  });
  await settle();
};
const calls = (): string[] => asked.map((a) => a.method);
const kept = (last4: string, state = "ready"): WebSearchSettings => ({
  key: {
    checkedAt: 1_766_700_000_000,
    last4,
    state: state === "review" ? "review" : "ready",
  },
});

describe("the key agents search the web with", () => {
  beforeEach(async () => {
    asked.length = 0;
    refuses.clear();
    waits.clear();
    settings = { key: null };
    role = "owner";
    sure = true;
    connectionsRev = 0;
    toasts.mockClear();
    confirmed.mockClear();
    await connect(vi.fn<() => void>());
    const at = document.querySelector("#root");
    if (at === null) {
      throw new Error("no page");
    }
    root = createRoot(at);
  });
  afterEach(async () => {
    await act(async () => {
      root.unmount();
      await Promise.resolve();
    });
    setServed({});
  });

  it("is put in a field that hides it, after saying what will leave, and is not kept on the page", async () => {
    await show();
    expect(text()).toContain(L("ui.webSearchKey.empty"));
    await click(L("ui.webSearchKey.add"));
    const says = L("ui.webSearchKey.goesOut", { service: SEARCH_SERVICE });
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain(
      says
    );
    expect(field()?.getAttribute("type")).toBe("password");
    expect(field()?.outerHTML).toMatch(/autocomplete="off"/iu);
    // Said by the field itself too, to who only hears it.
    const about = field()?.getAttribute("aria-describedby")?.split(" ") ?? [];
    expect(
      about.map((id) => document.querySelector(`[id="${id}"]`)?.textContent)
    ).toContain(says);

    await type(`  ${KEY} `);
    settings = kept("cdef");
    await save();
    expect(
      asked.find((a) => a.method === "setWebSearchKey")?.params
    ).toStrictEqual({
      key: KEY,
    });
    expect(field()).toBeNull();
    connectionsRev += 1;
    await show();
    expect(text()).toContain(L("ui.aiProviders.keyEnds", { last4: "cdef" }));
    expect(document.documentElement.outerHTML).not.toContain(KEY);

    // Asked for again, the field is empty.
    await click(L("ui.aiProviders.replace"));
    expect(field()?.getAttribute("value") ?? "").toBe("");
    expect(document.documentElement.outerHTML).not.toContain(KEY);
  });

  it("answers whoever closed it while the key was on its way, and leaves alone the one opened since", async () => {
    const sendsAndCloses = async (): Promise<() => void> => {
      await click(L("ui.webSearchKey.add"));
      await type(KEY);
      waits.set("setWebSearchKey", vi.fn<() => void>());
      await save();
      await click(L("ui.dialogs.cancel"));
      expect(field()).toBeNull();
      return waits.get("setWebSearchKey") ?? vi.fn<() => void>();
    };
    await show();
    const taken = await sendsAndCloses();
    await click(L("ui.webSearchKey.add"));
    taken();
    await settle();
    expect(field()).not.toBeNull();
    await click(L("ui.dialogs.cancel"));

    refuses.set("setWebSearchKey", "Exa did not accept this key.");
    const refused = await sendsAndCloses();
    expect(toasts).not.toHaveBeenCalled();
    refused();
    await settle();
    expect(toasts).toHaveBeenCalledWith("Exa did not accept this key.");
  });

  it("stays open with the server's words when the key was not taken", async () => {
    refuses.set("setWebSearchKey", "Exa did not accept this key.");
    await show();
    await click(L("ui.webSearchKey.add"));
    await type(KEY);
    await save();
    expect(document.querySelector('[role="alert"]')?.textContent).toBe(
      "Exa did not accept this key."
    );
    expect(field()).not.toBeNull();
    expect(toasts).not.toHaveBeenCalled();
  });

  it("is checked and taken away, once someone is sure", async () => {
    settings = kept("cdef");
    await show();
    await click(L("ui.aiProviders.check"));
    expect(calls()).toContain("checkWebSearchKey");
    expect(toasts).toHaveBeenCalledWith(
      L("ui.aiProviders.checked", { provider: SEARCH_SERVICE })
    );
    sure = false;
    await click(L("ui.aiProviders.remove"));
    expect(confirmed).toHaveBeenCalledOnce();
    expect(calls()).not.toContain("removeWebSearchKey");
    sure = true;
    await click(L("ui.aiProviders.remove"));
    expect(calls()).toContain("removeWebSearchKey");
  });

  it("shows what another tab changed, and what a restored copy needs", async () => {
    await show();
    expect(text()).toContain(L("ui.webSearchKey.empty"));
    settings = kept("9876", "review");
    connectionsRev += 1;
    await show();
    expect(text()).toContain(L("ui.aiProviders.keyEnds", { last4: "9876" }));
    expect(text()).toContain(L("ui.aiProviders.review"));
    expect(text()).toContain(L("ui.webSearchKey.reviewHint"));
  });

  it("is in People and roles for the owner and administrators, and asked by nobody else", async () => {
    setServed({ postgres: { methods: ["peopleAndRoles", "webSearch"] } });
    const title = L("ui.webSearchKey.title");
    await expect(page("owner")).resolves.toContain(title);
    expect(calls()).toContain("webSearch");
    await expect(page("admin")).resolves.toContain(title);
    await expect(page("member")).resolves.not.toContain(title);
    expect(calls()).toContain("peopleAndRoles");
    expect(calls()).not.toContain("webSearch");
  });
});
