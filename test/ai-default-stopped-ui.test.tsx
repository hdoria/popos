// What the default model says when its subscription is signed out: only its
// person can sign in to it again, so nobody else is told to.
import { parseHTML } from "linkedom";
import { act } from "react";
import { describe, expect, it, vi } from "vitest";

import type { AiAccount } from "../src/shared/ai-accounts";
import { AI_CATALOG } from "../src/shared/ai-providers";
import type { AiSettings } from "../src/shared/ai-providers";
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

let settings: AiSettings;
const port = {
  onmessage: (_message: { data: object }): void => undefined,
  postMessage: ({ id }: { id: number }): void => {
    queueMicrotask(() => {
      port.onmessage({ data: { id, result: settings } });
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
const { AiProvidersCard } =
  await import("../src/renderer/src/components/AiProviders");
const { connect } = await import("../src/renderer/src/rpc");

const person = "Ana Prado";
const [MODEL] = AI_CATALOG.anthropic.models;
const signedOut = (mine: boolean): AiAccount => ({
  agents: 0,
  answers: "owner",
  id: "account",
  mine,
  name: "Claude Ana",
  owner: person,
  provider: "anthropic",
  signedInAt: 1,
  signingIn: false,
  state: "signed-out",
});

const alerts = async (mine: boolean): Promise<(string | null)[]> => {
  settings = {
    accounts: [signedOut(mine)],
    connections: [],
    default: { account: "account", model: MODEL.id, provider: "anthropic" },
  };
  await connect(vi.fn<() => void>());
  const root = createRoot(document.querySelector("#root")!);
  await act(async () => {
    root.render(<AiProvidersCard />);
    await Promise.resolve();
  });
  const said = [...document.querySelectorAll("[role=alert]")].map(
    (e) => e.textContent
  );
  await act(async () => {
    root.unmount();
    await Promise.resolve();
  });
  return said;
};

describe("the default subscription, signed out", () => {
  it("asks its person to sign in again", async () => {
    await expect(alerts(true)).resolves.toStrictEqual([
      L("ui.aiAccounts.defaultStopped"),
    ]);
  });

  it("tells everyone else who can", async () => {
    await expect(alerts(false)).resolves.toStrictEqual([
      L("ui.aiAccounts.defaultStoppedOther", { person }),
    ]);
  });
});
