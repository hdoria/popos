// What the people page reads for me, when the read fails: the address I sign in
// with, my subscriptions, my devices and the company's account, mine and the
// owner's. Each is asked for again by itself when the network lost it, and none
// passes for empty while nobody knows.
import { parseHTML } from "linkedom";
import { act } from "react";
import type { ReactNode } from "react";
import type { Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { State } from "../src/renderer/src/store";
import type { AiAccount } from "../src/shared/ai-accounts";
import type {
  CompanySignIn,
  MyCompanyAccount,
} from "../src/shared/company-sign-in";
import { inLang, L } from "../src/shared/lang";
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
    removeItem: (key: string) => kept.delete(key),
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

// What reaches the page's port, and what comes back for each. Null: nothing yet,
// until the test sends it (`arrives`).
let answer: (method: string) => object | null = () => ({});
let waiting: number | undefined;
const asked: string[] = [];
interface Asked {
  id: number;
  method: string;
}
const port = {
  onmessage: (_message: { data: object }): void => undefined,
  postMessage: ({ id, method }: Asked): void => {
    asked.push(method);
    const found = answer(method);
    if (found === null) {
      waiting = id;
      return;
    }
    const data = { id, ...found };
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
const { CompanySignInCard, MyCompanyAccountRow } =
  await import("../src/renderer/src/components/CompanySignIn");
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
const LINKED: MyCompanyAccount = {
  linked: { account: "ana@empresa.example", at: 1 },
  offered: true,
};
const PROVIDER: CompanySignIn = {
  callback: "https://popos.example/sign-in/company/callback",
  connected: {
    at: 1,
    clientId: "popos",
    hasSecret: true,
    issuer: "https://entrada.example",
    linked: 2,
  },
};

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

const arrives = async (result: object): Promise<void> => {
  await act(async () => {
    port.onmessage({ data: { id: waiting, result } });
    await Promise.resolve();
  });
};
interface Typed {
  onChange: (event: unknown) => void;
}
const isTyped = (v: unknown): v is Typed =>
  typeof v === "object" &&
  v !== null &&
  "onChange" in v &&
  typeof v.onChange === "function";
// linkedom's fields don't reach React's onChange: its own handler, as typing
// calls it.
const type = async (value: string): Promise<void> => {
  const field = document.querySelector("input") ?? {};
  const key = Object.keys(field).find((k) => k.startsWith("__reactProps"));
  const props: unknown =
    key === undefined ? undefined : Reflect.get(field, key);
  if (!isTyped(props)) {
    throw new TypeError("no field to type in");
  }
  await act(async () => {
    props.onChange({ target: { value } });
    await Promise.resolve();
  });
};
const submit = async (value: string): Promise<void> => {
  await type(value);
  await act(async () => {
    document
      .querySelector("form")
      ?.dispatchEvent(
        new window.Event("submit", { bubbles: true, cancelable: true })
      );
    await Promise.resolve();
  });
};

const sentTo = (address: string): boolean =>
  page().includes(L("ui.myEmail.sent", { email: address }));
// The address changed on another device.
const elsewhere = async (): Promise<void> => {
  news = { myEmailRev: 1 };
  await open(<MyEmailRow personId="ana" />);
};

// The company's provider, or what is linked to it, changed.
const companyChanged = async (): Promise<void> => {
  news = { companySignInRev: 1 };
  await open(<MyCompanyAccountRow />);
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
const company = <MyCompanyAccountRow />;
const provider = <CompanySignInCard />;
const devices = (at = 0): ReactNode => (
  <MyDevices count={0} lead="Onde você está" refresh={at} />
);

describe("a card whose read the network lost", () => {
  it.each([
    ["the email", email, EMAIL, "ana@exemplo.com"],
    ["the subscriptions", accounts, [ACCOUNT], "Claude da Ana"],
    ["the devices", devices(), DEVICES, "Telefone antigo"],
    ["the company's account", company, LINKED, "ana@empresa.example"],
    ["the owner's provider", provider, PROVIDER, "entrada.example"],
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
    [
      "the owner's provider",
      provider,
      PROVIDER,
      "entrada.example",
      "ui.companySignIn.title",
    ],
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
    ["the company's account", company],
    ["the owner's provider", provider],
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
    ["the company's account", company],
    ["the owner's provider", provider],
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

describe("the company's account", () => {
  it("stays out of an installation that has no such way in", async () => {
    await open(company);
    expect(page()).toBe("");
    answer = () => ({ result: { offered: false } });
    await seconds(1);
    expect(asked).toHaveLength(2);
    expect(page()).toBe("");
    // Known not to be there, a later read that is lost brings nothing up.
    answer = () => LOST;
    await companyChanged();
    await seconds(1 + 3 + 9);
    expect(asked).toHaveLength(6);
    expect(page()).toBe("");
  });

  it("shows nothing while the read may still come, and then says it didn't", async () => {
    await open(company);
    await seconds(1 + 3);
    expect(asked).toHaveLength(3);
    expect(page()).toBe("");
    await seconds(9);
    expect(asked).toHaveLength(4);
    expect(says("ui.companySignIn.mineTitle")).toBeTruthy();
    expect(says("ui.peopleRoles.couldntLoad")).toBeTruthy();
    // Nobody knows whether there is one: nothing to link, or to unlink, yet.
    expect(says("ui.companySignIn.mineNone")).toBeFalsy();
    expect(document.querySelectorAll("button")).toHaveLength(1);
    await seconds(600);
    expect(asked).toHaveLength(4);
    // Asked by hand, the row stays until an answer comes.
    await click(L("ui.peopleRoles.tryAgain"));
    expect(asked).toHaveLength(5);
    expect(says("ui.peopleRoles.couldntLoad")).toBeTruthy();
    answer = () => ({ result: LINKED });
    await seconds(1);
    expect(page()).toContain("ana@empresa.example");
    expect(says("ui.peopleRoles.couldntLoad")).toBeFalsy();
  });

  it("goes away again when the answer is that there is no such way in", async () => {
    await open(company);
    await seconds(1 + 3 + 9);
    expect(says("ui.peopleRoles.couldntLoad")).toBeTruthy();
    answer = () => ({ result: { offered: false } });
    await click(L("ui.peopleRoles.tryAgain"));
    expect(page()).toBe("");
  });

  it("stays on the page when a later read is lost", async () => {
    answer = () => ({ result: LINKED });
    await open(company);
    answer = () => LOST;
    await companyChanged();
    expect(page()).toContain("ana@empresa.example");
    expect(says("ui.peopleRoles.couldntLoad")).toBeFalsy();
    await seconds(1);
    expect(page()).toContain("ana@empresa.example");
    expect(says("ui.companySignIn.unlink")).toBeTruthy();
    expect(says("ui.peopleRoles.couldntLoad")).toBeTruthy();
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

  it("leave the list once disconnected, even when the read after it is lost", async () => {
    answer = () => ({ result: DEVICES });
    await open(devices());
    answer = (method) => (method === "removeDevice" ? {} : LOST);
    await click(L("ui.people.disconnect"), 1);
    expect(asked.slice(-2)).toStrictEqual(["removeDevice", "myDevices"]);
    expect(page()).not.toContain("Telefone antigo");
    await seconds(1 + 3 + 9);
    expect(says("ui.peopleRoles.couldntLoad")).toBeTruthy();
    expect(page()).not.toContain("Telefone antigo");
    expect(page()).toContain(`Notebook ${L("ui.people.thisOne")}`);
  });

  it("are read again when nobody answered whether one was disconnected", async () => {
    answer = () => ({ result: DEVICES });
    await open(devices());
    answer = () => LOST;
    await click(L("ui.people.disconnect"), 1);
    expect(asked.slice(-2)).toStrictEqual(["removeDevice", "myDevices"]);
    // It may still be signed in: nobody said it is out.
    expect(page()).toContain("Telefone antigo");
    answer = () => ({ result: DEVICES.slice(0, 1) });
    await seconds(1);
    expect(page()).not.toContain("Telefone antigo");
    expect(page()).toContain("Notebook");
  });

  it("lose the one the server says is already out, in whatever language it says it", async () => {
    answer = () => ({ result: DEVICES });
    await open(devices());
    const error = inLang("en", () => L("shared.devices.alreadyDisconnected"));
    answer = (method) => (method === "removeDevice" ? { error } : LOST);
    await click(L("ui.people.disconnect"), 1);
    expect(page()).not.toContain("Telefone antigo");
    expect(page()).toContain("Notebook");
  });

  it("keep the one the server refused to disconnect, and are read again", async () => {
    answer = () => ({ result: DEVICES });
    await open(devices());
    answer = (method) => (method === "removeDevice" ? REFUSED : LOST);
    await click(L("ui.people.disconnect"), 1);
    expect(asked.slice(-2)).toStrictEqual(["removeDevice", "myDevices"]);
    expect(page()).toContain("Telefone antigo");
  });

  it("show the same phone again once it signs back in", async () => {
    answer = () => ({ result: DEVICES });
    await open(devices(1));
    answer = (method) => (method === "removeDevice" ? {} : LOST);
    await click(L("ui.people.disconnect"), 1);
    expect(page()).not.toContain("Telefone antigo");
    const back = { createdAt: 2, id: "phone-again", label: "Telefone antigo" };
    answer = () => ({ result: [back, ...DEVICES.slice(0, 1)] });
    await open(devices(2));
    expect(page()).toContain("Telefone antigo");
  });

  it("keep apart two disconnected in a row, when only the first got through", async () => {
    const tablet = { createdAt: 1, id: "tablet", label: "Tablet" };
    answer = () => ({ result: [...DEVICES, tablet] });
    await open(devices());
    answer = (method) => (method === "removeDevice" ? {} : LOST);
    await click(L("ui.people.disconnect"), 1);
    answer = () => LOST;
    await click(L("ui.people.disconnect"), 1);
    expect(page()).not.toContain("Telefone antigo");
    expect(page()).toContain("Tablet");
    answer = () => ({ result: DEVICES.slice(0, 1) });
    await seconds(1);
    expect(page()).not.toContain("Tablet");
    expect(page()).toContain("Notebook");
  });
});

describe("the address I sign in with", () => {
  it("never says the code for a new address went to the one I left", async () => {
    answer = () => ({ result: PENDING });
    await open(email);
    expect(sentTo("nova@exemplo.com")).toBeTruthy();
    await click(L("shared.signIn.changeEmail"));
    const other = { ...PENDING.pending, email: "outra@exemplo.com" };
    answer = (method) => (method === "askMyEmail" ? { result: other } : null);
    await submit("outra@exemplo.com");
    // Asked for, and the read of it still on its way.
    expect(asked.slice(-2)).toStrictEqual(["askMyEmail", "myEmail"]);
    expect(sentTo("nova@exemplo.com")).toBeFalsy();
    await arrives({ ...EMAIL, pending: { ...other, resendAt: 2 } });
    expect(sentTo("outra@exemplo.com")).toBeTruthy();
  });

  it("leaves the new address in its field when the read of its code is lost", async () => {
    answer = () => ({ result: PENDING });
    await open(email);
    await click(L("shared.signIn.changeEmail"));
    answer = (method) =>
      method === "askMyEmail" ? { result: PENDING.pending } : LOST;
    await submit("outra@exemplo.com");
    expect(says("ui.rpc.noConfirmation")).toBeTruthy();
    expect(sentTo("nova@exemplo.com")).toBeFalsy();
    expect(says("shared.signIn.sendCode")).toBeTruthy();
  });

  it("goes back to the code I left when I ask for the same one again", async () => {
    answer = () => ({ result: PENDING });
    await open(email);
    await click(L("shared.signIn.changeEmail"));
    expect(sentTo("nova@exemplo.com")).toBeFalsy();
    await submit("nova@exemplo.com");
    expect(sentTo("nova@exemplo.com")).toBeTruthy();
  });

  it("holds what a code confirmed against a read that left before it", async () => {
    answer = () => ({ result: PENDING });
    await open(email);
    answer = () => null;
    await elsewhere();
    const done = { confirmedAt: 2, email: "nova@exemplo.com", status: "done" };
    answer = () => ({ result: done });
    await submit("123456");
    expect(says("ui.myEmail.confirm")).toBeFalsy();
    expect(page()).toContain("nova@exemplo.com");
    await arrives(PENDING);
    expect(says("ui.myEmail.confirm")).toBeFalsy();
    expect(page()).toContain("nova@exemplo.com");
  });

  it("stops saying it couldn't be read once a code confirms it", async () => {
    answer = () => ({ result: PENDING });
    await open(email);
    answer = () => LOST;
    await elsewhere();
    await seconds(1);
    expect(says("ui.peopleRoles.couldntLoad")).toBeTruthy();
    const done = { confirmedAt: 2, email: "nova@exemplo.com", status: "done" };
    answer = () => ({ result: done });
    await submit("123456");
    expect(says("ui.peopleRoles.couldntLoad")).toBeFalsy();
    await seconds(60);
    expect(asked).toStrictEqual([
      "myEmail",
      "myEmail",
      "myEmail",
      "confirmMyEmail",
    ]);
  });

  it("still takes the news of a lost read after a code is over", async () => {
    answer = () => ({ result: PENDING });
    await open(email);
    answer = () => LOST;
    await elsewhere();
    answer = () => ({ result: { status: "gone" } });
    await submit("123456");
    expect(says("ui.myEmail.askAgain")).toBeTruthy();
    expect(says("ui.myEmail.confirm")).toBeFalsy();
    answer = () => ({
      result: { confirmedAt: 3, email: "trocado@exemplo.com" },
    });
    await seconds(1);
    expect(page()).toContain("trocado@exemplo.com");
  });

  it("doesn't go back to a code I left when a read comes late", async () => {
    answer = () => ({ result: PENDING });
    await open(email);
    expect(says("ui.myEmail.confirm")).toBeTruthy();
    // It changed elsewhere, and the read of it was lost.
    answer = () => LOST;
    await elsewhere();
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
