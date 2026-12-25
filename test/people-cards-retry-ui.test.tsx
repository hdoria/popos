// Three cards of the people page when their read fails: the address I sign in
// with, my subscriptions and my devices. Each is asked for again by itself when
// the network lost it, and none passes for empty while nobody knows.
import { parseHTML } from "linkedom";
import { act } from "react";
import type { ReactNode } from "react";
import type { Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { State } from "../src/renderer/src/store";
import type { AiAccount } from "../src/shared/ai-accounts";
import { L } from "../src/shared/lang";
import type { MyEmail } from "../src/shared/sign-in-email";
import type { Device } from "../src/shared/types";

const { document, window } = parseHTML(
  '<!doctype html><html><body><div id="root"></div></body></html>'
);
const kept = new Map<string, string>();
Object.assign(globalThis, {
  document,
  HTMLElement: window.HTMLElement,
  IS_REACT_ACT_ENVIRONMENT: true,
  localStorage: {
    getItem: (key: string) => kept.get(key) ?? null,
    setItem: (key: string, value: string) => kept.set(key, value),
  },
  Node: window.Node,
  window,
});
// React checks for it before it listens for typing.
Object.assign(document, { oninput: null });
window.HTMLElement.prototype.focus = (): void => undefined;

// What the server's news said, for the cards to read again.
let news: Partial<State> = {};
vi.mock(import("../src/renderer/src/store"), async (original) => {
  const real = await original<typeof import("../src/renderer/src/store")>();
  return {
    ...real,
    useStore: <T,>(select: (s: State) => T): T =>
      select({ ...real.getState(), ...news }),
  };
});

// What reaches the page's port, and what comes back for each.
let answer: (method: string) => object = () => ({});
const asked: string[] = [];
interface Asked {
  id: number;
  method: string;
}
const port = {
  onmessage: (_message: { data: object }): void => undefined,
  postMessage: ({ id, method }: Asked): void => {
    asked.push(method);
    const data = { id, ...answer(method) };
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
const { MyAiAccountsCard } =
  await import("../src/renderer/src/components/AiAccounts");
const { MyEmailRow } = await import("../src/renderer/src/components/MyEmail");
const { MyDevices } = await import("../src/renderer/src/components/People");
const { connect } = await import("../src/renderer/src/rpc");

const LOST = { transport: 0 };
const REFUSED = { code: "not-allowed", error: "no" };
const EMAIL: MyEmail = { confirmedAt: 1, email: "ana@exemplo.com" };
const PENDING: MyEmail = {
  ...EMAIL,
  pending: {
    email: "nova@exemplo.com",
    expiresAt: 1,
    resendAt: 1,
    unsent: false,
  },
};
const ACCOUNT: AiAccount = {
  agents: 0,
  answers: "owner",
  id: "account",
  mine: true,
  name: "Claude da Ana",
  owner: "ana",
  provider: "anthropic",
  signedInAt: 1,
  signingIn: false,
  state: "ready",
};
const DEVICES: Device[] = [
  { createdAt: 1, current: true, id: "notebook", label: "Notebook" },
  { createdAt: 1, id: "phone", label: "Telefone antigo" },
];

let root: Root;
const seconds = async (n: number): Promise<void> => {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(n * 1000);
  });
};
const open = async (card: ReactNode): Promise<void> => {
  await act(async () => {
    root.render(card);
    await Promise.resolve();
  });
};
const page = (): string => document.querySelector("#root")?.textContent ?? "";
const says = (key: Parameters<typeof L>[0]): boolean => page().includes(L(key));
const click = async (label: string, nth = 0): Promise<void> => {
  const button = [...document.querySelectorAll("button")].filter(
    (b) => b.textContent === label
  )[nth];
  if (button === undefined) {
    throw new Error(`no button ${label}`);
  }
  await act(async () => {
    button.dispatchEvent(new window.Event("click", { bubbles: true }));
    await Promise.resolve();
  });
};

beforeEach(async () => {
  vi.useFakeTimers();
  asked.length = 0;
  kept.clear();
  news = {};
  answer = () => LOST;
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

const email = <MyEmailRow personId="ana" />;
const accounts = <MyAiAccountsCard />;
const devices = (at = 0): ReactNode => (
  <MyDevices count={0} lead="Onde você está" refresh={at} />
);

describe("a card whose read the network lost", () => {
  it.each([
    ["the email", email, EMAIL, "ana@exemplo.com"],
    ["the subscriptions", accounts, [ACCOUNT], "Claude da Ana"],
    ["the devices", devices(), DEVICES, "Telefone antigo"],
  ])("comes by itself: %s", async (_name, card, result, seen) => {
    await open(card);
    expect(asked).toHaveLength(1);
    // The first one lost is not worth a word: the next is on its way.
    expect(says("ui.peopleRoles.couldntLoad")).toBeFalsy();
    answer = () => ({ result });
    await seconds(1);
    expect(asked).toHaveLength(2);
    expect(page()).toContain(seen);
    expect(says("ui.peopleRoles.couldntLoad")).toBeFalsy();
    await seconds(60);
    expect(asked).toHaveLength(2);
  });

  it.each([
    ["the email", email, EMAIL, "ana@exemplo.com", "ui.myEmail.title"],
    ["the devices", devices(), DEVICES, "Telefone antigo", undefined],
  ] as const)(
    "says so from the second one lost, and is left to the person after the last: %s",
    async (_name, card, result, seen, title) => {
      await open(card);
      await seconds(1);
      expect(says("ui.peopleRoles.couldntLoad")).toBeTruthy();
      expect(title === undefined || says(title)).toBeTruthy();
      await seconds(3 + 9);
      expect(asked).toHaveLength(4);
      await seconds(600);
      expect(asked).toHaveLength(4);
      expect(says("ui.peopleRoles.couldntLoad")).toBeTruthy();
      answer = () => ({ result });
      await click(L("ui.peopleRoles.tryAgain"));
      expect(asked).toHaveLength(5);
      expect(page()).toContain(seen);
      expect(says("ui.peopleRoles.couldntLoad")).toBeFalsy();
    }
  );

  it.each([
    ["the email", email],
    ["the subscriptions", accounts],
    ["the devices", devices()],
  ])("is not asked for again when the server refused: %s", async (_n, card) => {
    answer = () => REFUSED;
    await open(card);
    expect(says("ui.peopleRoles.couldntLoad")).toBeTruthy();
    await seconds(60);
    expect(asked).toHaveLength(1);
  });

  it.each([
    ["the email", email],
    ["the subscriptions", accounts],
    ["the devices", devices()],
  ])("asks nothing more once the page is left: %s", async (_name, card) => {
    await open(card);
    await open(null);
    await seconds(60);
    expect(asked).toHaveLength(1);
  });
});

describe("my subscriptions", () => {
  it("stay out of the page of someone who has none", async () => {
    answer = () => ({ result: [] });
    await open(accounts);
    expect(page()).toBe("");
  });

  it("show no card while the read may still come", async () => {
    await open(accounts);
    await seconds(1 + 3);
    expect(asked).toHaveLength(3);
    expect(page()).toBe("");
    answer = () => ({ result: [] });
    await seconds(9);
    expect(asked).toHaveLength(4);
    expect(page()).toBe("");
  });

  it("say they could not be read, and not that there are some", async () => {
    await open(accounts);
    await seconds(1 + 3 + 9);
    expect(says("ui.aiAccounts.mineTitle")).toBeTruthy();
    expect(says("ui.peopleRoles.couldntLoad")).toBeTruthy();
    expect(says("ui.aiAccounts.mineLead")).toBeFalsy();
    // Asked by hand, the card stays until an answer comes.
    await click(L("ui.peopleRoles.tryAgain"));
    expect(asked).toHaveLength(5);
    expect(says("ui.peopleRoles.couldntLoad")).toBeTruthy();
    answer = () => ({ result: [] });
    await seconds(1);
    expect(page()).toBe("");
  });
});

describe("my devices", () => {
  it("are said to be on their way, never none", async () => {
    await open(devices());
    expect(says("ui.account.loading")).toBeTruthy();
    await seconds(1);
    expect(says("ui.account.loading")).toBeFalsy();
    expect(says("ui.peopleRoles.couldntLoad")).toBeTruthy();
  });

  it("stay on the page, to be disconnected, when a later read is lost", async () => {
    answer = () => ({ result: DEVICES });
    await open(devices(1));
    answer = () => LOST;
    await open(devices(2));
    expect(page()).toContain("Telefone antigo");
    expect(says("ui.peopleRoles.couldntLoad")).toBeFalsy();
    await seconds(1 + 3 + 9);
    expect(page()).toContain("Telefone antigo");
    expect(says("ui.peopleRoles.couldntLoad")).toBeTruthy();
    answer = (method) =>
      method === "removeDevice" ? {} : { result: DEVICES.slice(0, 1) };
    await click(L("ui.people.disconnect"), 1);
    expect(asked.slice(-2)).toStrictEqual(["removeDevice", "myDevices"]);
    expect(page()).not.toContain("Telefone antigo");
    expect(says("ui.peopleRoles.couldntLoad")).toBeFalsy();
  });
});

describe("the address I sign in with", () => {
  it("doesn't go back to a code I left when a read comes late", async () => {
    answer = () => ({ result: PENDING });
    await open(email);
    expect(says("ui.myEmail.confirm")).toBeTruthy();
    // It changed elsewhere, and the read of it was lost.
    answer = () => LOST;
    news = { myEmailRev: 1 };
    await open(<MyEmailRow personId="ana" />);
    expect(asked).toHaveLength(2);
    await click(L("shared.signIn.changeEmail"));
    expect(says("shared.signIn.sendCode")).toBeTruthy();
    answer = () => ({ result: PENDING });
    await seconds(1);
    expect(asked).toHaveLength(3);
    expect(says("shared.signIn.sendCode")).toBeTruthy();
    expect(says("ui.myEmail.confirm")).toBeFalsy();
  });
});
