// The picture a person picks for themselves, for an agent or for the workspace, in a browser that writes WebP
// and in one that answers a PNG instead, as Safari does. The canvas is a stand-in: linkedom draws nothing.
import { parseHTML } from "linkedom";
import { act } from "react";
import type { ReactNode } from "react";
import type { Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { setLang } from "../src/shared/lang";
import {
  isPersonPicture,
  PERSON_PICTURE_MAX_CHARS,
} from "../src/shared/person-picture";
import type { Agent } from "../src/shared/types";
import {
  isWorkspacePicture,
  PICTURE_MAX_CHARS,
} from "../src/shared/workspace-picture";

const { window, document } = parseHTML(
  '<!doctype html><html><body><div id="root"></div></body></html>'
);
Object.assign(globalThis, {
  document,
  HTMLElement: window.HTMLElement,
  IS_REACT_ACT_ENVIRONMENT: true,
  Node: window.Node,
  window,
});
vi.mock(import("open-bot-avatar/dom"), () => ({
  mountAvatar: () => ({ destroy: () => {}, update: () => {} }),
}));

const TOO_LONG = PERSON_PICTURE_MAX_CHARS;
// A workspace takes less than a person or an agent.
const TOO_LONG_FOR_WORKSPACE = PICTURE_MAX_CHARS;
const SHORT = 6000;
const written = (type: string, chars: number): string =>
  `data:${type};base64,${"A".repeat(chars)}`;

// What the browser writes for each format it is asked for, and what was done to the canvas, in order.
let write: (type: string, quality: number) => string;
let steps: string[] = [];

const newContext = (): object => {
  const context = {
    drawImage: () => {
      steps.push("picture");
    },
    fillRect: (...area: number[]) => {
      steps.push(
        `${context.fillStyle} ${context.globalCompositeOperation} ${area.join(" ")}`
      );
    },
    fillStyle: "#000000",
    globalCompositeOperation: "source-over",
  };
  return context;
};
Object.assign(Object.getPrototypeOf(document.createElement("canvas")), {
  getContext: newContext,
  toDataURL: (type: string, quality = 0.92) => {
    const picture = write(type, quality);
    steps.push(
      `${picture.slice("data:".length, picture.indexOf(";"))} ${quality}`
    );
    return picture;
  },
});
vi.stubGlobal("createImageBitmap", async () => ({
  close: () => {},
  height: 3024,
  width: 4032,
}));

const { createRoot } = await import("react-dom/client");
const { squarePicture } = await import("../src/renderer/src/picture-file");
const { LookPicker } =
  await import("../src/renderer/src/components/LookPicker");
const { useMyPicture, useWorkspacePicture } =
  await import("../src/renderer/src/components/PersonPicture");
const { getState } = await import("../src/renderer/src/store");

const MyField = (): ReactNode => useMyPicture().field;
const WorkspaceField = (): ReactNode => useWorkspacePicture().field;
const photo = new File(["photo"], "photo.jpg", { type: "image/jpeg" });

beforeEach(() => {
  steps = [];
  setLang("en");
});

describe("a picked picture", () => {
  it("is a WebP where the browser writes one", async () => {
    write = (type) => written(type, SHORT);
    await expect(squarePicture(photo)).resolves.toMatch(/^data:image\/webp;/u);
    expect(steps).toStrictEqual(["picture", "image/webp 0.85"]);
  });

  it("stays the PNG the browser answers when that fits, with nothing painted behind it", async () => {
    write = () => written("image/png", SHORT);
    await expect(squarePicture(photo)).resolves.toMatch(/^data:image\/png;/u);
    expect(steps).toStrictEqual(["picture", "image/png 0.85"]);
  });

  it("is a JPEG over white when the PNG the browser answers is too long", async () => {
    write = (type) =>
      type === "image/jpeg"
        ? written(type, SHORT)
        : written("image/png", TOO_LONG);
    const picture = await squarePicture(photo);
    expect(picture).toMatch(/^data:image\/jpeg;/u);
    expect(isPersonPicture(picture)).toBeTruthy();
    expect(isWorkspacePicture(picture)).toBeTruthy();
    expect(steps).toStrictEqual([
      "picture",
      "image/png 0.85",
      "#ffffff destination-over 0 0 128 128",
      "image/jpeg 0.85",
    ]);
  });

  it("is cut to what the place it goes to takes: only a workspace turns this one into a JPEG", async () => {
    write = (type) =>
      type === "image/jpeg"
        ? written(type, SHORT)
        : written(type, TOO_LONG_FOR_WORKSPACE);
    const mine = await squarePicture(photo);
    expect(mine).toMatch(/^data:image\/webp;/u);
    expect(isPersonPicture(mine)).toBeTruthy();
    expect(isWorkspacePicture(mine)).toBeFalsy();
    const workspace = await squarePicture(photo, PICTURE_MAX_CHARS);
    expect(workspace).toMatch(/^data:image\/jpeg;/u);
    expect(isWorkspacePicture(workspace)).toBeTruthy();
  });

  it("loses quality only until it fits", async () => {
    write = (type, quality) =>
      type === "image/jpeg" && quality < 0.6
        ? written(type, SHORT)
        : written("image/png", TOO_LONG);
    await expect(squarePicture(photo)).resolves.toMatch(/^data:image\/jpeg;/u);
    expect(steps.at(-1)).toBe("image/jpeg 0.5");
  });
});

describe("a picture that never fits", () => {
  let root: Root;

  beforeEach(() => {
    write = (type) => written(type, TOO_LONG);
    root = createRoot(document.querySelector("#root")!);
  });
  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
  });

  const pick = async (field: ReactNode): Promise<void> => {
    await act(async () => {
      root.render(field);
    });
    const input = document.querySelector("input[type=file]")!;
    Object.defineProperty(input, "files", { value: [photo] });
    await act(async () => {
      input.dispatchEvent(new window.Event("change", { bubbles: true }));
    });
  };

  it.each([
    ["pt", "Não consegui usar essa imagem. Tente outra."],
    ["en", "I couldn't use that image. Try another one."],
    ["tr", "Bu görseli kullanamadım. Başka bir tane dene."],
  ])("asks for another one, in %s", async (lang, words) => {
    setLang(lang);
    await expect(squarePicture(photo)).rejects.toThrow(words);
  });

  it.each([
    ["their own", <MyField key="person" />],
    ["the workspace's", <WorkspaceField key="workspace" />],
  ])("says so to whoever picks %s", async (_whose, field) => {
    const before = getState().toasts.at(-1)?.id;
    await pick(field);
    const notice = getState().toasts.at(-1);
    expect(notice?.id).not.toBe(before);
    expect(notice?.text).toBe("I couldn't use that image. Try another one.");
  });

  it("says so to whoever picks an agent's, and leaves the agent as it was", async () => {
    const patch = vi.fn<(change: Partial<Agent>) => void>();
    await pick(
      <LookPicker agent={{ color: "sky", name: "Lia" }} patch={patch} />
    );
    expect(document.querySelector("#root")?.textContent).toContain(
      "I couldn't use that image. Try another one."
    );
    expect(patch).not.toHaveBeenCalled();
  });
});
