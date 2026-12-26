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
import { inLang, L, locale } from "../src/shared/lang";
import type { MyEmail } from "../src/shared/sign-in-email";

// Two tabs of one browser: they share what it keeps, and nothing else.
const { document, window } = parseHTML(
  '<!doctype html><html><body><div id="here"></div><div id="tab"></div></body></html>'
);
const kept = new Map<string, string>();
let full = false;
const storage = {
  getItem: (key: string) => kept.get(key) ?? null,
  removeItem: (key: string) => kept.delete(key),
  setItem: (key: string, value: string): void => {
    if (full) {
      throw new Error("full");
    }
    kept.set(key, value);
  },
};
Object.assign(globalThis, {
  document,
  HTMLElement: window.HTMLElement,
  IS_REACT_ACT_ENVIRONMENT: true,
  // Its own keys are what it keeps, as a browser's are.
  localStorage: new Proxy(storage, {
    getOwnPropertyDescriptor: (_storage, key) => ({
      configurable: true,
      enumerable: true,
      value: kept.get(String(key)),
    }),
    ownKeys: () => [...kept.keys()],
  }),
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
let { MyEmailNotice, MyEmailRow } =
  await import("../src/renderer/src/components/MyEmail");
let { connect } = await import("../src/renderer/src/rpc");
let { closeWithAccess } = await import("../src/renderer/src/signed-out");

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
// This device is signed out, whatever is on the page: how many times it closed.
const signsOut = async (): Promise<number> => {
  const unmount = vi.fn<() => void>(() => {
    roots.here?.unmount();
    roots.tab?.unmount();
  });
  closeWithAccess({ unmount });
  await act(async () => {
    window.dispatchEvent(new window.Event("tucano:signed-out"));
    await Promise.resolve();
  });
  roots = {};
  return unmount.mock.calls.length;
};
// Signing in again opens another page: only what the browser kept is left.
const nextPage = async (): Promise<void> => {
  vi.resetModules();
  ({ MyEmailNotice, MyEmailRow } =
    await import("../src/renderer/src/components/MyEmail"));
  ({ connect } = await import("../src/renderer/src/rpc"));
  ({ closeWithAccess } = await import("../src/renderer/src/signed-out"));
  held = [];
  await connect(vi.fn<() => void>());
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
// A page opened, or told the news, that finds this in this sign-in.
const opens = async (mine: MyEmail, signedInAt: number): Promise<void> => {
  answer = () => ({ result: { ...mine, signedInAt } });
  await close("tab");
  await tab();
};
const reads = async (mine: MyEmail, signedInAt: number): Promise<void> => {
  answer = () => ({ result: { ...mine, signedInAt } });
  await news();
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
// linkedom's fields don't reach React's onChange: its own handler, as typing
// calls it, and what it has in the field.
const field = (): { onChange: (event: unknown) => void; value: string } => {
  const drawn = document.querySelector("#here input") ?? {};
  const key = Object.keys(drawn).find((k) => k.startsWith("__reactProps"));
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- React's own props
  return Reflect.get(drawn, key ?? "") as ReturnType<typeof field>;
};
const type = async (value: string): Promise<void> => {
  await act(async () => {
    field().onChange({ target: { value } });
    await Promise.resolve();
  });
};
const submit = async (value: string): Promise<void> => {
  await type(value);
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
  full = false;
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

  it("is told nothing when the storage is too full for the mark", async () => {
    await waitingForCode();
    await typeCode();
    full = true;
    await answers("confirmMyEmail", done);
    await news();
    await answers("myEmail", { result: MINE });
    await here();
    await tab();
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

// Signing out leaves the marks the browser kept: `signedInAt` is all that says it
// is another sign-in (docs/adr/0013: who signed in after the change is not told).
describe("a browser that signed in again", () => {
  it("is told nothing of a change made before it, and of any made after", async () => {
    await opens(OLD, 5);
    await opens(THEIRS, 35);
    expect(notice()).toBe("");
    await reads({ confirmedAt: 50, email: "ultimo@exemplo.com" }, 35);
    expect(notice()).toContain(opensWith("ultimo@exemplo.com"));
  });

  it.each(["open", "closed"])(
    "is told when it was signed in at the time, with the page %s",
    async (page) => {
      await opens(OLD, 5);
      await opens(OLD, 15);
      await (page === "open" ? reads : opens)(THEIRS, 15);
      expect(notice()).toContain(opensWith(THEIRS.email));
      // Until it is answered, also when it opens again.
      await opens(THEIRS, 15);
      expect(notice()).toContain(opensWith(THEIRS.email));
      await click(L("ui.myEmail.itWasMe"));
      await opens(THEIRS, 15);
      expect(notice()).toBe("");
    }
  );

  it.each([
    ["the same address", OLD],
    ["the new one", MINE],
  ])(
    "is told of a later change by a server whose clock went back, once it saw %s",
    async (_name, first) => {
      await opens(OLD, 5);
      await opens(first, 35);
      expect(notice()).toBe("");
      await reads(THEIRS, 35);
      expect(notice()).toContain(opensWith(THEIRS.email));
    }
  );

  it.each(["knew the last address", "never saw one"])(
    "is told of a change made before it first looks, when it %s",
    async (browser) => {
      await opens(OLD, 5);
      if (browser === "never saw one") {
        kept.clear();
      }
      await opens(THEIRS, 25);
      expect(notice()).toContain(opensWith(THEIRS.email));
      // Not answered, and changed again once the clock went back.
      await reads(MINE, 25);
      expect(notice()).toContain(opensWith(MINE.email));
      // Nor is signing in again an answer.
      await opens(MINE, 60);
      expect(notice()).toContain(opensWith(MINE.email));
      await click(L("ui.myEmail.itWasMe"));
      await opens(MINE, 60);
      expect(notice()).toBe("");
      await opens(THEIRS, 70);
      expect(notice()).toBe("");
    }
  );

  it("is told of that too with a page of the last sign-in still open", async () => {
    await opens(OLD, 35);
    // A one-time link opens another without closing the page there was.
    await opens(OLD, 5);
    await opens(THEIRS, 35);
    expect(notice()).toContain(opensWith(THEIRS.email));
  });

  it("still opens when its storage is full", async () => {
    await opens(OLD, 5);
    full = true;
    await opens(THEIRS, 35);
    expect(notice()).toBe("");
    await opens(THEIRS, 15);
    expect(notice()).toContain(opensWith(THEIRS.email));
  });

  it("is told nothing of the address it knew, if the clock went back before", async () => {
    await opens(OLD, 5);
    await opens(OLD, 8);
    expect(notice()).toBe("");
  });

  it("is told when its mark doesn't say of which sign-in it is, until answered", async () => {
    // Kept by the version before.
    await opens(THEIRS, 35);
    expect(notice()).toContain(opensWith(THEIRS.email));
    await click(L("ui.myEmail.itWasMe"));
    expect(notice()).toBe("");
    await opens({ confirmedAt: 50, email: "ultimo@exemplo.com" }, 60);
    expect(notice()).toBe("");
  });

  it("keeps what was changed here over a read that left before it", async () => {
    await opens(OLD, 5);
    await close("tab");
    answer = () => null;
    const again = { ...PENDING, signedInAt: 15 };
    await here();
    // The page has it to show, and the notice over it not yet.
    const [late, form] = held;
    held = [form!];
    await answers("myEmail", { result: again });
    await typeCode();
    await answers("confirmMyEmail", done);
    held = [late!];
    await answers("myEmail", { result: again });
    expect(notice()).toBe("");
    await reads(MINE, 15);
    expect(notice()).toBe("");
  });
});

describe("a browser signed out before the code counted", () => {
  const LOOKED = `${SEEN}.signedIn`;
  const ASKED = `${SEEN}.asked`;
  // The one that heard it keeps nothing more.
  afterEach(nextPage);

  it("keeps the address of no one, and the marks", async () => {
    const marks = { [LOOKED]: "5", [SEEN]: "10", "popos.myEmail.bia": "7" };
    kept.set(LOOKED, "5");
    kept.set("popos.myEmail.bia", "7");
    kept.set("popos.myEmail.bia.asked", "0 bia@exemplo.com");
    await waitingForCode();
    expect(kept.get(ASKED)).toBe(`0 ${MINE.email}`);
    await signsOut();
    expect(Object.fromEntries(kept)).toStrictEqual(marks);
  });

  it("keeps none from an answer that comes after it", async () => {
    await here();
    await answers("myEmail", { result: OLD });
    await click(L("ui.myEmail.change"));
    await submit(MINE.email);
    await signsOut();
    await answers("askMyEmail", { result: CODE });
    expect(Object.fromEntries(kept)).toStrictEqual({ [SEEN]: "10" });
  });

  it("nor from the answer to a code", async () => {
    await waitingForCode();
    await typeCode();
    expect(kept.get(ASKED)).toBe(`25 ${MINE.email}`);
    await signsOut();
    await answers("confirmMyEmail", wrong);
    expect(Object.fromEntries(kept)).toStrictEqual({ [SEEN]: "10" });
  });

  it("closes the page too where the storage is off", async () => {
    const { localStorage } = globalThis;
    await here();
    const off = {
      configurable: true,
      get: (): never => {
        throw new Error("off");
      },
    };
    Object.defineProperty(globalThis, "localStorage", off);
    try {
      await expect(signsOut()).resolves.toBe(1);
    } finally {
      Object.defineProperty(globalThis, "localStorage", {
        configurable: true,
        value: localStorage,
        writable: true,
      });
    }
  });

  // The address was all that said the change was made here.
  const signsInAgain = async (): Promise<void> => {
    await waitingForCode();
    await typeCode();
    await answers("confirmMyEmail", LOST);
    await signsOut();
    await nextPage();
    await opens(MINE, 22);
  };

  it("is told nothing when the network lost the answer, and of the next one elsewhere", async () => {
    kept.set(LOOKED, "5");
    await signsInAgain();
    expect(notice()).toBe("");
    await reads(THEIRS, 22);
    expect(notice()).toContain(opensWith(THEIRS.email));
  });

  it("is told once of its own when its mark doesn't say of which sign-in it is", async () => {
    // Kept by the version before.
    await signsInAgain();
    expect(notice()).toContain(opensWith(MINE.email));
    await click(L("ui.myEmail.itWasMe"));
    await opens(MINE, 22);
    expect(notice()).toBe("");
    await reads(THEIRS, 22);
    expect(notice()).toContain(opensWith(THEIRS.email));
  });

  it("is still told of the change it was being told of", async () => {
    await waitingForCode();
    await news();
    await answers("myEmail", { result: { ...PENDING, ...THEIRS } });
    expect(notice()).toContain(opensWith(THEIRS.email));
    await signsOut();
    await nextPage();
    await opens(THEIRS, 35);
    expect(notice()).toContain(opensWith(THEIRS.email));
  });
});

const alert = (): string =>
  document.querySelector("#here [role=alert]")?.textContent ?? "";
const row = (): string =>
  document.querySelector("#here .my-email")?.textContent ?? "";
// What the field for the code says of it.
const label = (): string =>
  document.querySelector("#here .field__label")?.textContent ?? "";
// Only the read that left first, or all of them but that one.
const answersFirst = async (found: object): Promise<void> => {
  const [first, ...later] = held;
  held = [first!];
  await answers("myEmail", found);
  held = later;
};
const answersLater = async (found: object): Promise<void> => {
  const [first, ...later] = held;
  held = later;
  await answers("myEmail", found);
  held = [first!];
};
const losesRead = async (): Promise<void> => {
  await answers("myEmail", LOST);
};
const finds = async (mine: MyEmail): Promise<void> => {
  await answers("myEmail", { result: mine });
};
const confirms = async (): Promise<void> => {
  await typeCode();
  await answers("confirmMyEmail", done);
};
// How the page says that this address is mine.
const have = ({ confirmedAt = 0, email = "" }: MyEmail): string => {
  const date = new Date(confirmedAt).toLocaleDateString(locale());
  return L("ui.myEmail.have", { date, email });
};

// The server says that the message didn't go while the page still reads the
// address for having asked for the code: whichever read began last counts.
describe("a code that could not be sent", () => {
  const UNSENT: MyEmail = { ...OLD, pending: { ...CODE, unsent: true } };
  const unsent = L("ui.myEmail.unsent", { email: MINE.email });
  const sent = L("ui.myEmail.sent", { email: MINE.email });
  // The code is asked for, and the read that follows it is on its way.
  const asks = async (): Promise<void> => {
    await submit(MINE.email);
    await answers("askMyEmail", { result: CODE });
    expect(held.at(-1)?.method).toBe("myEmail");
  };
  const opensForm = async (): Promise<void> => {
    await here();
    await answers("myEmail", { result: OLD });
    await click(L("ui.myEmail.change"));
  };

  it("is not said to be sent while its notice is up", async () => {
    await opensForm();
    await asks();
    await answers("myEmail", { result: UNSENT });
    expect(alert()).toBe(unsent);
    expect(label()).toBe(L("shared.signIn.code"));
    // Nor with something else said in the notice's place.
    await typeCode();
    await answers("confirmMyEmail", wrong);
    expect(alert()).toBe(L("shared.signIn.wrongCode", { left: 4 }));
    expect(label()).toBe(L("shared.signIn.code"));
    // It went the next time it was tried.
    await news();
    await answers("myEmail", { result: PENDING });
    expect(label()).toBe(sent);
  });

  // The mail server may have taken it, and only its answer was lost.
  it.each([
    ["en", "We couldn’t confirm that the code was sent to"],
    ["pt", "Não conseguimos confirmar o envio do código para"],
    ["tr", "adresine gönderildiğini doğrulayamadık"],
  ])("is said to be unconfirmed, not refused, in %s", (lang, words) => {
    const { email } = MINE;
    const said = inLang(lang, () => L("ui.myEmail.unsent", { email }));
    expect(said).toContain(words);
    expect(said).toContain(email);
  });

  // A screen reader says an alert when it comes to the page, not when it stays.
  it("is announced again for the next code, and at no other read", async () => {
    const notices = new Set<Element | null>();
    const drawnBy = async (found: MyEmail): Promise<number> => {
      await answers("myEmail", { result: found });
      expect(alert()).toBe(unsent);
      notices.add(document.querySelector("#here [role=alert]"));
      return notices.size;
    };
    await opensForm();
    await asks();
    await expect(drawnBy(UNSENT)).resolves.toBe(1);
    await news();
    await expect(drawnBy(UNSENT)).resolves.toBe(1);
    await seconds(1);
    await click(L("shared.signIn.resend"));
    await answers("askMyEmail", { result: CODE });
    const next = { ...CODE, resendAt: 2, unsent: true };
    await expect(drawnBy({ ...OLD, pending: next })).resolves.toBe(2);
    await news();
    await expect(drawnBy({ ...OLD, pending: next })).resolves.toBe(2);
  });

  it("is told by the read that began last, when it comes last", async () => {
    await opensForm();
    await asks();
    await news();
    await answersFirst({ result: PENDING });
    // What was asked for is here already, and the news still to come.
    expect(row()).toContain(sent);
    await answers("myEmail", { result: UNSENT });
    expect(alert()).toBe(unsent);
  });

  it("is told by the read that began last, when it comes first", async () => {
    await opensForm();
    await asks();
    await news();
    await answersLater({ result: UNSENT });
    expect(alert()).toBe(unsent);
    await answers("myEmail", { result: PENDING });
    expect(alert()).toBe(unsent);
  });

  it("is told once the network that lost the news lets it through", async () => {
    await opensForm();
    await asks();
    await news();
    await answersLater(LOST);
    await answers("myEmail", { result: PENDING });
    expect(alert()).toBe("");
    answer = () => ({ result: UNSENT });
    await seconds(1);
    expect(alert()).toBe(unsent);
  });

  it("is told by a read lost before it, once it is made again", async () => {
    await opensForm();
    await news();
    const before = held;
    held = [];
    await asks();
    const asked = held;
    held = before;
    answer = () => ({ result: UNSENT });
    await answers("myEmail", LOST);
    await seconds(1);
    expect(alert()).toBe(unsent);
    held = asked;
    await answers("myEmail", { result: PENDING });
    expect(alert()).toBe(unsent);
  });

  it("is told of the same code, left and asked for again at once", async () => {
    await opensForm();
    await asks();
    await answers("myEmail", { result: PENDING });
    await click(L("shared.signIn.changeEmail"));
    await asks();
    // Until the read comes, the code left is still the one known here.
    expect(row()).not.toContain(sent);
    await news();
    await answersFirst({ result: PENDING });
    expect(row()).toContain(sent);
    await answers("myEmail", { result: UNSENT });
    expect(alert()).toBe(unsent);
  });

  it("is told of that same code when the news comes first", async () => {
    await opensForm();
    await asks();
    await answers("myEmail", { result: PENDING });
    await click(L("shared.signIn.changeEmail"));
    await asks();
    await news();
    await answersLater({ result: UNSENT });
    // The code left, for all the page knows.
    expect(alert()).toBe("");
    await answers("myEmail", { result: PENDING });
    expect(alert()).toBe(unsent);
  });

  it("is over once a code counts, whatever was still being read", async () => {
    await opensForm();
    await asks();
    await answers("myEmail", { result: PENDING });
    await seconds(1);
    await click(L("shared.signIn.resend"));
    await answers("askMyEmail", { result: CODE });
    await typeCode();
    await answers("confirmMyEmail", done);
    await answers("myEmail", { result: PENDING });
    expect(row()).not.toContain(sent);
    expect(row()).toContain(MINE.email);
  });

  it("leaves it said that the news couldn't be read", async () => {
    await opensForm();
    await asks();
    await news();
    await answersLater({ error: "refused" });
    await answers("myEmail", { result: PENDING });
    expect(row()).toContain(sent);
    expect(row()).toContain(L("ui.peopleRoles.couldntLoad"));
  });

  it("is not told by a read that left before the code was asked for", async () => {
    await opensForm();
    // The one before it could not go, and this one could.
    await news();
    await asks();
    const asked = held.at(-1)!;
    const before = held.slice(0, -1);
    held = [asked];
    await answers("myEmail", { result: PENDING });
    expect(row()).toContain(sent);
    held = before;
    await answers("myEmail", { result: UNSENT });
    expect(alert()).toBe("");
    expect(row()).toContain(sent);
  });

  it("leaves what the server refused to read to be said", async () => {
    await opensForm();
    await asks();
    await answers("myEmail", { error: "refused" });
    expect(alert()).toBe("refused");
  });

  const offline = L("ui.rpc.noConfirmation");
  const confirm = L("ui.myEmail.confirm");
  const over = { result: { status: "gone" } };
  // Another code is asked for in the form of the first.
  const asksAgain = async (): Promise<void> => {
    await seconds(1);
    await click(L("shared.signIn.resend"));
    await answers("askMyEmail", { result: CODE });
  };

  it("is told by a newer read than the one the network lost", async () => {
    await opensForm();
    await asks();
    await losesRead();
    expect(alert()).toBe(offline);
    await news();
    expect(alert()).toBe(offline);
    await answers("myEmail", { result: UNSENT });
    expect(alert()).toBe(unsent);
    expect(row()).not.toContain(offline);
  });

  it("is still told when an older read is lost after it", async () => {
    await opensForm();
    await asks();
    await news();
    await answersLater({ result: UNSENT });
    await losesRead();
    expect(alert()).toBe(unsent);
    expect(row()).not.toContain(offline);
  });

  it("is told once the network that lost both reads lets one through", async () => {
    await opensForm();
    await asks();
    await news();
    await losesRead();
    expect(alert()).toBe(offline);
    answer = () => ({ result: UNSENT });
    await seconds(1);
    expect(alert()).toBe(unsent);
  });

  it("is told by the read of the last one asked for, the first one lost", async () => {
    await opensForm();
    await asks();
    await answers("myEmail", { result: PENDING });
    await asksAgain();
    await asksAgain();
    await answersFirst(LOST);
    expect(alert()).toBe(offline);
    await answers("myEmail", { result: UNSENT });
    expect(alert()).toBe(unsent);
  });

  it("leaves the network's words when the first one is lost last", async () => {
    await opensForm();
    await asks();
    await news();
    await answersLater({ result: UNSENT });
    await asksAgain();
    await answersLater(LOST);
    expect(alert()).toBe(offline);
    // What is here is of the code before, not of the one just asked for.
    await losesRead();
    expect(alert()).toBe(offline);
    await news();
    await answers("myEmail", { result: UNSENT });
    expect(alert()).toBe(unsent);
  });

  it("leaves the network's words over a read that left before", async () => {
    await opensForm();
    await news();
    const before = held;
    held = [];
    await asks();
    await losesRead();
    held = before;
    await answers("myEmail", { result: PENDING });
    expect(alert()).toBe(offline);
  });

  it("is told of the same code, left and asked for again, its read lost", async () => {
    await opensForm();
    await asks();
    await answers("myEmail", { result: PENDING });
    await click(L("shared.signIn.changeEmail"));
    await asks();
    await losesRead();
    // Until a newer one comes, the code left is still the one known here.
    expect(row()).not.toContain(confirm);
    await news();
    await answers("myEmail", { result: UNSENT });
    expect(alert()).toBe(unsent);
    expect(row()).toContain(confirm);
    // And it is the code of the form from here on, also when typed wrong.
    await typeCode();
    await answers("confirmMyEmail", wrong);
    expect(alert()).toBe(L("shared.signIn.wrongCode", { left: 4 }));
    expect(row()).toContain(confirm);
  });

  it("brings that code back also when it was asked for once more in vain", async () => {
    await opensForm();
    await asks();
    await answers("myEmail", { result: PENDING });
    await click(L("shared.signIn.changeEmail"));
    await asks();
    await losesRead();
    await submit(MINE.email);
    await answers("askMyEmail", { error: "refused" });
    await news();
    await answers("myEmail", { result: PENDING });
    expect(row()).toContain(confirm);
    expect(alert()).toBe("refused");
  });

  it("is told of that same code when the news came before the loss", async () => {
    await opensForm();
    await asks();
    await answers("myEmail", { result: PENDING });
    await click(L("shared.signIn.changeEmail"));
    await asks();
    await news();
    await answersLater({ result: UNSENT });
    await losesRead();
    expect(alert()).toBe(unsent);
    expect(row()).toContain(confirm);
  });

  const says = (): object => ({
    alert: alert(),
    form: row().includes(confirm),
    offline: row().includes(offline),
  });

  // What the code typed was answered stays until something else is done.
  describe.each([
    ["a wrong code", wrong, L("shared.signIn.wrongCode", { left: 4 })],
    ["a code that is over", over, L("ui.myEmail.askAgain")],
  ])("leaves %s to be said", (_name, found, words) => {
    const types = async (): Promise<void> => {
      await typeCode();
      await answers("confirmMyEmail", found);
    };
    const stays = { alert: words, form: found === wrong, offline: false };

    it("by a newer read", async () => {
      await opensForm();
      await asks();
      await answers("myEmail", { result: PENDING });
      await types();
      await news();
      await answers("myEmail", { result: UNSENT });
      expect(says()).toStrictEqual(stays);
    });

    it("by a read lost after it, a newer one here already", async () => {
      await opensForm();
      await asks();
      await news();
      await answersLater({ result: PENDING });
      await types();
      await losesRead();
      expect(says()).toStrictEqual(stays);
    });

    it("by a read lost after it, and by the newer one that follows", async () => {
      await opensForm();
      await asks();
      await answers("myEmail", { result: PENDING });
      await asksAgain();
      await types();
      await losesRead();
      expect(says()).toStrictEqual(stays);
      await news();
      await answers("myEmail", { result: UNSENT });
      expect(says()).toStrictEqual(stays);
    });
  });

  it.each([
    ["not to send it", { error: "refused" }, "refused"],
    [
      "to send another so soon",
      { result: { retryAt: 0 } },
      L("shared.signIn.limited", { minutes: 1 }),
    ],
  ])("leaves the server's word %s over a newer read", async (...refused) => {
    const [, found, words] = refused;
    await opensForm();
    await submit(MINE.email);
    await answers("askMyEmail", found);
    await news();
    await answers("myEmail", { result: UNSENT });
    expect(alert()).toBe(words);
  });

  it("leaves a refused read to be said over a newer one", async () => {
    await opensForm();
    await asks();
    await answers("myEmail", { error: "refused" });
    await news();
    await answers("myEmail", { result: UNSENT });
    expect(alert()).toBe("refused");
  });

  it("says no more of the lost read once something else is done", async () => {
    await opensForm();
    await asks();
    await answers("myEmail", { result: PENDING });
    await asksAgain();
    await losesRead();
    expect(alert()).toBe(offline);
    await typeCode();
    expect(alert()).toBe("");
    await answers("confirmMyEmail", wrong);
    await asksAgain();
    await losesRead();
    expect(alert()).toBe(offline);
    await click(L("shared.signIn.changeEmail"));
    expect(alert()).toBe("");
    // The code left after it stays so.
    await news();
    await answers("myEmail", { result: UNSENT });
    expect(row()).not.toContain(confirm);
  });

  // What the page says, the address it has as mine, and what may be done there:
  // change that one, type the code, or send what is typed as another.
  const page = (): object => {
    const text = row();
    return {
      alert: alert(),
      change: text.includes(L("ui.myEmail.change")),
      code: text.includes(confirm),
      mine: document.querySelector("#here .key-row .small")?.textContent,
      typed: text.includes(L("shared.signIn.sendCode"))
        ? field().value
        : undefined,
    };
  };
  const losesAsk = async (): Promise<void> => {
    await opensForm();
    await submit(MINE.email);
    await answers("askMyEmail", LOST);
    expect(alert()).toBe(offline);
  };
  const losesResend = async (): Promise<void> => {
    await seconds(1);
    await click(L("shared.signIn.resend"));
    await answers("askMyEmail", LOST);
    expect(alert()).toBe(offline);
  };

  // Nothing says whether the server did it but a read that begins after that,
  // which the page makes by itself: no news comes, but where it says so.
  describe("with an answer lost", () => {
    const other = L("shared.signIn.changeEmail");
    const pendingFor = (code: Partial<typeof CODE>): MyEmail => ({
      ...OLD,
      pending: { ...CODE, unsent: false, ...code },
    });
    const NEXT = pendingFor({ resendAt: 2 });
    const askAgain = L("ui.myEmail.askAgain");
    const hasCode = async (): Promise<void> => {
      await opensForm();
      await asks();
      await finds(PENDING);
    };
    const losesConfirm = async (): Promise<void> => {
      await typeCode();
      await answers("confirmMyEmail", LOST);
      expect(alert()).toBe(offline);
    };
    const nothing = { change: false, code: false, typed: undefined };
    const isDone = { ...nothing, alert: "", change: true, mine: have(MINE) };
    const hasField = { ...nothing, alert: "", code: true, mine: have(OLD) };
    // The address asked for is still in its form, ready to be sent again.
    const keepsTyped = {
      ...nothing,
      alert: offline,
      mine: have(OLD),
      typed: MINE.email,
    };

    it("tells of the code asked for that couldn't be sent", async () => {
      await losesAsk();
      await finds(UNSENT);
      expect(page()).toStrictEqual({ ...hasField, alert: unsent });
      await confirms();
      expect(page()).toStrictEqual(isDone);
    });

    it("shows the address whose code counted", async () => {
      await hasCode();
      await losesConfirm();
      await finds(MINE);
      expect(page()).toStrictEqual(isDone);
    });

    it("leaves no form open under the address, the read of its code lost", async () => {
      await opensForm();
      await asks();
      await losesRead();
      expect(alert()).toBe(offline);
      await finds(PENDING);
      expect(page()).toStrictEqual(hasField);
      await confirms();
      expect(page()).toStrictEqual(isDone);
    });

    it("leaves no form open when the server refused that read", async () => {
      await opensForm();
      await asks();
      await answers("myEmail", { error: "refused" });
      await news();
      await finds(PENDING);
      await confirms();
      expect(page()).toStrictEqual(isDone);
    });

    it("leaves none open under the address confirmed in another tab", async () => {
      await losesAsk();
      await finds(MINE);
      expect(page()).toStrictEqual(isDone);
    });

    it("is no change made elsewhere, both answers lost", async () => {
      await losesAsk();
      await finds(PENDING);
      await losesConfirm();
      await news();
      await finds(MINE);
      expect(notice()).toBe("");
      expect(page()).toStrictEqual(isDone);
    });

    it("leaves it said, and the address typed, when no code was asked for", async () => {
      await losesAsk();
      await finds(OLD);
      expect(page()).toStrictEqual(keepsTyped);
      // It was only late.
      await news();
      await finds(PENDING);
      expect(page()).toStrictEqual(hasField);
    });

    it("leaves both when another tab asked for another address", async () => {
      await losesAsk();
      await finds(pendingFor({ email: THEIRS.email }));
      expect(page()).toStrictEqual(keepsTyped);
    });

    it("leaves both when the code is over by the time it is read", async () => {
      await opensForm();
      await asks();
      await losesRead();
      await finds(OLD);
      expect(page()).toStrictEqual(keepsTyped);
    });

    it.each([
      ["still waits", PENDING, { code: true }],
      ["is over", OLD, { change: true }],
    ])("leaves it said when the code %s", async (_name, found, has) => {
      await hasCode();
      await losesConfirm();
      await finds(found);
      const left = { ...nothing, alert: offline, mine: have(OLD), ...has };
      expect(page()).toStrictEqual(left);
    });

    // It is mine already, before and after.
    it("tells the same address again by its code alone", async () => {
      const again = pendingFor({ email: OLD.email! });
      await opensForm();
      await submit(OLD.email!);
      await answers("askMyEmail", LOST);
      await finds(OLD);
      expect(page()).toStrictEqual({ ...keepsTyped, typed: OLD.email });
      await news();
      await finds(again);
      expect(page()).toStrictEqual(hasField);
      await losesConfirm();
      await finds(again);
      expect(page()).toStrictEqual({ ...hasField, alert: offline });
      await news();
      await finds(OLD);
      expect(page()).toStrictEqual({ ...isDone, mine: have(OLD) });
    });

    it("tells another code sent again from the one before it", async () => {
      await hasCode();
      await losesResend();
      await finds(PENDING);
      expect(page()).toStrictEqual({ ...hasField, alert: offline });
      await news();
      await finds(NEXT);
      expect(page()).toStrictEqual(hasField);
    });

    it.each([
      ["one just sent is the one asked for", 60_000, hasField],
      ["one that could be sent again is not", 0, keepsTyped],
    ])("of the same code, left: %s", async (_name, wait, shows) => {
      const found = pendingFor({ resendAt: Date.now() + wait });
      await opensForm();
      await asks();
      await finds(found);
      await click(other);
      await submit(MINE.email);
      await answers("askMyEmail", LOST);
      await finds(found);
      expect(page()).toStrictEqual(shows);
    });

    // A code asked for is read while the next one is asked for, and lost: the
    // read that began before it, and the one that began after.
    const twoReads = async (): Promise<[typeof held, typeof held]> => {
      await hasCode();
      await asksAgain();
      const before = held;
      held = [];
      await losesResend();
      return [before, held];
    };

    it("says nothing by a read that began before it, when it comes first", async () => {
      const [before, after] = await twoReads();
      held = before;
      await finds(NEXT);
      expect(page()).toStrictEqual({ ...hasField, alert: offline });
      held = after;
      await finds(NEXT);
      expect(page()).toStrictEqual(hasField);
    });

    it("says nothing by a read that began before it, when it comes last", async () => {
      const [before, after] = await twoReads();
      held = after;
      await finds(NEXT);
      expect(page()).toStrictEqual(hasField);
      held = before;
      await finds(UNSENT);
      expect(page()).toStrictEqual(hasField);
    });

    it("takes no form away from who went on to another address", async () => {
      await hasCode();
      await losesResend();
      await click(other);
      await type(THEIRS.email);
      await finds(NEXT);
      const goesOn = { ...keepsTyped, alert: "", typed: THEIRS.email };
      expect(page()).toStrictEqual(goesOn);
    });

    it("shows the code of the address gone on to, the one before it over", async () => {
      await hasCode();
      await typeCode();
      await click(other);
      await submit(THEIRS.email);
      await answers("confirmMyEmail", over);
      const { email } = THEIRS;
      await answers("askMyEmail", { result: { ...CODE, email, resendAt: 2 } });
      await finds(pendingFor({ email, resendAt: 2 }));
      expect(page()).toStrictEqual({ ...hasField, alert: askAgain });
    });

    it("leaves the form open to ask again, the code over", async () => {
      await opensForm();
      await asks();
      await news();
      await answersLater({ result: PENDING });
      await typeCode();
      await answers("confirmMyEmail", over);
      await losesRead();
      const open = { ...keepsTyped, alert: askAgain, typed: "" };
      expect(page()).toStrictEqual(open);
    });

    // The code typed is over while another is asked for: whichever comes first,
    // and whether or not the answer to that one does.
    it.each([
      ["first", { result: { ...CODE, resendAt: 2 } }],
      ["first, the other lost", LOST],
      ["last", { result: { ...CODE, resendAt: 2 } }],
    ])(
      "shows the code sent again, the one typed over %s",
      async (when, got) => {
        await hasCode();
        await seconds(1);
        await typeCode();
        await click(L("shared.signIn.resend"));
        if (when !== "last") {
          await answers("confirmMyEmail", over);
        }
        await answers("askMyEmail", got);
        await finds(NEXT);
        if (when === "last") {
          await answers("confirmMyEmail", over);
        }
        const shown = { ...hasField, alert: got === LOST ? "" : askAgain };
        expect(page()).toStrictEqual(shown);
        await confirms();
        expect(page()).toStrictEqual(isDone);
      }
    );

    it("says that it was lost over the wrong code typed meanwhile", async () => {
      await hasCode();
      await seconds(1);
      await click(L("shared.signIn.resend"));
      await typeCode();
      await answers("confirmMyEmail", wrong);
      await answers("askMyEmail", LOST);
      expect(page()).toStrictEqual({ ...hasField, alert: offline });
      await finds(PENDING);
      expect(page()).toStrictEqual({ ...hasField, alert: offline });
    });

    it("says nothing of a read lost after the same address was confirmed", async () => {
      const email = OLD.email!;
      await opensForm();
      await submit(email);
      await answers("askMyEmail", { result: { ...CODE, email } });
      await finds(pendingFor({ email }));
      await seconds(1);
      await click(L("shared.signIn.resend"));
      await answers("askMyEmail", { result: { ...CODE, email } });
      await typeCode();
      await answers("confirmMyEmail", { result: { ...OLD, status: "done" } });
      await losesRead();
      expect(page()).toStrictEqual({ ...isDone, mine: have(OLD) });
    });

    it("says nothing of a read lost after another address was asked for", async () => {
      const theirs = { email: THEIRS.email, resendAt: 3 };
      await hasCode();
      await asksAgain();
      const first = held;
      held = [];
      // One more goes, and is answered: the form is free again.
      await asksAgain();
      await finds(NEXT);
      await click(other);
      await submit(THEIRS.email);
      await answers("askMyEmail", { result: { ...CODE, ...theirs } });
      await finds(pendingFor(theirs));
      held = first;
      await losesRead();
      expect(page()).toStrictEqual(hasField);
    });

    it("keeps what is typed as the code of the one before takes its place", async () => {
      await losesAsk();
      await type(THEIRS.email);
      await finds(PENDING);
      expect(page()).toStrictEqual(hasField);
      await click(other);
      const back = { ...keepsTyped, alert: "", typed: THEIRS.email };
      expect(page()).toStrictEqual(back);
      // And nothing of what was sent.
      await submit(MINE.email);
      await answers("askMyEmail", { result: CODE });
      await finds(PENDING);
      await click(other);
      expect(page()).toStrictEqual({ ...back, typed: "" });
    });

    it("is no change made elsewhere, the next address lost too", async () => {
      await hasCode();
      await losesConfirm();
      await click(other);
      await submit(THEIRS.email);
      await answers("askMyEmail", LOST);
      await news();
      await finds(MINE);
      expect(notice()).toBe("");
      const shows = { ...keepsTyped, mine: have(MINE), typed: THEIRS.email };
      expect(page()).toStrictEqual(shows);
    });

    it("leaves the server's word on what was done next", async () => {
      await losesAsk();
      await submit(MINE.email);
      await answers("askMyEmail", { error: "refused" });
      await finds(UNSENT);
      expect(page()).toStrictEqual({ ...hasField, alert: "refused" });
    });

    it("asks again only while nothing newer is on its way", async () => {
      await opensForm();
      await asks();
      await news();
      const newer = held.pop()!;
      await losesRead();
      expect(held).toHaveLength(0);
      held = [newer];
      await finds(PENDING);
      await asksAgain();
      await losesRead();
      expect(held).toHaveLength(1);
      // Lost too, it is made again as any other.
      answer = () => ({ result: UNSENT });
      await losesRead();
      expect(alert()).toBe(offline);
      await seconds(1);
      expect(alert()).toBe(unsent);
    });

    it("asks again after the server refused a newer one", async () => {
      await opensForm();
      await asks();
      await news();
      await answersLater({ error: "refused" });
      await losesRead();
      await finds(PENDING);
      expect(page()).toStrictEqual(hasField);
    });
  });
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

  it("is told to who sent the code again from its form, both answers lost", async () => {
    await here();
    await answers("myEmail", { result: PENDING });
    await seconds(1);
    await click(L("shared.signIn.resend"));
    await answers("askMyEmail", LOST);
    await answers("myEmail", { result: PENDING });
    await typeCode();
    await answers("confirmMyEmail", LOST);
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
