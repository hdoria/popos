// My own face at the rail's foot (Rail.tsx): my picture or my initials, and a
// click opens my profile, in Settings or on the people's page.
import { parseHTML } from "linkedom";
import { act } from "react";
import type { Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { State } from "../src/renderer/src/store";
import type { Method } from "../src/shared/rpc";
import type { Person } from "../src/shared/types";

const { window, document } = parseHTML(
  '<!doctype html><html><body><div id="root"></div></body></html>'
);
Object.assign(window, {
  tucano: { onNavigate: vi.fn<() => void>(), viewing: vi.fn<() => void>() },
});
Object.assign(globalThis, {
  HTMLElement: window.HTMLElement,
  IS_REACT_ACT_ENVIRONMENT: true,
  Node: window.Node,
  document,
  matchMedia: () => ({
    addEventListener: vi.fn<() => void>(),
    matches: false,
    removeEventListener: vi.fn<() => void>(),
  }),
  window,
});

let people: Person[] = [];
vi.mock(import("../src/renderer/src/store"), async (original) => {
  const real = await original();
  return {
    ...real,
    useStore: <T,>(select: (s: State) => T): T =>
      select({ ...real.getState(), people, you: "ana" }),
  };
});
const { createRoot } = await import("react-dom/client");
const { Rail } = await import("../src/renderer/src/components/Rail");
const { setServed } = await import("../src/renderer/src/served");
const { getState } = await import("../src/renderer/src/store");

const PNG = "data:image/png;base64,iVBORw0KGgo=";
const ana: Person = {
  about: "",
  id: "ana",
  name: "Ana Fictícia",
  role: "owner",
};
const bia: Person = { about: "", id: "bia", name: "Bia", role: "member" };

let root: Root;
const show = async (who: Person[]): Promise<void> => {
  people = who;
  await act(async () => {
    root.render(<Rail />);
    await vi.dynamicImportSettled();
  });
};
const face = (): Element | null => document.querySelector(".rail__me");
const open = async (): Promise<void> => {
  await act(async () => {
    face()?.dispatchEvent(new window.Event("click", { bubbles: true }));
    await vi.dynamicImportSettled();
  });
};
const onPostgres = (methods: Method[]): void => {
  setServed({ postgres: { methods } });
};

beforeEach(() => {
  const at = document.querySelector("#root");
  if (!at) {
    throw new Error("No root to draw in");
  }
  root = createRoot(at);
});
afterEach(() => {
  act(() => {
    root.unmount();
  });
  setServed({});
});

describe("my face in the rail", () => {
  it("is the last button, with my picture and my name", async () => {
    await show([{ ...ana, picture: PNG }, bia]);
    expect([...document.querySelectorAll(".rail__item")].at(-1)).toBe(face());
    expect(face()?.querySelector("img")?.getAttribute("src")).toBe(PNG);
    expect(face()?.querySelector(".rail__label")?.textContent).toBe(
      "Ana Fictícia"
    );
    expect(face()?.querySelector(".rail__hint")?.textContent).toBe(
      "Seu perfil"
    );
  });

  it("shows my initials while I have no picture", async () => {
    await show([ana, bia]);
    expect(face()?.querySelector(".avatar")?.textContent).toBe("AF");
  });

  it("opens the people's settings", async () => {
    await show([ana, bia]);
    await open();
    expect(getState().view).toStrictEqual({ kind: "settings" });
    expect(getState().tabs).toMatchObject({ settings: "pessoas" });
  });

  it("opens the people's page where the settings aren't served", async () => {
    onPostgres(["peopleAndRoles", "setMyTheme"]);
    await show([ana, bia]);
    await open();
    expect(getState().view).toStrictEqual({ kind: "people" });
  });

  it("is not there with nothing to open, nor alone on a computer", async () => {
    onPostgres([]);
    await show([ana, bia]);
    expect(face()).toBeNull();
    setServed({});
    await show([ana]);
    expect(face()).toBeNull();
  });
});
