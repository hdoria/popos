import { createElement } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { NameSheet } from "../Join";
import { clearScreen, onScreen } from "./onScreen";
import type { Piece, Props } from "./onScreen";

const phone = vi.hoisted(() => ({ store: {} as Record<string, unknown> }));
const named = vi.hoisted(
  () =>
    (...names: string[]): Record<string, string> =>
      Object.fromEntries(names.map((name) => [name, name]))
);
// The pictures of the app are only read by the phone's own bundler.
await vi.hoisted(async () => {
  const { createRequire } = await import("node:module");
  createRequire(import.meta.url).extensions[".png"] = () => null;
});
vi.mock("react", async (original) => ({
  ...(await original<object>()),
  ...(await import("./onScreen")).hooks,
}));
vi.mock("react-native", () => ({
  ...named("KeyboardAvoidingView", "Pressable", "ScrollView", "Text", "View"),
  Animated: {},
  BackHandler: {},
  Keyboard: {},
  Platform: { OS: "android" },
}));
vi.mock("react-native-safe-area-context", () => ({
  useSafeAreaInsets: () => ({}),
}));
vi.mock("expo-image", () => named("Image"));
vi.mock("../../app/Servers", () => ({ redeemErrorWords: () => "" }));
vi.mock("../../app/Store", () => ({ useStore: () => phone.store }));
vi.mock("../../ui/Components", () => named("PersonFace"));
vi.mock("../../ui/Design", () => ({
  ...named("BigButton", "BigField", "Chip", "Field", "Flow", "Icon"),
  ...named("QuietButton"),
  Icons: {},
}));
vi.mock("../../ui/L10n", () => ({ t: (text: string) => text }));
vi.mock("../../ui/ProfilePicture", () => ({ choosePicture: () => null }));
vi.mock("../../ui/Scaffolds", () => ({
  ...named("Sheet"),
  useKeyboardHeight: () => 0,
}));
vi.mock("../../ui/Theme", () => ({
  alpha: () => "",
  body: () => ({}),
  display: () => ({}),
  useTheme: () => ({}),
}));
vi.mock("../StartPieces", () => ({
  ...named("OnboardingBar"),
  OnboardingMemo: {},
}));

const UNSURE = "Nobody knows if it was saved";

describe("the profile, while it is saved", () => {
  let closed: number;
  let sent: unknown[][];
  let answer: (lost?: Error) => void;

  const shown = async (): Promise<Piece[]> => {
    await new Promise((resolve) => {
      setTimeout(resolve);
    });
    return onScreen(
      createElement(NameSheet, {
        onDismiss: () => {
          closed += 1;
        },
      })
    );
  };
  const all = async (type: string): Promise<Props[]> =>
    (await shown()).filter((piece) => piece.type === type).map((p) => p.props);
  const typed = async (): Promise<unknown[]> =>
    (await all("Field")).map(({ value }) => value);
  const sheet = async (): Promise<Props | undefined> =>
    (await all("Sheet")).at(0);

  beforeEach(() => {
    clearScreen();
    closed = 0;
    sent = [];
    phone.store = {
      launch: (work: () => Promise<unknown>) => void work(),
      me: { about: "Sales", name: "Ana", picture: "data:x" },
      needsName: false,
      setMyName: (...said: unknown[]) => {
        sent.push(said);
        return new Promise<void>((save, fail) => {
          answer = (lost) => (lost === undefined ? save() : fail(lost));
        });
      },
    };
  });

  it("takes nothing else, and doesn't go away", async () => {
    const [name, about] = await all("Field");
    name?.onValueChange?.("Ana Prado");
    (await sheet())?.onConfirm?.();
    about?.onValueChange?.("Support"); // before the next drawing
    expect((await all("Field")).map(({ editable }) => editable)).toStrictEqual([
      false,
      false,
    ]);
    await expect(typed()).resolves.toStrictEqual(["Ana Prado", "Sales"]);
    expect(
      (await all("QuietButton")).map(({ enabled }) => enabled)
    ).toStrictEqual([false, false]);
    const held = await sheet();
    expect(held?.dismissable).toBe(false);
    held?.onCancel?.();
    expect(closed).toBe(0);

    answer();
    await shown();
    expect([closed, sent]).toStrictEqual([1, [["Ana Prado", undefined]]]);
  });

  it("says that nobody knows, with what was typed still there", async () => {
    const [name] = await all("Field");
    name?.onValueChange?.("Ana Prado");
    (await sheet())?.onConfirm?.();
    await shown();
    answer(new Error(UNSURE));
    await shown();
    expect((await all("Text")).map(({ children }) => children)).toContain(
      UNSURE
    );
    await expect(typed()).resolves.toStrictEqual(["Ana Prado", "Sales"]);
    expect((await all("Field")).every(({ editable }) => editable)).toBe(true);
    const open = await sheet();
    expect([closed, open?.dismissable]).toStrictEqual([0, true]);
    open?.onCancel?.();
    expect(closed).toBe(1);
  });
});
