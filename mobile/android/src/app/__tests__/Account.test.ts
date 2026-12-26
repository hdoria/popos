import { beforeEach, expect, test, vi } from "vitest";

import { speakAs } from "../Account";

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
