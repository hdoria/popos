import { beforeEach, expect, test, vi } from "vitest";

import { pickLook, speakAs } from "../Account";
import { Links } from "../Links";

const kept = vi.hoisted(() => new Map<string, string>());
vi.mock("@react-native-async-storage/async-storage", () => ({
  default: {
    getItem: async (key: string) => kept.get(key) ?? null,
    removeItem: async (key: string) => kept.delete(key),
    setItem: async (key: string, value: string) => kept.set(key, value),
  },
}));
vi.mock("expo-linking", () => ({}));
vi.mock("../../ui/L10n", () => ({ L10n: { setLanguage: () => null } }));

/** What the app speaks when the account's language is `said`: undefined until the server says. */
const spoken = async (
  serverId: string,
  said: "en" | "pt" | null | undefined
): Promise<unknown[]> => {
  const words: unknown[] = [];
  const stop = speakAs(serverId, said, (language) => words.push(language));
  await vi.waitFor(() => {
    expect(words).toHaveLength(1);
  });
  stop();
  return words;
};

beforeEach(() => kept.clear());

test("the account's language is the one the app opens with next time, on that server only", async () => {
  expect(await spoken("one", undefined)).toStrictEqual([null]);
  expect(await spoken("one", "en")).toStrictEqual(["en"]);
  expect(await spoken("one", undefined)).toStrictEqual(["en"]);
  expect(await spoken("two", undefined)).toStrictEqual([null]);
  expect(await spoken("one", null)).toStrictEqual([null]);
  expect(await spoken("one", undefined)).toStrictEqual([null]);
});

test("the language of before says nothing once the server spoke", async () => {
  kept.set("app:language-one", "en");
  const words: unknown[] = [];
  const say = (language: unknown): unknown => words.push(language);
  speakAs("one", undefined, say)();
  speakAs("one", "pt", say);
  await new Promise((done) => {
    setTimeout(done);
  });
  expect(words).toStrictEqual(["pt"]);
});

test("a look the server refused leaves how dark this phone was", async () => {
  const phone = (accepts: boolean) => {
    const store = {
      setTheme: async (theme: string) => {
        store.theme = accepts ? theme : store.theme;
        return accepts;
      },
      theme: "light",
    };
    return store;
  };
  Links.setBlack(true);
  await pickLook(phone(false), "dark");
  expect([Links.appearance, Links.black]).toStrictEqual(["light", true]);
  await pickLook(phone(true), "dark");
  expect([Links.appearance, Links.black]).toStrictEqual(["dark", false]);
  await pickLook(phone(false), "oled");
  expect([Links.appearance, Links.black]).toStrictEqual(["light", false]);
  await pickLook(phone(true), "oled");
  expect([Links.appearance, Links.black]).toStrictEqual(["oled", true]);
  await pickLook(phone(true), "light");
  expect([Links.appearance, Links.black]).toStrictEqual(["light", true]);
});
