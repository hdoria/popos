import { beforeEach, expect, test, vi } from "vitest";

import { choosePicture } from "../ProfilePicture";

// How long the picture comes out at each quality, and what was asked of the phone.
const phone = vi.hoisted(() => ({
  crop: null as unknown,
  sizes: {} as Record<string, number>,
  tried: [] as number[],
}));
vi.mock("expo-image-picker", () => ({
  launchImageLibraryAsync: async () => ({ assets: [{ uri: "file:///a.jpg" }] }),
}));
vi.mock("expo-image-manipulator", () => {
  const image = {
    height: 300,
    release: () => null,
    saveAsync: async ({ compress }: { compress: number }) => {
      phone.tried.push(compress);
      return { base64: "A".repeat(phone.sizes[compress] ?? 0) };
    },
    width: 500,
  };
  const context = {
    crop: (of: unknown) => {
      phone.crop = of;
      return context;
    },
    renderAsync: async () => image,
    resize: () => context,
  };
  return {
    ImageManipulator: { manipulate: () => context },
    SaveFormat: { WEBP: "webp" },
  };
});

// What the server takes, less what goes before the picture itself.
const HEAD = "data:image/webp;base64,";
const MOST = 40_000 - HEAD.length;

beforeEach(() => {
  phone.tried = [];
});

test("a picture goes up as the best one the server takes", async () => {
  phone.sizes = { 0.5: 10, 0.7: MOST, 0.85: MOST + 1 };
  const picture = await choosePicture();
  expect(picture).toHaveLength(40_000);
  expect(picture?.startsWith(HEAD)).toBe(true);
  expect(phone.tried).toStrictEqual([0.85, 0.7]);
  expect(phone.crop).toStrictEqual({
    height: 300,
    originX: 100,
    originY: 0,
    width: 300,
  });
});

test("one that stays too big at every quality isn't sent", async () => {
  phone.sizes = { 0.3: MOST + 1, 0.5: MOST + 1, 0.7: MOST + 1, 0.85: MOST + 1 };
  expect(await choosePicture()).toBeNull();
  expect(phone.tried).toStrictEqual([0.85, 0.7, 0.5, 0.3]);
});
