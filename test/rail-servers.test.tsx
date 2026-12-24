// The servers a desktop app is connected to, in the rail of a server's page:
// only once there is more than one, and then the workspace menu lists none.
import { parseHTML } from "linkedom";
import { act } from "react";
import type { Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { serverFace } from "../src/shared/servers";
import type { DesktopPlaces } from "../src/shared/servers";

const { window, document } = parseHTML(
  '<!doctype html><html><body><div id="root"></div></body></html>'
);
Object.assign(globalThis, {
  HTMLElement: window.HTMLElement,
  IS_REACT_ACT_ENVIRONMENT: true,
  Node: window.Node,
  document,
  location: { host: "popos.example.com" },
  matchMedia: () => ({ matches: false }),
  window,
});
const { createRoot } = await import("react-dom/client");
const { RailServers } =
  await import("../src/renderer/src/components/RailServers");
const { WorkspaceMenu } =
  await import("../src/renderer/src/components/Workspaces");
const { setServed } = await import("../src/renderer/src/served");
const { getState } = await import("../src/renderer/src/store");

const PNG = "data:image/png;base64,iVBORw0KGgo=";
const popcode = {
  face: { name: "Popcode", picture: PNG },
  id: "srv-a",
  name: "popos.popcode.com.br",
  open: true,
};
const delta = { id: "srv-b", name: "delta.example.com", open: false };

let root: Root;
const desk = {
  face: vi.fn<(face: unknown) => void>(),
  go: vi.fn<(place: unknown) => void>(),
  list: vi.fn<() => Promise<DesktopPlaces>>(),
  onChanged: () => () => {
    /* Nothing to stop. */
  },
  os: "darwin",
  own: vi.fn<(on: boolean) => void>(),
};
const show = async (
  servers: DesktopPlaces["servers"],
  places: object = desk
): Promise<void> => {
  desk.list.mockResolvedValue({ servers, windowButtons: true, workspaces: [] });
  Object.assign(window, { __TUCANO_WEB__: true, tucano: { places } });
  await act(async () => {
    root.render(
      <>
        <WorkspaceMenu />
        <RailServers />
      </>
    );
    await vi.dynamicImportSettled();
  });
};
const click = async (el: Element | null | undefined): Promise<void> => {
  await act(async () => {
    el?.dispatchEvent(new window.Event("click", { bubbles: true }));
    await vi.dynamicImportSettled();
  });
};
const rail = (): Element[] => [...document.querySelectorAll(".rail__item")];
const names = (): string[] =>
  rail().map((b) => b.querySelector(".rail__label")?.textContent ?? "");
const menu = async (): Promise<string> => {
  await click(document.querySelector(".workspace-picker__button"));
  return document.querySelector('[role="menu"]')?.textContent ?? "";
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
  vi.clearAllMocks();
  setServed({});
});

describe("the servers in the rail", () => {
  it("shows none with a single server, which stays in the menu", async () => {
    await show([popcode]);
    expect(rail()).toHaveLength(0);
    await expect(menu()).resolves.toContain("Conectar a um servidor");
  });

  it("shows each by its picture or its initial, and the way to add one", async () => {
    await show([popcode, delta]);
    expect(names()).toStrictEqual([
      "Popcode",
      "delta.example.com",
      "Conectar a um servidor",
    ]);
    const [first, second] = rail();
    expect(first?.querySelector("img")?.getAttribute("src")).toBe(PNG);
    expect(first?.querySelector(".rail__hint")?.textContent).toBe(popcode.name);
    expect(first?.getAttribute("aria-current")).toBe("true");
    expect(second?.querySelector(".rail__logo")?.textContent).toBe("d");
    expect(second?.getAttribute("aria-current")).toBeNull();
  });

  it("leaves the workspace menu without servers", async () => {
    await show([popcode, delta]);
    const text = await menu();
    expect(text).not.toContain("Servidores");
    expect(text).not.toContain("Conectar a um servidor");
    expect(desk.own).toHaveBeenCalledWith(true);
  });

  it("is only the server's name when nothing is left in that menu", async () => {
    setServed({ postgres: { methods: [] } });
    await show([popcode, delta]);
    const button = document.querySelector(".workspace-picker__button");
    expect(button?.hasAttribute("disabled")).toBeTruthy();
    expect(button?.querySelector(".ws-menu__caret")).toBeNull();
    await show([popcode], { ...desk });
    expect(button?.hasAttribute("disabled")).toBeFalsy();
  });

  it("goes to another server and to the page that adds one", async () => {
    await show([popcode, delta]);
    const [open, other, add] = rail();
    await click(open);
    expect(desk.go).not.toHaveBeenCalled();
    await click(other);
    expect(desk.go).toHaveBeenLastCalledWith({ id: "srv-b", kind: "server" });
    await click(add);
    expect(desk.go).toHaveBeenLastCalledWith({ kind: "connect" });
  });

  it("keeps them in the menu in an app that can't say how each shows", async () => {
    await show([popcode, delta], { ...desk, face: undefined });
    expect(rail()).toHaveLength(0);
    await expect(menu()).resolves.toContain("delta.example.com");
  });

  it("tells the app how this server shows", async () => {
    getState().settings.workspaceName = "Popcode";
    await show([popcode]);
    expect(desk.face.mock.lastCall?.[0]).toHaveProperty("name", "Popcode");
  });
});

describe("what a server's page may say of itself", () => {
  it("takes a short name and an inline picture", () => {
    expect(
      serverFace({ extra: 1, name: " Popcode ", picture: PNG })
    ).toStrictEqual({ name: "Popcode", picture: PNG });
    expect(serverFace({ name: "a".repeat(200) })?.name).toHaveLength(80);
  });

  it.each([
    "https://tracker.example.com/pixel.png",
    "data:text/html;base64,AAAA",
    `data:image/png;base64,${"A".repeat(40_000)}`,
    7,
  ])("drops a picture that isn't a small inline image", (picture) => {
    expect(serverFace({ name: "Popcode", picture })).toStrictEqual({
      name: "Popcode",
    });
  });

  it.each([null, "Popcode", {}, { name: 3 }, { name: "  " }])(
    "takes nothing without a name: %j",
    (raw) => {
      expect(serverFace(raw)).toBeUndefined();
    }
  );
});
