// Connecting a phone, and the button that opens the desktop app, on a server in
// a folder of an address (docs/server.md): the apps keep the host alone, so
// there the page offers only what a browser opens.
import { parseHTML } from "linkedom";
import { act } from "react";
import type { Root } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";

import { L } from "../src/shared/lang";
import { PRODUCT } from "../src/shared/product";
import { pairingLinks } from "../src/shared/servers";

const { document, window } = parseHTML(
  '<html><body><div id="root"></div></body></html>'
);
Object.assign(document, { oninput: null });
Object.assign(window, {
  // The page of a server, in a browser (src/server/web-shim.ts).
  __TUCANO_WEB__: true,
  tucano: { onNavigate() {}, viewing() {} },
});
const copied = vi.fn<(text: string) => Promise<void>>();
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

const { createRoot } = await import("react-dom/client");
const { OpenInAppButton, PhoneCard } =
  await import("../src/renderer/src/components/People");

const CODE = "abcDEF123_-abcDEF123_-ab";
let root: Root;

// The page of the server at this address, which answers with its own links.
const openAt = async (address: string): Promise<void> => {
  Object.assign(window, { location: new URL(`${address}/`) });
  vi.stubGlobal("fetch", async () => {
    await Promise.resolve();
    return Response.json({
      code: CODE,
      expiresAt: Date.now() + 60_000,
      ...pairingLinks(address, CODE),
    });
  });
  await act(async () => {
    root.render(
      <>
        <OpenInAppButton />
        <PhoneCard />
      </>
    );
    await Promise.resolve();
  });
};
const buttons = (): string[] =>
  [...document.querySelectorAll("button")].map((one) =>
    (one.textContent ?? "").trim()
  );
const press = async (label: string): Promise<void> => {
  const button = [...document.querySelectorAll("button")].find(
    (one) => one.textContent?.trim() === label
  );
  await act(async () => {
    button?.click();
    await new Promise((resolve) => {
      setTimeout(resolve, 20);
    });
  });
};

beforeEach(() => {
  copied.mockReset().mockResolvedValue(undefined);
  vi.stubGlobal("navigator", { clipboard: { writeText: copied } });
  root = createRoot(document.querySelector("#root") ?? document.body);
});
afterEach(async () => {
  await act(async () => {
    await Promise.resolve();
    root.unmount();
  });
  vi.unstubAllGlobals();
});

const APP = L("ui.people.openInTheTucanoApp", { app: PRODUCT.displayName });
const COPY_APP = L("ui.people.copyTheAppLink");
const COPY_BROWSER = L("ui.people.copyTheBrowserLink");
const IN_BROWSER = L("ui.people.pointThePhonesCameraAtTheCode");

test("offers the apps' links at the root of an address", async () => {
  await openAt("https://acme.example");
  expect(buttons()).toContain(APP);
  await press(L("ui.people.makeACode"));
  expect(buttons()).toStrictEqual(
    expect.arrayContaining([COPY_APP, COPY_BROWSER])
  );
  expect(document.body.textContent).not.toContain(IN_BROWSER);
});

test("offers only the browser's in a folder", async () => {
  await openAt("https://acme.example/os");
  expect(buttons()).not.toContain(APP);
  await press(L("ui.people.makeACode"));
  expect(document.querySelector(".device-qr svg")).not.toBeNull();
  expect(document.body.textContent).toContain(IN_BROWSER);
  expect(buttons()).not.toContain(COPY_APP);
  await press(COPY_BROWSER);
  expect(copied).toHaveBeenCalledExactlyOnceWith(
    `https://acme.example/os/?code=${CODE}`
  );
});
