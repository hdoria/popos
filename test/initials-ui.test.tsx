// Who has no picture shows the first letters of their name, and a letter is what is seen as one: cut by the signs it is
// stored in, an emoji came out as half of itself. Android is held to the same names (Initials.test.ts). Every name is
// made up.
import { parseHTML } from "linkedom";
import { act } from "react";
import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, test, vi } from "vitest";

import CASES from "../mobile/initials-cases.json";
import { firstLetters } from "../src/renderer/src/initials";
import type { State } from "../src/renderer/src/store";
import type { Method, Params, Result } from "../src/shared/rpc";
import type { WikiPage } from "../src/shared/types";

const { document, window } = parseHTML(
  '<!doctype html><html><body><div id="root"></div></body></html>'
);
Object.assign(globalThis, {
  HTMLElement: window.HTMLElement,
  IS_REACT_ACT_ENVIRONMENT: true,
  Node: window.Node,
  document,
  matchMedia: () => ({ matches: false }),
  window,
});
Object.assign(window, { tucano: {} });

const PAGE: WikiPage = {
  backlinks: [],
  body: "Opens at nine.",
  file: "",
  hash: "0123456789abcdef",
  kind: "Tema",
  links: [],
  meta: {},
  missing: [],
  summary: "",
  title: "Opening hours",
  updatedAt: 1,
  updatedBy: "bia",
};
type Answers = { [M in Method]?: (params: Params<M>) => Result<M> };
// The page is all that is answered: nothing else of the wiki is looked at here.
const answers: Answers = { wikiPage: () => PAGE };
const fakeCall = async <M extends Method>(
  method: M,
  ...[params]: Params<M> extends undefined ? [] : [Params<M>]
): Promise<Result<M>> => {
  const answer: Answers[M] = answers[method];
  return answer
    ? await Promise.resolve(answer(params!))
    : await new Promise<never>(vi.fn<() => void>());
};
let fake: State;
vi.mock(import("../src/renderer/src/rpc"), async (original) => ({
  ...(await original()),
  call: fakeCall,
}));
vi.mock(import("../src/renderer/src/store"), async (original) => ({
  ...(await original()),
  getState: () => fake,
  useStore: <T,>(select: (state: State) => T): T => select(fake),
}));

const { createRoot } = await import("react-dom/client");
const { getState: first } = await vi.importActual<
  typeof import("../src/renderer/src/store")
>("../src/renderer/src/store");
const { initials: initialsOnPage } = await import("../src/renderer/src/store");
const { ChatWho } =
  await import("../src/renderer/src/components/WhatsAppParts");
const { WikiView } = await import("../src/renderer/src/components/Wiki");
const { WorkspaceMark } =
  await import("../src/renderer/src/components/Workspaces");
fake = first();

const words = (drawing: ReactNode): string | null =>
  parseHTML(`<html><body>${renderToStaticMarkup(drawing)}</body></html>`)
    .document.body.textContent;
const onWhatsApp = (name: string): string | null =>
  words(<ChatWho chat={{ id: "5585900000000@s.whatsapp.net", name }} />);
/** What is beside "Bia changed it", at the top of a page of the wiki. */
const onWiki = async (name: string): Promise<string | null | undefined> => {
  fake = {
    ...first(),
    people: [{ about: "", id: "bia", name, role: "member" }],
    ready: true,
    view: { kind: "wiki", title: PAGE.title },
    you: "ana",
  };
  const root = createRoot(document.querySelector("#root")!);
  await act(async () => {
    root.render(<WikiView />);
    await Promise.resolve();
  });
  const drawn = document.querySelector(".wk-page__meta .wk-who")?.textContent;
  await act(async () => {
    root.unmount();
    await Promise.resolve();
  });
  return drawn;
};

describe("who has no picture", () => {
  it.each(CASES)("is $initials when called $name", async (one) => {
    expect(initialsOnPage(one.name)).toBe(one.initials);
    await expect(onWiki(one.name)).resolves.toBe(one.initials);
  });

  it.each(CASES.filter(({ name }) => name.includes(" ")))(
    "is $initials on WhatsApp when called $name",
    ({ initials, name }) => {
      expect(onWhatsApp(name)).toBe(initials);
    }
  );

  it.each([
    ["ana", "AN"],
    ["a", "A"],
    ["🌺Ana", "🌺A"],
    ["🌺🌻", "🌺🌻"],
    ["🇧🇷", "🇧🇷"],
    ["👨\u200D👩\u200D👧🇧🇷", "👨\u200D👩\u200D👧🇧🇷"],
  ])(
    "has two letters of an only word on WhatsApp: %s is %s",
    (name, letters) => {
      expect(onWhatsApp(name)).toBe(letters);
    }
  );

  it("says so in each place's own way with no name", async () => {
    expect(initialsOnPage("")).toBe("EU");
    expect(initialsOnPage("  ")).toBe("EU");
    expect(onWhatsApp("")).toBe("?");
    await expect(onWiki("")).resolves.toBe("");
  });
});

/** Every sign of Unicode that is one of these. */
const signs = (of: RegExp): string[] =>
  Array.from({ length: 0x11_00_00 }, (_, code) => code)
    .filter((code) => code < 0xd8_00 || code > 0xdf_ff)
    .map((code) => String.fromCodePoint(code))
    .filter((sign) => of.test(sign));
const EMOJI = signs(/\p{Extended_Pictographic}/u);
const HALVES = signs(/\p{Regional_Indicator}/u);
const TONES = signs(/\p{Emoji_Modifier}/u);

// Android's count is held to the same ones, in its own Initials.test.ts.
test.each([
  ["an emoji", EMOJI],
  ["an emoji in color", EMOJI.map((sign) => `${sign}\uFE0F`)],
  ["a skin tone", TONES.flatMap((tone) => [`👋${tone}`, `👩${tone}`])],
  ["a family", EMOJI.map((sign) => `👩🏽\u200D${sign}`)],
  ["a flag", HALVES.flatMap((one) => HALVES.map((two) => one + two))],
])("takes all of %s, as Intl.Segmenter does", (_, drawings) => {
  const counted = new Intl.Segmenter("en", { granularity: "grapheme" });
  const cut = drawings.filter((drawing) => {
    const name = `${drawing}🌻Ana`;
    return firstLetters(name) !== [...counted.segment(name)][0]?.segment;
  });
  expect(drawings.length).toBeGreaterThan(9);
  expect(cut).toStrictEqual([]);
});

describe("a company with no picture", () => {
  it.each([
    ["Flores da Ana", "F"],
    ["flores", "f"],
    ["🌺 Flores", "🌺"],
    ["🇧🇷 Flores", "🇧🇷"],
    ["", ""],
  ])("is the first letter of its name: %s is %s", (name, letter) => {
    expect(words(<WorkspaceMark className="" name={name} />)).toBe(letter);
  });
});
