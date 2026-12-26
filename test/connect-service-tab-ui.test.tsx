// The service's sign-in page opens from the one click on Connect. The server
// takes a moment to give its address, and a browser lets a page open a tab only
// at the click: so the tab opens first, and is sent there or closed after.
import { parseHTML } from "linkedom";
import { act } from "react";
import type { Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { ConnectionView } from "../src/shared/connections";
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

const PAGE = "https://tasks.example.com/authorize?state=1";
let reply = (_answer: object): void => {};
const port = {
  onmessage: (_message: { data: object }): void => undefined,
  postMessage: ({ id }: { id: number }): void => {
    reply = (answer) => {
      port.onmessage({ data: { id, ...answer } });
    };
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
const { ConnectServiceDialog } =
  await import("../src/renderer/src/components/ConnectService");
const { connect } = await import("../src/renderer/src/rpc");

const tasks = (auth: ConnectionView["auth"]): ConnectionView => ({
  access: [],
  auth,
  checkedAt: 1,
  id: "tasks",
  leftOut: 0,
  name: "Tasks",
  origin: "https://tasks.example.com",
  reads: 1,
  state: "signin",
  writes: 0,
});

// A tab as the browser hands it over: where it is, and whether it is there.
const newTab = () => {
  const tab = {
    at: "",
    close: () => {
      tab.closed = true;
    },
    closed: false,
    document: { body: { textContent: "" } },
    location: {
      replace: (to: string) => {
        tab.at = to;
      },
    },
    opener: {} as object | null,
  };
  return tab;
};
let tab: ReturnType<typeof newTab>;
const opens = vi.fn<(url: string) => unknown>();

let root: Root;
const show = async (auth: ConnectionView["auth"]): Promise<void> => {
  await act(async () => {
    root.render(
      <ConnectServiceDialog
        again={tasks(auth)}
        callback=""
        onClose={vi.fn<() => void>()}
        signedIn={[]}
      />
    );
    await Promise.resolve();
  });
};
const press = async (): Promise<void> => {
  await act(async () => {
    document
      .querySelector("form")
      ?.dispatchEvent(
        new window.Event("submit", { bubbles: true, cancelable: true })
      );
    await Promise.resolve();
  });
};
const answered = async (answer: object): Promise<void> => {
  await act(async () => {
    reply(answer);
    await Promise.resolve();
  });
};
const linked = (): string | null | undefined =>
  document.querySelector("a[target=_blank]")?.getAttribute("href");

beforeEach(async () => {
  tab = newTab();
  opens.mockReset().mockReturnValue(tab);
  Object.assign(window, { open: opens });
  await connect(vi.fn<() => void>());
  root = createRoot(document.querySelector("#root")!);
});
afterEach(async () => {
  await act(async () => {
    root.unmount();
    await Promise.resolve();
  });
});

describe("the service's sign-in page", () => {
  it("has its tab at the click, and is shown there once known", async () => {
    await show("oauth");
    expect(document.body.textContent).toContain(
      L("ui.connections.signInAhead")
    );
    await press();
    expect(opens).toHaveBeenCalledOnce();
    expect(tab.at).toBe("");
    await answered({ result: { page: PAGE, signIn: "1" } });
    expect(tab.at).toBe(PAGE);
    expect(tab.opener).toBeNull();
    expect(opens).toHaveBeenCalledOnce();
    expect(linked()).toBe(PAGE);
  });

  it("is still a link where no tab could open", async () => {
    opens.mockReturnValue(null);
    await show("oauth");
    await press();
    await answered({ result: { page: PAGE, signIn: "1" } });
    expect(opens).toHaveBeenLastCalledWith(
      PAGE,
      "_blank",
      "noopener,noreferrer"
    );
    expect(linked()).toBe(PAGE);
  });

  it("leaves no empty tab when the service can't be reached", async () => {
    await show("oauth");
    await press();
    await answered({ error: "It didn't answer." });
    expect(tab.closed).toBeTruthy();
    expect(document.querySelector("[role=alert]")?.textContent).toBe(
      "It didn't answer."
    );
  });

  it("leaves none either when the service asks for the company's own app", async () => {
    await show("oauth");
    await press();
    await answered({ result: { needsApp: true } });
    expect(tab.closed).toBeTruthy();
    expect(document.body.textContent).toContain(L("ui.connections.appTitle"));
    // Without the app's id there is no page to come, so no tab.
    await press();
    await answered({ result: { needsApp: true } });
    expect(opens).toHaveBeenCalledOnce();
  });

  it("doesn't open once the window that asked for it was closed", async () => {
    await show("oauth");
    await press();
    await act(async () => {
      root.render(null);
      await Promise.resolve();
    });
    await answered({ result: { page: PAGE, signIn: "1" } });
    expect(tab.closed).toBeTruthy();
    expect(tab.at).toBe("");
  });

  it("doesn't open while the window the person closed is still fading", async () => {
    // Where the browser animates, the window is there until it has faded.
    const fading = vi.fn<() => object>().mockReturnValue({
      finished: new Promise(() => {}),
    });
    Object.assign(window.HTMLElement.prototype, { animate: fading });
    vi.stubGlobal("getComputedStyle", () => ({ getPropertyValue: () => "" }));
    try {
      await show("oauth");
      await press();
      await act(async () => {
        document
          .querySelector(`[title="${L("ui.modal.close")}"]`)
          ?.dispatchEvent(new window.Event("click", { bubbles: true }));
        await Promise.resolve();
      });
      expect(fading.mock.calls.length).toBeGreaterThan(0);
      expect(document.querySelector("form")).not.toBeNull();
      await answered({ result: { page: PAGE, signIn: "1" } });
      expect(tab.closed).toBeTruthy();
      expect(tab.at).toBe("");
      expect(opens).toHaveBeenCalledOnce();
    } finally {
      vi.unstubAllGlobals();
      Reflect.deleteProperty(window.HTMLElement.prototype, "animate");
    }
  });

  it("opens no tab for a service signed in to with a token", async () => {
    await show("token");
    await press();
    await answered({ result: { id: "tasks" } });
    expect(opens).not.toHaveBeenCalled();
  });
});
