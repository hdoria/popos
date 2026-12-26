// The keyboard of a group where one option is picked (radio-keys.ts), as every group of the app has it: Tab stops
// there once, the arrows go from one option to the next, and where a pick is saved at once they only take the focus.
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

import { parseHTML } from "linkedom";
import { act, useState } from "react";
import type { ReactNode } from "react";
import type { Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, test, vi } from "vitest";

import { keyboardOf } from "./helpers/keyboard";

const dom = parseHTML(
  '<!doctype html><html><body><div id="root"></div></body></html>'
);
const { document, window } = dom;
Object.assign(globalThis, {
  Element: window.Element,
  HTMLElement: window.HTMLElement,
  IS_REACT_ACT_ENVIRONMENT: true,
  Node: window.Node,
  document,
  window,
});
const { active, focus, press } = keyboardOf(dom);

const { createRoot } = await import("react-dom/client");
const { Modal } = await import("../src/renderer/src/components/Modal");
const { radioKeys } = await import("../src/renderer/src/radio-keys");

const picked = vi.fn<(option: string) => void>();
interface Shown {
  arrows: Parameters<typeof radioKeys>[0];
  off?: string[];
  // The option that opens a field to write another answer in, as one of a colleague's questions does.
  opens?: string;
  value?: string;
}
const Group = ({ arrows, off, opens, value }: Shown): ReactNode => {
  const [on, setOn] = useState(value);
  return (
    <>
      <div role="radiogroup" {...radioKeys(arrows)} aria-label="Size">
        {["Small", "Medium", "Large", "Huge"].map((option) => (
          <button
            aria-checked={on === option}
            disabled={off?.includes(option)}
            key={option}
            onClick={() => {
              picked(option);
              setOn(option);
            }}
            role="radio"
            type="button"
          >
            {option}
          </button>
        ))}
        <input aria-label="Another size" />
      </div>
      {on !== undefined && on === opens && (
        <input aria-label="How large" autoFocus />
      )}
    </>
  );
};

let root: Root;
const show = async (node: ReactNode): Promise<void> => {
  await act(async () => {
    root.render(node);
  });
};
const open = async (shown: Shown): Promise<void> => {
  await show(
    <>
      <button type="button">Before</button>
      <Group {...shown} />
      <button type="button">After</button>
    </>
  );
};
const button = (name: string): Element | undefined =>
  [...document.querySelectorAll("button")].find((b) => b.textContent === name);
const here = (): string =>
  active() === document.body
    ? ""
    : (active().getAttribute("aria-label") ?? active().textContent);
const stops = (): string[] =>
  [...document.querySelectorAll('[role="radio"][tabindex="0"]')].map(
    (option) => option.textContent
  );
const checked = (): string[] =>
  [...document.querySelectorAll('[aria-checked="true"]')].map(
    (option) => option.textContent
  );
// Where the focus is after each key.
const walk = async (...keys: string[]): Promise<string[]> => {
  const been: string[] = [];
  for (const key of keys) {
    // oxlint-disable-next-line no-await-in-loop -- one key after the other
    await press(key);
    been.push(here());
  }
  return been;
};

// Tab as a window hears it, before the page.
const tab = async (shiftKey = false): Promise<string> => {
  const event = Object.assign(
    new window.Event("keydown", { cancelable: true }),
    { key: "Tab", shiftKey }
  );
  await act(async () => {
    window.dispatchEvent(event);
  });
  return event.defaultPrevented ? here() : "where the browser takes it";
};

beforeEach(() => {
  picked.mockClear();
  root = createRoot(document.querySelector("#root")!);
});
afterEach(async () => {
  await focus(undefined);
  await act(async () => {
    root.unmount();
  });
});

describe("a group of options, from the keyboard", () => {
  it("picks with the arrows, around the ends, and with Home and End", async () => {
    await open({ arrows: "picks", value: "Medium" });
    await focus(button("Medium"));
    await expect(
      walk("ArrowRight", "ArrowDown", "ArrowDown", "ArrowLeft", "ArrowUp")
    ).resolves.toStrictEqual(["Large", "Huge", "Small", "Huge", "Large"]);
    await expect(walk("Home", "End")).resolves.toStrictEqual(["Small", "Huge"]);
    expect(picked.mock.calls.flat()).toStrictEqual([
      "Large",
      "Huge",
      "Small",
      "Huge",
      "Large",
      "Small",
      "Huge",
    ]);
    expect(checked()).toStrictEqual(["Huge"]);
    // The one already picked isn't picked again.
    await expect(walk("End")).resolves.toStrictEqual(["Huge"]);
    expect(picked).toHaveBeenCalledTimes(7);
  });

  it("only moves the focus where a pick is saved at once, and Space picks", async () => {
    await open({ arrows: "moves", value: "Medium" });
    await focus(button("Medium"));
    await expect(
      walk("ArrowRight", "ArrowDown", "ArrowDown", "ArrowUp", "Home", "End")
    ).resolves.toStrictEqual([
      "Large",
      "Huge",
      "Small",
      "Huge",
      "Small",
      "Huge",
    ]);
    expect(picked).not.toHaveBeenCalled();
    expect(checked()).toStrictEqual(["Medium"]);
    await press(" ");
    expect(picked.mock.calls).toStrictEqual([["Huge"]]);
    expect(checked()).toStrictEqual(["Huge"]);
    expect(here()).toBe("Huge");
  });

  it.each(["moves", "picks"] as const)(
    "is one stop for Tab, at the option picked, when the arrow %s",
    async (arrows) => {
      await open({ arrows, value: "Large" });
      expect(stops()).toStrictEqual(["Large"]);
      await focus(button("Before"));
      // The field among the options is no option: it keeps its own stop.
      await expect(walk("Tab", "Tab", "Tab")).resolves.toStrictEqual([
        "Large",
        "Another size",
        "After",
      ]);
      await press("Tab", { shiftKey: true });
      await press("Tab", { shiftKey: true });
      expect(here()).toBe("Large");
      await press("Tab", { shiftKey: true });
      expect(here()).toBe("Before");
    }
  );

  it("leaves at the next Tab from an option that isn't the one picked, and comes back to the one picked", async () => {
    await open({ arrows: "moves", value: "Large" });
    await focus(button("Large"));
    await expect(walk("Home", "Tab")).resolves.toStrictEqual([
      "Small",
      "Another size",
    ]);
    expect(stops()).toStrictEqual(["Large"]);
    await press("Tab", { shiftKey: true });
    expect(here()).toBe("Large");
    await press("Home");
    await press("Tab", { shiftKey: true });
    expect(here()).toBe("Before");
    expect(stops()).toStrictEqual(["Large"]);
  });

  it("goes past the options that are disabled", async () => {
    await open({ arrows: "picks", off: ["Small", "Large"], value: "Medium" });
    await focus(button("Medium"));
    await expect(
      walk("ArrowRight", "ArrowRight", "ArrowLeft", "Home", "End")
    ).resolves.toStrictEqual(["Huge", "Medium", "Huge", "Medium", "Huge"]);
  });

  it.each([
    ["none is picked", { off: ["Small"] }],
    ["the one picked is disabled", { off: ["Small", "Huge"], value: "Huge" }],
  ])(
    "is entered at the first option there is to pick when %s",
    async (_, shown) => {
      await open({ arrows: "picks", ...shown });
      expect(stops()).toStrictEqual(["Medium"]);
      await focus(button("Medium"));
      await press("Home");
      expect(picked.mock.calls).toStrictEqual([["Medium"]]);
    }
  );

  it("has no stop while every option is disabled, and one again after", async () => {
    const off = ["Small", "Medium", "Large", "Huge"];
    await open({ arrows: "moves", off, value: "Large" });
    expect(stops()).toStrictEqual([]);
    await open({ arrows: "moves", value: "Large" });
    expect(stops()).toStrictEqual(["Large"]);
  });

  it("keeps the focus when the option it goes to opens a field that takes it", async () => {
    await open({ arrows: "picks", opens: "Large", value: "Medium" });
    await focus(button("Medium"));
    await expect(walk("ArrowRight")).resolves.toStrictEqual(["Large"]);
    expect(document.querySelector('[aria-label="How large"]')).not.toBeNull();
    await expect(walk("ArrowRight")).resolves.toStrictEqual(["Huge"]);
    expect(document.querySelector('[aria-label="How large"]')).toBeNull();
  });

  it("takes the arrows from the page only while an option has the focus, and no other key", async () => {
    const page = vi.fn<(key: string) => void>();
    const hear = (event: Event): void => {
      page(String(Reflect.get(event, "key")));
    };
    document.addEventListener("keydown", hear);
    await open({ arrows: "picks", value: "Medium" });
    await focus(button("Medium"));
    await expect(press("ArrowRight")).resolves.toBeTruthy();
    expect(page).not.toHaveBeenCalled();
    await press("n");
    await press("Escape");
    // With another key held it is the page's, as going back is on Windows.
    await expect(press("ArrowLeft", { altKey: true })).resolves.toBeFalsy();
    await press("ArrowLeft", { metaKey: true });
    await focus(document.querySelector("input")!);
    await expect(press("ArrowLeft")).resolves.toBeFalsy();
    await focus(button("After"));
    await press("ArrowRight");
    expect(page.mock.calls.flat()).toStrictEqual([
      "n",
      "Escape",
      "ArrowLeft",
      "ArrowLeft",
      "ArrowLeft",
      "ArrowRight",
    ]);
    expect(picked.mock.calls).toStrictEqual([["Large"]]);
    document.removeEventListener("keydown", hear);
  });

  it("lets Tab go around a window that ends in one, whatever option is picked", async () => {
    await show(
      <Modal onClose={vi.fn<() => void>()} title="Sizes" variant="form">
        <button type="button">First</button>
        <div role="radiogroup" {...radioKeys("moves")} aria-label="Size">
          {["Small", "Large"].map((option) => (
            <button
              aria-checked={option === "Small"}
              key={option}
              role="radio"
              type="button"
            >
              {option}
            </button>
          ))}
        </div>
      </Modal>
    );
    await focus(button("Small"));
    await expect(tab()).resolves.toBe("First");
    await expect(tab(true)).resolves.toBe("Small");
  });
});

test("every group of the app has it, but the one with keys of its own", () => {
  const folder = path.join(import.meta.dirname, "../src/renderer/src");
  const without = readdirSync(folder, { encoding: "utf-8", recursive: true })
    .filter((file) => file.endsWith(".tsx"))
    .flatMap((file) =>
      readFileSync(path.join(folder, file), "utf-8")
        .split("\n<")
        .join("<")
        .split(/<(?=[a-z])/u)
        .filter(
          (tag) =>
            /role=(?:"|\{[^}]*')radiogroup/u.test(tag) &&
            !tag.includes("radioKeys(")
        )
        .map(() => path.basename(file))
    );
  // A decision's card has keys of its own, the numbers among them (decision-keys.ts), and an arrow answers nothing there.
  expect(without).toStrictEqual(["Decisions.tsx"]);
});
