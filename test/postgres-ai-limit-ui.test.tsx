// The month's limit on AI use, on the page (docs/postgres-reports.md#monthly-limit):
// what Usage says of it, what its field accepts and asks of the server, and
// what the team's history says of a change. Nothing changes on the page before
// the server's news. The real store and components over a server of the test's
// own.
import { parseHTML } from "linkedom";
import { act } from "react";
import type { ReactNode } from "react";
import type { Root } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";

import { postgresSnapshot } from "../src/server/postgres-chat";
import { LEAST_ROOM, MAX_AI_LIMIT } from "../src/shared/ai-limit";
import { L } from "../src/shared/lang";
import type { CoreEvent, Method, Params, Result } from "../src/shared/rpc";
import type { UsageReport } from "../src/shared/types";

const noop = (): void => {};
const { document, window } = parseHTML(
  '<html><body><div id="root"></div></body></html>'
);
Object.assign(document, { oninput: null });
Object.assign(window, { tucano: { onNavigate() {}, viewing() {} } });
Object.assign(globalThis, {
  HTMLElement: window.HTMLElement,
  IS_REACT_ACT_ENVIRONMENT: true,
  Node: window.Node,
  document,
  localStorage: { getItem: () => null, removeItem() {}, setItem() {} },
  matchMedia: () => ({
    addEventListener() {},
    matches: false,
    removeEventListener() {},
  }),
  window,
});

// The server, as the page reaches it: what each method answers, and every call.
type Answers = {
  [M in Method]?: () => Result<M>;
};
let answers: Answers = {};
const calls: [Method, unknown][] = [];
async function fakeCall<M extends Method>(
  method: M,
  ...[p]: Params<M> extends undefined ? [] : [Params<M>]
): Promise<Result<M>> {
  calls.push([method, p]);
  const answer: Answers[M] = answers[method];
  if (answer === undefined) {
    throw new Error(`Nothing answers ${method}`);
  }
  return await Promise.resolve(answer());
}
let emit: (event: CoreEvent) => void = noop;
vi.mock(import("../src/renderer/src/rpc"), () => ({
  call: fakeCall,
  connect: async (apply: typeof emit) => {
    emit = apply;
    await Promise.resolve();
  },
  disconnect() {},
}));

const { createRoot } = await import("react-dom/client");
const { UsagePage } = await import("../src/renderer/src/components/Usage");
const { TeamHistory } =
  await import("../src/renderer/src/components/TeamHistory");
const { setServed } = await import("../src/renderer/src/served");
const store = await import("../src/renderer/src/store");

const report: UsageReport = {
  apiUsd: 0,
  avgMs: 0,
  days: [{}],
  daysInMonth: 31,
  models: [],
  monthStart: 0,
  replies: 0,
  total: 0,
  who: [],
};
let limit: UsageReport["limit"];
let root: Root;
beforeEach(() => {
  const mount = document.querySelector("#root");
  if (mount === null) {
    throw new Error("No page");
  }
  root = createRoot(mount);
});
afterEach(async () => {
  await act(async () => {
    root.unmount();
    await Promise.resolve();
  });
  setServed({});
});

async function show(page: ReactNode, more: Answers = {}): Promise<void> {
  const snapshot = postgresSnapshot(
    {
      agents: [],
      boardReplies: [],
      conversations: [],
      former: [],
      managesAgents: false,
      messages: [],
      pendingDms: [],
      people: [{ about: "", id: "me", name: "Ana", role: "admin" }],
      you: "me",
    },
    {
      agents: { manage: false, service: "available" },
      installation: "Team",
      methods: ["activity", "setAiLimit", "usage"],
      name: "Ana",
      prefs: { language: "en" },
    }
  );
  calls.length = 0;
  answers = {
    setAiLimit: noop,
    snapshot: () => snapshot,
    usage: () => ({ ...report, ...(limit === undefined ? {} : { limit }) }),
    ...more,
  };
  await store.start();
  await act(async () => {
    root.render(page);
    await Promise.resolve();
  });
}
const news = async (now: UsageReport["limit"]): Promise<void> => {
  limit = now;
  await act(async () => {
    emit({ type: "ai" });
    await Promise.resolve();
  });
};
const card = (): Element | null => document.querySelector(".usage-limit");
const said = (): string => card()?.textContent ?? "";
const field = (): HTMLInputElement => {
  const input = document.querySelector<HTMLInputElement>(".usage-limit input");
  if (input === null) {
    throw new Error("No field");
  }
  return input;
};
const button = (key: string): HTMLButtonElement | undefined =>
  [...document.querySelectorAll<HTMLButtonElement>(".usage-limit button")].find(
    (b) => b.textContent.trim() === L(key)
  );
const write = async (value: string): Promise<void> => {
  await act(async () => {
    const input = field();
    // Past the setter React puts on the field, as typing goes.
    Object.getOwnPropertyDescriptor(
      window.HTMLInputElement.prototype,
      "value"
    )?.set?.call(input, value);
    input.dispatchEvent(new window.Event("input", { bubbles: true }));
    await Promise.resolve();
  });
};
const send = async (event: string, el?: Element | null): Promise<void> => {
  await act(async () => {
    if (el === null || el === undefined) {
      throw new Error("Nothing there");
    }
    el.dispatchEvent(new window.Event(event, { bubbles: true }));
    await Promise.resolve();
  });
};
const submit = async (): Promise<void> => {
  await send("submit", document.querySelector(".usage-limit form"));
};
const alarm = (): string | undefined =>
  document.querySelector("[role=alert]")?.textContent;
const asked = () => calls.filter(([m]) => m === "setAiLimit");

test("without a limit it shows what was used and offers one", async () => {
  limit = { held: 0, limit: null, used: 1234 };
  await show(<UsagePage />);
  expect(said()).toContain(L("ui.aiLimit.usedNoLimit"));
  expect(document.querySelector(".usage-limit [role=progressbar]")).toBeNull();
  expect(button("ui.aiLimit.remove")).toBeUndefined();
  expect(button("ui.aiLimit.save")?.disabled).toBeTruthy();
  expect(field().value).toBe("");

  await write("5000000");
  expect(button("ui.aiLimit.save")?.disabled).toBeFalsy();
  await submit();
  expect(asked()).toStrictEqual([["setAiLimit", { tokens: 5_000_000 }]]);
  // The server's word, not the page's.
  expect(said()).toContain(L("ui.aiLimit.usedNoLimit"));
  await news({ held: 0, limit: 5_000_000, used: 1234 });
  expect(said()).not.toContain(L("ui.aiLimit.usedNoLimit"));
  expect(button("ui.aiLimit.save")?.disabled).toBeTruthy();
  expect(button("ui.aiLimit.remove")).toBeDefined();
});

test.each([700_000, null])(
  "with a limit of %s it says how much is only set aside, when some is",
  async (of) => {
    limit = { held: 0, limit: of, used: 500_000 };
    await show(<UsagePage />);
    expect(document.querySelector(".usage-limit__held")).toBeNull();
    await news({ held: 420_000, limit: of, used: 500_000 });
    expect(said()).toContain(L("ui.aiLimit.held", { held: "420k" }));
  }
);

test("a server that says nothing of a limit has no such card", async () => {
  limit = undefined;
  await show(<UsagePage />);
  expect(card()).toBeNull();
});

test.each([
  ["0", true],
  [String(MAX_AI_LIMIT), true],
  ["", false],
  ["  ", false],
  ["-1", false],
  ["1.5", false],
  [String(MAX_AI_LIMIT + 1), false],
  ["much", false],
  // As it already is.
  ["700", false],
])("the field with %j can be saved: %s", async (value, able) => {
  limit = { held: 0, limit: 700, used: 0 };
  await show(<UsagePage />);
  await write(value);
  expect(button("ui.aiLimit.save")?.disabled).toBe(!able);
  await submit();
  expect(asked()).toHaveLength(able ? 1 : 0);
});

test.each([
  [0, LEAST_ROOM, 0, false],
  // Some left, and no call fits in it: never 100%.
  [1, LEAST_ROOM, 0, true],
  [1_000_000 - LEAST_ROOM, 1_000_000, 99, false],
  [999_999, 1_000_000, 99, true],
  [1000, 1000, 100, true],
  [1200, 1000, 100, true],
  // Nothing may be used, and nothing was.
  [0, 0, 100, true],
])(
  "with %d of %d used it says %d%%, no room left: %s",
  async (used, of, percent, full) => {
    limit = { held: 0, limit: of, used };
    await show(<UsagePage />);
    const meter = document.querySelector(".usage-limit [role=progressbar]");
    expect(meter?.getAttribute("aria-valuenow")).toBe(String(percent));
    expect(said().includes(L("ui.aiLimit.reached"))).toBe(full);
    expect(card()?.querySelector(".is-danger") !== null).toBe(full);
  }
);

test("it is taken away only when the server says so, and says what went wrong", async () => {
  limit = { held: 0, limit: 700, used: 0 };
  await show(<UsagePage />, {
    setAiLimit: () => {
      throw new Error("Not today");
    },
  });
  await send("click", button("ui.aiLimit.remove"));
  expect(asked()).toStrictEqual([["setAiLimit", { tokens: null }]]);
  expect(store.getState().toasts.map((t) => t.text)).toStrictEqual([
    "Not today",
  ]);
  expect(button("ui.aiLimit.remove")?.disabled).toBeFalsy();
  await news({ held: 0, limit: null, used: 0 });
  expect(button("ui.aiLimit.remove")).toBeUndefined();
  expect(field().value).toBe("");
});

test("numbers that can't be read again stay, with what was typed", async () => {
  limit = { held: 0, limit: 700_000, used: 0 };
  await show(<UsagePage />);
  await write("900000");
  const { usage } = answers;
  answers.usage = () => {
    throw new Error("Not now");
  };
  await news({ held: 0, limit: 700_000, used: 5 });
  expect(alarm()).toBe(L("ui.peopleRoles.couldntLoad"));
  expect(field().value).toBe("900000");
  expect(said()).toContain(L("ui.aiLimit.left", { left: "700k", percent: 0 }));
  Object.assign(answers, { usage });
  await news({ held: 0, limit: 700_000, used: 700_000 });
  expect(alarm()).toBeUndefined();
  expect(field().value).toBe("900000");
  expect(said()).toContain(L("ui.aiLimit.reached"));
});

const entry = (id: string, detail: Record<string, number>) => ({
  at: 1,
  detail,
  id,
  kind: "ai.limit",
  personId: "me",
  target: "ai",
});

test("the team's history says what it was and what it is", async () => {
  await show(<TeamHistory owner people={[]} suspended={[]} />, {
    activity: () => [
      entry("d", { was: 500 }),
      entry("c", { tokens: 500, was: 0 }),
      entry("b", { tokens: 0, was: 700 }),
      entry("a", { tokens: 700 }),
    ],
  });
  const rows = [...document.querySelectorAll("[role=listitem]")].map(
    (r) => r.textContent
  );
  expect(rows).toHaveLength(4);
  expect(rows[0]).toContain(L("ui.teamHistory.removedAiLimit"));
  // Zero is a limit like any other: it was there, and it stopped every call.
  expect(rows[1]).toContain(
    L("ui.teamHistory.changedAiLimit", { limit: "500", was: "0" })
  );
  expect(rows[2]).toContain(
    L("ui.teamHistory.changedAiLimit", { limit: "0", was: "700" })
  );
  expect(rows[3]).toContain(L("ui.teamHistory.setAiLimit", { limit: "700" }));
});
