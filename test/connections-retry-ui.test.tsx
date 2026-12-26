// The connectors' list when its read fails: asked for again by itself when the
// network lost it, for a while, with "Try again" beside it.
import { parseHTML } from "linkedom";
import { act } from "react";
import type { Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { ConnectionsView } from "../src/shared/connections";
import { ANY_DESTINATION } from "../src/shared/destinations";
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

// What reaches the page's port, and what comes back for each.
let answer: object = {};
const asked: unknown[] = [];
interface Asked {
  id: number;
  method: string;
}
const port = {
  onmessage: (_message: { data: object }): void => undefined,
  postMessage: ({ id, method }: Asked): void => {
    asked.push(method);
    const data = { id, ...answer };
    queueMicrotask(() => {
      port.onmessage({ data });
    });
  },
};
const arrive = (): void => {
  const event = new window.Event("message");
  Object.assign(event, { data: "core:port", ports: [port], source: window });
  window.dispatchEvent(event);
};
Object.assign(window, { tucano: { connect: arrive } });

const { createRoot } = await import("react-dom/client");
const { ConnectionsCard } =
  await import("../src/renderer/src/components/Connections");
const { connect } = await import("../src/renderer/src/rpc");

const result: ConnectionsView = {
  callback: "",
  connections: [],
  destinations: ANY_DESTINATION,
  refused: [],
  signedIn: [],
};
const LOST = { transport: 0 };

let root: Root;
const seconds = async (n: number): Promise<void> => {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(n * 1000);
  });
};
const says = (key: Parameters<typeof L>[0]): boolean =>
  (document.body.textContent ?? "").includes(L(key));

beforeEach(async () => {
  vi.useFakeTimers();
  asked.length = 0;
  answer = LOST;
  await connect(vi.fn<() => void>());
  root = createRoot(document.querySelector("#root")!);
});
afterEach(async () => {
  await act(async () => {
    root.unmount();
    await Promise.resolve();
  });
  vi.useRealTimers();
});
const open = async (): Promise<void> => {
  await act(async () => {
    root.render(<ConnectionsCard />);
    await Promise.resolve();
  });
};

describe("the list of connectors", () => {
  it("comes by itself after a read the network lost, with nothing said", async () => {
    await open();
    expect(asked).toHaveLength(1);
    expect(says("ui.account.loading")).toBeTruthy();
    expect(says("ui.peopleRoles.couldntLoad")).toBeFalsy();
    answer = { result };
    await seconds(1);
    expect(asked).toHaveLength(2);
    expect(says("ui.connections.empty")).toBeTruthy();
    await seconds(60);
    expect(asked).toHaveLength(2);
  });

  it("stops asking after a while, and leaves it to the person", async () => {
    await open();
    await seconds(1);
    // The person need not wait for the next ones.
    expect(says("ui.peopleRoles.tryAgain")).toBeTruthy();
    await seconds(3 + 9);
    expect(asked).toHaveLength(4);
    await seconds(600);
    expect(asked).toHaveLength(4);
    answer = { result };
    await act(async () => {
      [...document.querySelectorAll("button")]
        .find((b) => b.textContent === L("ui.peopleRoles.tryAgain"))
        ?.dispatchEvent(new window.Event("click", { bubbles: true }));
      await Promise.resolve();
    });
    expect(asked).toHaveLength(5);
    expect(says("ui.connections.empty")).toBeTruthy();
    expect(says("ui.peopleRoles.couldntLoad")).toBeFalsy();
  });

  it("doesn't ask again what the server refused", async () => {
    answer = { code: "not-allowed", error: "no" };
    await open();
    expect(says("ui.peopleRoles.tryAgain")).toBeTruthy();
    await seconds(60);
    expect(asked).toHaveLength(1);
  });

  it("asks nothing more once the page is left", async () => {
    await open();
    await act(async () => {
      root.render(null);
      await Promise.resolve();
    });
    await seconds(60);
    expect(asked).toHaveLength(1);
  });
});
