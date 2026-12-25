// "Seus aparelhos" in the Leve, when the list doesn't come: it is asked for
// again by itself, and "Você está só neste aparelho" is only said of a list that
// was read. Whoever comes to sign out a lost phone must not be told there is
// none.
import { parseHTML } from "linkedom";
import { act } from "react";
import type { ReactNode } from "react";
import type { Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { NoAnswer, Refused } from "../src/renderer/src/rpc-errors";
import type { State } from "../src/renderer/src/store";
import { L } from "../src/shared/lang";
import type { Method, Params, Result } from "../src/shared/rpc";
import type { Device, Person } from "../src/shared/types";

const { document, window } = parseHTML(
  '<!doctype html><html><body><div id="root"></div></body></html>'
);
Object.assign(globalThis, {
  document,
  HTMLElement: window.HTMLElement,
  IS_REACT_ACT_ENVIRONMENT: true,
  matchMedia: () => ({
    addEventListener: vi.fn<() => void>(),
    matches: false,
    removeEventListener: vi.fn<() => void>(),
  }),
  Node: window.Node,
  window,
});
Object.assign(document, { oninput: null });

const people: Person[] = [
  { about: "", id: "ana", name: "Ana", role: "member" },
  { about: "", id: "bia", name: "Bia", role: "owner" },
];
vi.mock(import("../src/renderer/src/store"), async (original) => {
  const real = await original<typeof import("../src/renderer/src/store")>();
  return {
    ...real,
    useStore: <T,>(select: (s: State) => T): T =>
      select({ ...real.getState(), people, ready: true, you: "ana" }),
  };
});

const HERE: Device = {
  createdAt: 1,
  current: true,
  id: "here",
  label: "Notebook",
};
const PHONE: Device = { createdAt: 1, id: "phone", label: "Telefone antigo" };
const TABLET: Device = { createdAt: 1, id: "tablet", label: "Tablet" };

// What the read of the devices finds.
let list: () => Device[];
// What comes back of taking one out.
let take: () => void;
const lost = (): never => {
  throw new NoAnswer("lost");
};
const asked: string[] = [];
type Answers = { [M in Method]?: () => Result<M> };
const answers: Answers = {
  myDevices: () => list(),
  removeDevice: () => {
    take();
  },
  vaultLogins: () => [],
};
async function fakeCall<M extends Method>(
  method: M,
  ..._params: Params<M> extends undefined ? [] : [Params<M>]
): Promise<Result<M>> {
  asked.push(method);
  const answer: Answers[M] = answers[method];
  if (answer === undefined) {
    throw new Error(`nothing answers ${method}`);
  }
  return await Promise.resolve(answer());
}
vi.mock(import("../src/renderer/src/rpc"), async (original) => ({
  ...(await original()),
  call: fakeCall,
}));

const { createRoot } = await import("react-dom/client");
const { LeveSettings } =
  await import("../src/renderer/src/components/leve/LeveSettings");

let root: Root;
const seconds = async (n: number): Promise<void> => {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(n * 1000);
  });
};
const show = async (node: ReactNode): Promise<void> => {
  await act(async () => {
    root.render(node);
    await Promise.resolve();
  });
  await seconds(0);
};
const click = async (button: Element | undefined): Promise<void> => {
  if (button === undefined) {
    throw new Error("no such button");
  }
  await act(async () => {
    button.dispatchEvent(new window.Event("click", { bubbles: true }));
    await Promise.resolve();
  });
  await seconds(0);
};
const reads = (): number => asked.filter((m) => m === "myDevices").length;
const sheet = (): string =>
  document.querySelector('[role="dialog"]')?.textContent ?? "";
const says = (key: Parameters<typeof L>[0]): boolean =>
  sheet().includes(L(key));
const inSheet = (label: string): Element | undefined =>
  [...document.querySelectorAll('[role="dialog"] button')].find(
    (b) => b.textContent === label
  );
// The line of the settings that opens the sheet.
const line = (): Element | undefined =>
  [...document.querySelectorAll("button.lv-set__row")].find((b) =>
    b.textContent.includes(L("ui.leve.leveSettings.yourDevices"))
  );
const count = (): string | undefined =>
  line()?.querySelector(".lv-set__value")?.textContent;
const openSheet = async (): Promise<void> => {
  await show(<LeveSettings />);
  await click(line());
};

const ONLY_THIS = "ui.leve.team.sharedDevices.youAreOnlyOnThisDevice";
const COULDNT = "ui.peopleRoles.couldntLoad";
const AGAIN = "ui.peopleRoles.tryAgain";

beforeEach(() => {
  vi.useFakeTimers();
  asked.length = 0;
  list = lost;
  take = vi.fn<() => void>();
  root = createRoot(document.querySelector("#root")!);
});
afterEach(async () => {
  await act(async () => {
    root.unmount();
    await Promise.resolve();
  });
  vi.useRealTimers();
});

describe("my devices in the Leve", () => {
  it("come by themselves when the network lost the first read", async () => {
    await openSheet();
    expect(reads()).toBe(1);
    // Nobody knows yet: neither that there is none, nor that it failed.
    expect(says(ONLY_THIS)).toBeFalsy();
    expect(says(COULDNT)).toBeFalsy();
    expect(says("ui.account.loading")).toBeTruthy();
    list = () => [HERE, PHONE];
    await seconds(1);
    expect(reads()).toBe(2);
    expect(sheet()).toContain("Telefone antigo");
    expect(says("ui.account.loading")).toBeFalsy();
    await seconds(60);
    expect(reads()).toBe(2);
  });

  it("say they could not be read, never that there is only this one", async () => {
    await openSheet();
    await seconds(1);
    expect(says(COULDNT)).toBeTruthy();
    expect(says("ui.account.loading")).toBeFalsy();
    await seconds(3 + 9);
    expect(reads()).toBe(4);
    await seconds(600);
    expect(reads()).toBe(4);
    expect(says(COULDNT)).toBeTruthy();
    expect(says(ONLY_THIS)).toBeFalsy();
    list = () => [HERE, PHONE];
    await click(inSheet(L(AGAIN)));
    expect(reads()).toBe(5);
    expect(sheet()).toContain("Telefone antigo");
    expect(says(COULDNT)).toBeFalsy();
  });

  it("are not asked for again when the server refused", async () => {
    list = () => {
      throw new Refused("no", "not-allowed");
    };
    await openSheet();
    expect(says(COULDNT)).toBeTruthy();
    expect(says(ONLY_THIS)).toBeFalsy();
    await seconds(60);
    expect(reads()).toBe(1);
  });

  it("say there is only this one once the list was read", async () => {
    list = () => [];
    await openSheet();
    expect(says(ONLY_THIS)).toBeTruthy();
    expect(says(COULDNT)).toBeFalsy();
  });

  it("don't say there is only this one when the read after the last is lost", async () => {
    list = () => [PHONE];
    await openSheet();
    list = lost;
    await click(inSheet(L("ui.leve.team.sharedDevices.takeOut")));
    await seconds(1 + 3 + 9);
    expect(sheet()).not.toContain("Telefone antigo");
    expect(says(COULDNT)).toBeTruthy();
    expect(says(ONLY_THIS)).toBeFalsy();
  });

  it("are counted in the settings only when the list was read", async () => {
    await show(<LeveSettings />);
    await seconds(1 + 3 + 9);
    expect(line()?.textContent).toContain(
      L("ui.leve.leveSettings.whereYouAreSignedIn")
    );
    expect(count()).toBeUndefined();
    await click(line());
    list = () => [HERE, PHONE];
    await click(inSheet(L(AGAIN)));
    expect(count()).toBe("2");
    expect(line()?.textContent).toContain("Notebook, Telefone antigo");
  });

  it("stay on the sheet when a later read is lost, without the one taken out", async () => {
    list = () => [HERE, PHONE, TABLET];
    await openSheet();
    expect(count()).toBe("3");
    list = lost;
    await click(inSheet(L("ui.leve.team.sharedDevices.takeOut")));
    expect(asked.slice(-2)).toStrictEqual(["removeDevice", "myDevices"]);
    await seconds(1 + 3 + 9);
    expect(reads()).toBe(5);
    expect(sheet()).toContain("Notebook");
    expect(sheet()).toContain("Tablet");
    expect(sheet()).not.toContain("Telefone antigo");
    expect(count()).toBe("2");
    expect(says(COULDNT)).toBeTruthy();
    list = () => [HERE, TABLET];
    await click(inSheet(L(AGAIN)));
    expect(sheet()).toContain("Tablet");
    expect(says(COULDNT)).toBeFalsy();
  });

  it("are read again when nobody answered whether one was taken out", async () => {
    list = () => [HERE, PHONE, TABLET];
    await openSheet();
    take = lost;
    list = lost;
    await click(inSheet(L("ui.leve.team.sharedDevices.takeOut")));
    expect(asked.slice(-2)).toStrictEqual(["removeDevice", "myDevices"]);
    // It may still be signed in: nobody said it is out.
    expect(sheet()).toContain("Telefone antigo");
    expect(inSheet(L("ui.leve.team.sharedDevices.takingOut"))).toBeUndefined();
    list = () => [HERE, TABLET];
    await seconds(1);
    expect(sheet()).not.toContain("Telefone antigo");
    expect(sheet()).toContain("Tablet");
    expect(count()).toBe("2");
  });

  it("lose the one the server says is already out, though the read after is lost", async () => {
    list = () => [HERE, PHONE, TABLET];
    await openSheet();
    take = () => {
      throw new Error(L("shared.devices.alreadyDisconnected"));
    };
    list = lost;
    await click(inSheet(L("ui.leve.team.sharedDevices.takeOut")));
    expect(sheet()).not.toContain("Telefone antigo");
    expect(sheet()).toContain("Tablet");
    expect(count()).toBe("2");
  });
});
