// The notice that the address I sign in with changed on another device
// (docs/adr/0013): never where it was changed, always everywhere else, and never
// with an address that no longer counts. The read that follows the server's news
// is held in each case, since that is when the page knows the least.
import { parseHTML } from "linkedom";
import { act } from "react";
import type { ReactNode } from "react";
import type { Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { State } from "../src/renderer/src/store";
import { L } from "../src/shared/lang";
import type { MyEmail } from "../src/shared/sign-in-email";

// Two tabs of one browser: they share what it keeps, and nothing else.
const { document, window } = parseHTML(
  '<!doctype html><html><body><div id="here"></div><div id="tab"></div></body></html>'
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

let myEmailRev = 0;
vi.mock(import("../src/renderer/src/store"), async (original) => {
  const real = await original<typeof import("../src/renderer/src/store")>();
  return {
    ...real,
    useStore: <T,>(select: (s: State) => T): T =>
      select({ ...real.getState(), myEmailRev, you: "ana" }),
  };
});

// What reaches the page's port, and what comes back for each. Null: held, until
// the test answers it (`answers`).
let answer: (method: string) => object | null = () => null;
let held: { id: number; method: string }[] = [];
const port = {
  onmessage: (_message: { data: object }): void => undefined,
  postMessage: ({ id, method }: { id: number; method: string }): void => {
    const found = answer(method);
    if (found === null) {
      held.push({ id, method });
      return;
    }
    queueMicrotask(() => {
      port.onmessage({ data: { id, ...found } });
    });
  },
};
Object.assign(window, {
  tucano: {
    connect: (): void => {
      const event = new window.Event("message");
      const data = "core:port";
      Object.assign(event, { data, ports: [port], source: window });
      window.dispatchEvent(event);
    },
  },
});

const { createRoot } = await import("react-dom/client");
const { MyEmailNotice, MyEmailRow } =
  await import("../src/renderer/src/components/MyEmail");
const { connect } = await import("../src/renderer/src/rpc");

const LOST = { transport: 0 };
const SEEN = "popos.myEmail.ana";
const OLD: MyEmail = { confirmedAt: 10, email: "antigo@exemplo.com" };
const MINE = { confirmedAt: 20, email: "novo@exemplo.com" };
const THEIRS = { confirmedAt: 30, email: "outro@exemplo.com" };
const CODE = { email: MINE.email, expiresAt: 25, resendAt: 1 };
const PENDING: MyEmail = { ...OLD, pending: { ...CODE, unsent: false } };

let roots: Partial<Record<"here" | "tab", Root>> = {};
const draw = async (where: "here" | "tab", what: ReactNode): Promise<void> => {
  await act(async () => {
    roots[where] ??= createRoot(document.querySelector(`#${where}`)!);
    roots[where].render(what);
    await Promise.resolve();
  });
};
// The page where the address is changed: the notice is over it, as in the app.
const here = async (): Promise<void> => {
  await draw(
    "here",
    <>
      <MyEmailNotice />
      <MyEmailRow personId="ana" />
    </>
  );
};
// Any page that is not that one: a tab beside it, or another device.
const tab = async (): Promise<void> => {
  await draw("tab", <MyEmailNotice />);
};
const close = async (where: "here" | "tab"): Promise<void> => {
  await act(async () => {
    roots[where]?.unmount();
    await Promise.resolve();
  });
  roots = { ...roots, [where]: undefined };
};
const notice = (): string =>
  [...document.querySelectorAll(".email-banner")]
    .map((banner) => banner.textContent)
    .join("|");
const opensWith = (email: string): string => L("ui.myEmail.changed", { email });

const seconds = async (n: number): Promise<void> => {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(n * 1000);
  });
};
// Every call of this method held so far gets this answer.
const answers = async (method: string, found: object): Promise<void> => {
  const now = held.filter((call) => call.method === method);
  held = held.filter((call) => call.method !== method);
  expect(now.length).toBeGreaterThan(0);
  await act(async () => {
    for (const { id } of now) {
      port.onmessage({ data: { id, ...found } });
    }
    await Promise.resolve();
  });
};
// The server's news that the address changed: every open page hears it.
const news = async (): Promise<void> => {
  myEmailRev += 1;
  for (const [where, page] of [
    ["here", here],
    ["tab", tab],
  ] as const) {
    if (roots[where] !== undefined) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- one after the other
      await page();
    }
  }
};
const click = async (label: string): Promise<void> => {
  const button = [...document.querySelectorAll("button")].find(
    (b) => b.textContent === label
  );
  await act(async () => {
    button?.dispatchEvent(new window.Event("click", { bubbles: true }));
    await Promise.resolve();
  });
};
const submit = async (value: string): Promise<void> => {
  const field = document.querySelector("#here input") ?? {};
  const key = Object.keys(field).find((k) => k.startsWith("__reactProps"));
  // linkedom's fields don't reach React's onChange: its own handler, as typing
  // calls it.
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- React's own props
  const props = Reflect.get(field, key ?? "") as {
    onChange: (event: unknown) => void;
  };
  await act(async () => {
    props.onChange({ target: { value } });
    await Promise.resolve();
  });
  await act(async () => {
    const event = new window.Event("submit", {
      bubbles: true,
      cancelable: true,
    });
    document.querySelector("#here form")?.dispatchEvent(event);
    await Promise.resolve();
  });
};
const typeCode = async (): Promise<void> => {
  await submit("123456");
};
const done = { result: { ...MINE, status: "done" } };
const wrong = { result: { left: 4, status: "wrong" } };

beforeEach(async () => {
  vi.useFakeTimers();
  kept.clear();
  held = [];
  myEmailRev = 0;
  answer = () => null;
  await connect(vi.fn<() => void>());
  // This browser knew the address before any of it.
  kept.set(SEEN, "10");
});
afterEach(async () => {
  await close("here");
  await close("tab");
  vi.useRealTimers();
});

// The page and a tab beside it, with a code asked for there for the new address.
const waitingForCode = async (): Promise<void> => {
  await here();
  await tab();
  await answers("myEmail", { result: OLD });
  await click(L("ui.myEmail.change"));
  await submit(MINE.email);
  await answers("askMyEmail", { result: CODE });
  await answers("myEmail", { result: PENDING });
  expect(notice()).toBe("");
};

describe("the browser where the address was changed", () => {
  it("is told nothing while the read of it is on its way, lost or in", async () => {
    await waitingForCode();
    await typeCode();
    await answers("confirmMyEmail", done);
    // The answer comes before the news, and anything may draw the page between.
    await here();
    await tab();
    expect(notice()).toBe("");
    await news();
    expect(notice()).toBe("");
    answer = () => LOST;
    await answers("myEmail", LOST);
    for (const wait of [1, 3, 9, 60]) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- one after the other
      await seconds(wait);
      expect(notice()).toBe("");
    }
    answer = () => ({ result: MINE });
    await news();
    expect(notice()).toBe("");
  });

  it("is told nothing in a tab that reads it before the answer is here", async () => {
    await waitingForCode();
    await typeCode();
    answer = (method) => (method === "myEmail" ? { result: MINE } : null);
    await news();
    expect(notice()).toBe("");
    await answers("confirmMyEmail", done);
    await news();
    expect(notice()).toBe("");
  });

  it.each(["open", "opened again"])(
    "is told nothing when the network lost the answer, with the page %s",
    async (page) => {
      await waitingForCode();
      await typeCode();
      await answers("confirmMyEmail", wrong);
      await typeCode();
      await answers("confirmMyEmail", LOST);
      // Typed once more: that one had used the code up.
      await typeCode();
      await answers("confirmMyEmail", { result: { status: "gone" } });
      // And told to ask for another, they do.
      await submit(MINE.email);
      await answers("askMyEmail", { result: CODE });
      if (page === "opened again") {
        await close("here");
        await close("tab");
        await here();
        await tab();
      } else {
        await news();
      }
      expect(notice()).toBe("");
      await answers("myEmail", { result: MINE });
      expect(notice()).toBe("");
      // And the next one made elsewhere is told as ever.
      answer = () => ({ result: THEIRS });
      await news();
      expect(notice()).toContain(opensWith(THEIRS.email));
    }
  );
});

describe("a change made on another device", () => {
  it("is told with the new address, also when its first read is lost", async () => {
    await tab();
    await answers("myEmail", { result: OLD });
    await news();
    expect(notice()).toBe("");
    answer = () => ({ result: THEIRS });
    await answers("myEmail", LOST);
    await seconds(1);
    expect(notice()).toContain(opensWith(THEIRS.email));
  });

  it("is told by a page that was closed then, until it is answered", async () => {
    answer = () => ({ result: THEIRS });
    await tab();
    expect(notice()).toContain(opensWith(THEIRS.email));
    await close("tab");
    await tab();
    expect(notice()).toContain(opensWith(THEIRS.email));
    await click(L("ui.myEmail.itWasMe"));
    expect(notice()).toBe("");
    await close("tab");
    await tab();
    expect(notice()).toBe("");
  });

  it("is told after one made here", async () => {
    await waitingForCode();
    await typeCode();
    await answers("confirmMyEmail", done);
    await news();
    await answers("myEmail", { result: THEIRS });
    expect(notice()).toContain(opensWith(THEIRS.email));
  });

  it("is told when it is read before the answer to an older one made here", async () => {
    await waitingForCode();
    await news();
    await typeCode();
    await answers("myEmail", { result: THEIRS });
    await answers("confirmMyEmail", done);
    await here();
    expect(notice()).toContain(opensWith(THEIRS.email));
  });

  it("is told by a server whose clock went back, or came from a backup", async () => {
    kept.set(SEEN, "99");
    await tab();
    await answers("myEmail", { result: THEIRS });
    expect(notice()).toContain(opensWith(THEIRS.email));
  });

  it.each([
    ["to another address", LOST, { ...THEIRS, confirmedAt: 21 }],
    ["after the code was over", LOST, { ...MINE, confirmedAt: 25 }],
    ["after a wrong code", wrong, MINE],
  ])(
    "is not taken for a code typed here: %s",
    async (_name, typed, elsewhere) => {
      await waitingForCode();
      await typeCode();
      await answers("confirmMyEmail", typed);
      await news();
      await answers("myEmail", { result: elsewhere });
      expect(notice()).toContain(opensWith(elsewhere.email));
    }
  );
});

// Whoever took this device's key shares its codes with it.
describe("a change made with this device's key somewhere else", () => {
  it.each([
    ["the code used up", { result: { status: "gone" } }],
    ["the answer lost", LOST],
  ])("is told to who typed a code in its form: %s", async (_name, typed) => {
    await here();
    await answers("myEmail", { result: PENDING });
    // Nothing came, so it is sent again from there.
    await seconds(1);
    await click(L("shared.signIn.resend"));
    await answers("askMyEmail", { result: CODE });
    await answers("myEmail", { result: PENDING });
    await typeCode();
    await answers("confirmMyEmail", typed);
    await news();
    await answers("myEmail", { result: MINE });
    expect(notice()).toContain(opensWith(MINE.email));
  });
});

describe("an address that no longer counts", () => {
  it("leaves with its notice once mine is confirmed", async () => {
    await waitingForCode();
    await news();
    await answers("myEmail", { result: { ...PENDING, ...THEIRS } });
    expect(notice()).toContain(opensWith(THEIRS.email));
    await typeCode();
    await answers("confirmMyEmail", {
      result: { ...MINE, confirmedAt: 40, status: "done" },
    });
    await news();
    expect(notice()).toBe("");
  });

  it("answered while the next one is read, still leaves that one to be told", async () => {
    await tab();
    await answers("myEmail", { result: THEIRS });
    await news();
    await click(L("ui.myEmail.itWasMe"));
    expect(notice()).toBe("");
    const newer = { confirmedAt: 50, email: "ultimo@exemplo.com" };
    await answers("myEmail", { result: newer });
    expect(notice()).toContain(opensWith(newer.email));
  });

  it("is not shown when mine came after it", async () => {
    await waitingForCode();
    // Theirs first, its read still on its way when mine is confirmed.
    await news();
    await typeCode();
    await answers("confirmMyEmail", {
      result: { ...MINE, confirmedAt: 40, status: "done" },
    });
    await answers("myEmail", { result: THEIRS });
    expect(notice()).toBe("");
  });

  it("leaves the notice up, without it, until the newer one is read", async () => {
    await tab();
    await answers("myEmail", { result: THEIRS });
    expect(notice()).toContain(opensWith(THEIRS.email));
    await news();
    expect(notice()).not.toContain(THEIRS.email);
    expect(notice()).toContain(L("ui.myEmail.changedUnread"));
    expect(notice()).toContain(L("ui.myEmail.changedHelp"));
    const newer = { confirmedAt: 50, email: "ultimo@exemplo.com" };
    await answers("myEmail", { result: newer });
    expect(notice()).toContain(opensWith(newer.email));
  });
});
