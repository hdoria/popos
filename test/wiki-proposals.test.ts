// The wiki page an agent proposes, new or changed, without a database (src/shared/tool-approvals.ts,
// src/shared/wiki-refusals.ts, src/core/postgres/wiki-proposals.ts): what a structured call may say, when an answer may
// carry it, how it is tied to the page the agent read, and what the person and the agent hear of it.
import { describe, expect, it } from "vitest";

import type { KnowledgeRead } from "../src/core/postgres/agent-knowledge";
import { heldAfter } from "../src/core/postgres/tool-approvals";
import { changedBody, placedOn } from "../src/core/postgres/wiki-proposals";
import type {
  ProposalStatus,
  ToolCall,
  ToolName,
  WikiWrite,
} from "../src/shared/tool-approvals";
import {
  outcomeLine,
  proposalNote,
  proposalOf,
  proposalView,
  TOOL_LIMITS,
  toolSpecs,
} from "../src/shared/tool-approvals";
import { wikiRefusal, wikiRefusalNote } from "../src/shared/wiki-refusals";

const HELD: ToolName[] = [
  "create_channel",
  "create_task",
  "create_wiki_page",
  "edit_wiki_page",
  "remember",
];
const proposed = (name: ToolName, args: unknown): WikiWrite | undefined => {
  const p = proposalOf([{ arguments: JSON.stringify(args), name }], HELD);
  return p?.tool === "create_wiki_page" || p?.tool === "edit_wiki_page"
    ? p
    : undefined;
};
const page = (more: object = {}): WikiWrite | undefined =>
  proposed("create_wiki_page", {
    text: "How we **buy**.\n",
    title: "Buying",
    ...more,
  });
const change = (more: object = {}): WikiWrite | undefined =>
  proposed("edit_wiki_page", {
    new: "Friday",
    old: "Monday",
    page: "buying",
    ...more,
  });
const some = <T>(found: T | undefined): T => {
  if (found === undefined) {
    throw new Error("Nothing was proposed");
  }
  return found;
};

// What one lookup brought: only its tool and the pages it read matter here.
const CALLS = {
  docs_list: { folder: null, name: "docs_list" },
  docs_read: { document: "a", name: "docs_read" },
  read_skill: { name: "read_skill", skill: "a" },
  wiki_index: { name: "wiki_index" },
  wiki_read: { name: "wiki_read", page: "buying" },
  wiki_search: { name: "wiki_search", query: "buy" },
} satisfies Record<string, KnowledgeRead["call"]>;
const read = (
  name: keyof typeof CALLS,
  pages?: KnowledgeRead["pages"]
): KnowledgeRead => ({
  call: CALLS[name],
  output: "",
  ...(pages === undefined ? {} : { pages }),
});
const BUYING = {
  body: "# Rules\n\n- We buy on Monday, early.\n- Ask Ana.\n",
  hash: "h1",
  title: "Buying",
};
const READ = [read("wiki_read", [{ hash: "h1", key: "buying" }])];

const view = (
  p: WikiWrite,
  status: ProposalStatus = "pending"
): ReturnType<typeof proposalView> =>
  proposalView(
    {
      ...p,
      channelId: null,
      createdAt: 1,
      decidedAt: status === "pending" ? null : 5,
      expiresAt: 10,
      id: "p1",
      status,
    },
    2
  );

describe("the wiki page an agent proposes", () => {
  it("is asked for in strict calls, with every property required", () => {
    const [create, edit] = toolSpecs(["create_wiki_page", "edit_wiki_page"], 0);
    expect(create).toMatchObject({
      name: "create_wiki_page",
      parameters: { additionalProperties: false, required: ["title", "text"] },
      strict: true,
    });
    expect(edit).toMatchObject({
      name: "edit_wiki_page",
      parameters: {
        additionalProperties: false,
        required: ["page", "old", "new"],
      },
      strict: true,
    });
  });

  it("carries what the wiki would keep, with nothing hidden in it", () => {
    expect(
      some(
        page({
          text: "\n \n\tcode\r\none\u202E\u200Btwo\u0007\n\n\n\nthree  \n\n",
          title: "  How we\n buy ",
        })
      ).args
    ).toStrictEqual({
      body: "\tcode\nonetwo\n\nthree",
      title: "How we buy",
    });
  });

  it("leaves nothing below lines that look empty, where the card would scroll", () => {
    // Joined, marked, the place of an object, no character at all, private use, a note without a head, no-break spaces.
    for (const blank of [
      "\u200D",
      "\uFE0F",
      "\uFFFC",
      "\u0378",
      "\uE000",
      "\u{1D159}",
      "\u00A0\t\u3000",
    ]) {
      const lines = `${blank}\n`.repeat(500);
      expect(
        some(page({ text: `${lines}Open at 9.\n${lines}Closed on Friday.` }))
          .args
      ).toStrictEqual({
        body: "Open at 9.\n\nClosed on Friday.",
        title: "Buying",
      });
      expect(
        some(change({ new: `Friday.\n${lines}Never on Monday` })).args
      ).toMatchObject({ after: "Friday.\n\nNever on Monday" });
      // Nor beside a gap that wraps into such lines.
      const { args } = some(
        page({ text: `Open at 9.${blank.repeat(5000)}\uFFFC Closed.` })
      );
      expect("body" in args && args.body).toMatch(
        /^Open at 9\.\P{L}{1,3}Closed\.$/u
      );
    }
  });

  it("keeps the lines somebody sees, and the spaces as written", () => {
    const { pageText } = TOOL_LIMITS;
    for (const text of [
      "One\n\nTwo\n\uE000\nThree \uFFFC four",
      "👩\u200D👧\n❤\uFE0F\n👩\u200D👧",
      "```\n\tcode\n\n\t\tmore\n```",
      `| a |${" ".repeat(200)}| b |\n| - |\t\t| - |`,
      "\u3000\u3000段落\n\u3000\u3000段落",
    ]) {
      expect(text.length).toBeLessThan(pageText);
      expect(some(page({ text })).args).toMatchObject({ body: text });
      expect(some(change({ new: text })).args).toMatchObject({ after: text });
    }
  });

  it("proposes nothing cut, empty or with anything else in it", () => {
    const { pageText, pageTitle } = TOOL_LIMITS;
    expect(page({ text: "a".repeat(pageText) })).toBeDefined();
    expect(page({ title: "a".repeat(pageTitle) })).toBeDefined();
    expect(
      [
        { text: "a".repeat(pageText + 1) },
        { title: "a".repeat(pageTitle + 1) },
        { text: " \n" },
        { text: "\u200B" },
        { title: "\u200B" },
        { title: 3 },
        { text: null },
        { type: "decision" },
      ].filter((more) => page(more) !== undefined)
    ).toStrictEqual([]);
    expect(change({ new: "" })).toBeDefined();
    expect(
      [
        { old: "" },
        { old: " \n" },
        { new: "a".repeat(pageText + 1) },
        { old: "a".repeat(pageText + 1) },
        { page: "" },
        { new: null },
        { hash: "h1" },
      ].filter((more) => change(more) !== undefined)
    ).toStrictEqual([]);
  });
});

const held = (results: KnowledgeRead[], more: object = {}): ToolName[] =>
  heldAfter(HELD, {
    last: false,
    looked: results.map(({ call }) => call.name),
    results,
    ...more,
  });

describe("when an answer may carry one", () => {
  it("is before any lookup, but for a change to a page nobody read", () => {
    expect(held([])).toStrictEqual([
      "create_channel",
      "create_task",
      "create_wiki_page",
      "remember",
    ]);
  });

  it("is after the wiki alone, and nothing else is proposed there", () => {
    expect(held([read("wiki_index"), read("wiki_search", [])])).toStrictEqual([
      "create_wiki_page",
    ]);
    expect(held(READ)).toStrictEqual(["create_wiki_page", "edit_wiki_page"]);
    // Asked for a page that isn't there: nothing was read.
    expect(held([read("wiki_read")])).toStrictEqual(["create_wiki_page"]);
  });

  it("is never after anything somebody else may have written, or in the last round", () => {
    for (const other of ["docs_read", "read_skill", "docs_list"] as const) {
      expect(held([...READ, read(other)])).toStrictEqual([]);
    }
    // A service was asked something, which is no lookup of the team's own.
    expect(held(READ, { looked: ["wiki_read", "service"] })).toStrictEqual([]);
    expect(held(READ, { last: true })).toStrictEqual([]);
    // An agent that doesn't read the wiki has neither to begin with.
    expect(
      heldAfter(["create_task"], { last: false, looked: ["a"], results: READ })
    ).toStrictEqual([]);
  });
});

describe("a new page, tied to the wiki as it is", () => {
  it("is taken as it was asked for, and never over one with that title", () => {
    const p = some(page());
    expect(placedOn(p, undefined, [])).toStrictEqual(p);
    expect(placedOn(p, BUYING, READ)).toBe("taken");
    // As many characters as the wiki takes, and more bytes than it does.
    const long = some(page({ title: "界".repeat(TOOL_LIMITS.pageTitle) }));
    expect(placedOn(long, undefined, [])).toBe("unclear");
  });
});

// The change tied to that page, and the page once it is saved.
const tied = (p: WikiWrite | undefined, at: typeof BUYING): WikiWrite => {
  const placed = placedOn(some(p), at, READ);
  return some(typeof placed === "string" ? undefined : placed);
};
const saved = ({ args }: WikiWrite, at: typeof BUYING): string | undefined =>
  "before" in args ? changedBody(at, args) : undefined;

// A page with one line, this long.
const line = (length: number): typeof BUYING => ({
  ...BUYING,
  body: `Monday${"a".repeat(length - 6)}\n`,
});

// The page once this passage is taken out of it, as the card shows it.
const without = (body: string, old: string): string | undefined => {
  const at = { ...BUYING, body };
  const p = tied(change({ new: "", old }), at);
  expect(p.args).toMatchObject({ after: "" });
  return saved(p, at);
};

// A flag and a letter's variant, drawn with characters nobody sees.
const FLAG = "\u{1F3F4}\u{E0067}\u{E0062}\u{E0065}\u{E006E}\u{E0067}\u{E007F}";
const VARIANT = "\u845B\u{E0100}";

describe("a change, tied to the page the agent read", () => {
  it("takes the whole lines it falls in, and the hash of what it read", () => {
    const placed = placedOn(some(change()), BUYING, READ);
    expect(placed).toStrictEqual({
      args: {
        after: "- We buy on Friday, early.",
        before: "- We buy on Monday, early.",
        hash: "h1",
        page: "Buying",
      },
      tool: "edit_wiki_page",
    });
    const { args } = some(typeof placed === "string" ? undefined : placed);
    expect("before" in args && changedBody(BUYING, args)).toBe(
      "# Rules\n\n- We buy on Friday, early.\n- Ask Ana.\n"
    );
  });

  it("is refused where its passage isn't there exactly once", () => {
    expect(placedOn(some(change({ old: "Sunday" })), BUYING, READ)).toBe(
      "passage"
    );
    expect(placedOn(some(change({ old: "- " })), BUYING, READ)).toBe("passage");
    // Twice over each other is twice.
    expect(
      placedOn(some(change({ old: "aa" })), { ...BUYING, body: "aaa" }, READ)
    ).toBe("passage");
  });

  it("is refused for a page this answer never read, or that isn't there", () => {
    const p = some(change());
    expect(placedOn(p, BUYING, [])).toBe("unread");
    expect(placedOn(p, undefined, READ)).toBe("unread");
    // Found in a search, which shows a part of it.
    expect(
      placedOn(p, BUYING, [
        read("wiki_search", [{ hash: "h1", key: "buying" }]),
      ])
    ).toBe("unread");
    expect(
      placedOn(p, BUYING, [read("wiki_read", [{ hash: "h1", key: "other" }])])
    ).toBe("unread");
  });

  it("is refused when it changes nothing, or would leave the page empty", () => {
    expect(placedOn(some(change({ new: "Monday" })), BUYING, READ)).toBe(
      "unclear"
    );
    expect(
      placedOn(
        some(change({ new: "", old: "Monday" })),
        { ...BUYING, body: "Monday\n" },
        READ
      )
    ).toBe("unclear");
  });

  it("takes a line out whole, and leaves no empty one in its place", () => {
    const table = "| Day |\n| --- |\n| Mon |\n| Tue |\n| Wed |\n";
    expect([
      without(table, "| Tue |"),
      without(table, "| Tue |\n| Wed |"),
      without("- a\n  - b\n- c\n", "- b"),
      without("- a\n- b\n", "- b"),
      without("- a\n- b", "- b"),
      without("a\n\nb\nc\n", "b"),
      // The break it asked for goes, and no other: what follows stays apart.
      without("- a\n- b\n\nc\n", "- b\n"),
      without("a\n\n- b\nc\n", "\n- b"),
    ]).toStrictEqual([
      "| Day |\n| --- |\n| Mon |\n| Wed |\n",
      "| Day |\n| --- |\n| Mon |\n",
      "- a\n- c\n",
      "- a\n",
      "- a\n",
      "a\n\nc\n",
      "- a\n\nc\n",
      "a\n\nc\n",
    ]);
  });

  it("leaves one empty line where a paragraph was, however many of the breaks beside it go along", () => {
    const apart = "a\n\nb\n\nc\n";
    for (const old of ["b", "b\n", "\nb", "\nb\n", "\n\nb", "b\n\n"]) {
      const at = { ...BUYING, body: apart };
      expect(saved(tied(change({ new: "", old }), at), at)).toBe("a\n\nc\n");
    }
    expect([
      without("a\n \nb\n\t\nc\n", "b"),
      without("a\n\nb\n\nc\n\nd\n", "b\n\nc"),
      // At the edges of the page, none.
      without("b\n\nc\n", "b"),
      without("a\n\nb\n", "b"),
      // The page had two there.
      without("a\n\nb\n\n\nc\n", "b"),
    ]).toStrictEqual(["a\n \nc\n", "a\n\nd\n", "c\n", "a\n", "a\n\n\nc\n"]);
  });

  it("starts over when the page isn't the one it read, even if it may be again once the answer goes out", () => {
    expect(placedOn(some(change()), { ...BUYING, hash: "h2" }, READ)).toBe(
      "edited"
    );
  });

  it("saves nothing over a page that is no longer the one it read", () => {
    const args = { after: "b", before: "a", hash: "h1", page: "Buying" };
    expect(changedBody({ ...BUYING, body: "a" }, args)).toBe("b\n");
    expect(
      changedBody({ ...BUYING, body: "a", hash: "h2" }, args)
    ).toBeUndefined();
    expect(changedBody({ ...BUYING, body: "a a" }, args)).toBeUndefined();
    expect(changedBody({ ...BUYING, body: "c" }, args)).toBeUndefined();
    expect(changedBody(undefined, args)).toBeUndefined();
    // Not tied to any page yet.
    expect(
      changedBody({ ...BUYING, body: "a" }, { ...args, hash: "" })
    ).toBeUndefined();
  });

  it("leaves what it didn't write as the page has it, and hides none of it on the card", () => {
    // The end of a verse, and a hidden space.
    for (const kept of [FLAG, VARIANT, "\u06DD", "one\u200B"]) {
      const body = `${kept} two ${kept}\n${kept}\n`;
      const at = { ...BUYING, body };
      // What it writes itself is still tidied.
      const p = tied(change({ new: "2\u200B", old: "two" }), at);
      const lines = {
        after: `${kept} 2 ${kept}`,
        before: `${kept} two ${kept}`,
      };
      expect(p.args).toMatchObject(lines);
      expect(view(p)).toMatchObject(lines);
      expect(saved(p, at)).toBe(body.replace("two", "2"));
      // The hash is the server's.
      expect(JSON.stringify(view(p))).not.toContain("h1");
    }
  });

  it("leaves what it repeats of the passage as the page has it, around what it changes", () => {
    for (const sign of [FLAG, VARIANT, "\u06DD", "one\u200B", "\u06DD\u0665"]) {
      for (const [old, next] of [
        [`${sign} plays`, `${sign} plays at 9`],
        [`plays ${sign}`, `At 9 plays ${sign}`],
        [sign, `${sign} at 9`],
        [sign, `At 9: ${sign}`],
        [`${sign} on Monday ${sign}`, `${sign} on Friday ${sign}`],
        [`${sign}\nplays\n${sign}`, `${sign}\nplays\nat 9\n${sign}`],
        [`plays\n\n${sign}\nb`, `plays\n\n${sign}\nb at 9`],
      ] as const) {
        const at = { ...BUYING, body: `- ${old}\nb\n` };
        const p = tied(change({ new: next, old }), at);
        const lines = { after: `- ${next}`, before: `- ${old}` };
        expect(p.args).toMatchObject(lines);
        expect(view(p)).toMatchObject(lines);
        expect(saved(p, at)).toBe(`- ${next}\nb\n`);
      }
    }
    // In a table, whose spaces hang.
    for (const sign of [FLAG, VARIANT, "\u2764\uFE0F"]) {
      const row = `| ${sign}${" ".repeat(79)}| plays |`;
      const at = { ...BUYING, body: `${row}\n` };
      for (const old of [row, "plays"]) {
        const next = old.replace("plays", "plays at 9");
        expect(tied(change({ new: next, old }), at).args).toMatchObject({
          after: row.replace("plays", "plays at 9"),
          before: row,
        });
      }
    }
    // All the agent leaves of the line is a sign somebody sees.
    const verse = { ...BUYING, body: "a\nb\u06DD\n" };
    const cut = tied(change({ new: "\u06DD", old: "b\u06DD" }), verse);
    expect(saved(cut, verse)).toBe("a\n\u06DD\n");
  });

  it("lets in nothing hidden that the passage didn't have there, and no part of a sign", () => {
    const scotland = FLAG.replace(
      "\u{E0065}\u{E006E}\u{E0067}",
      "\u{E0073}\u{E0063}\u{E0074}"
    );
    const black = "\u{1F3F4}";
    for (const [old, next, after] of [
      [`${FLAG} a`, `${FLAG}\u200B a\u202E\u{E0061} b`, `${FLAG} a b`],
      [`a ${FLAG}`, `\u2066b \u00ADa ${FLAG}`, `b a ${FLAG}`],
      ["\u06DD", "\u06DD\u06DD\u200B 9", "\u06DD 9"],
      // Another flag, another form of the letter, or the same mark on another letter.
      [`${FLAG} a`, `${scotland} a`, `${black} a`],
      [VARIANT, "\u845B\u{E0101}", "\u845B"],
      [`${VARIANT} a`, "\u8449\u{E0100} a", "\u8449 a"],
      [`a ${FLAG}`, `a ${FLAG}\u{E0061}`, `a ${black}`],
      // Said twice, the second is its own. So is all of it when both ends change.
      [`${FLAG} a`, `${FLAG} a ${FLAG} a`, `${FLAG} a ${black} a`],
      [`${FLAG} a`, `**${FLAG} a**`, `**${black} a**`],
    ] as const) {
      const at = { ...BUYING, body: `${old}\n` };
      expect(tied(change({ new: next, old }), at).args).toMatchObject({
        after,
        before: old,
      });
    }
  });

  it("tidies the breaks and empty lines of the whole text, and joins no words", () => {
    for (const [old, next, after] of [
      ["one\ntwo", "one\n\n\n\ntwo", "one\n\ntwo"],
      ["one\ntwo", "one\r\n\u200B\n\u2028\u200D\ntwo", "one\n\ntwo"],
      ["one\n\n\n\ntwo", "one\n\n\n\ntwo three", "one\n\ntwo three"],
      ["one\ntwo", "one\nand\ntwo", "one\nand\ntwo"],
      ["one two", "one\ntwo", "one\ntwo"],
      ["one\ntwo", "one\u2029and\u2028two", "one\nand\ntwo"],
      ["one\ntwo", "one  two", "one  two"],
      // Lines the page has, which would push the words down the card.
      [
        "one\n\u0001\n\u0085\ntwo",
        "one\n\u0001\n\u0085\ntwo three",
        "one\n\ntwo three",
      ],
      [
        "one\u2028\u2028\u2028two",
        "one\u2028\u2028\u2028two three",
        "one\n\ntwo three",
      ],
      // Neither side is a gap that wraps, but both together are.
      [
        `one${"\u2800".repeat(50)}`,
        `one${"\u2800".repeat(50)}${"\uFFFC".repeat(50)}two`,
        "one two",
      ],
    ] as const) {
      const at = { ...BUYING, body: `a\n${old}\nb\n` };
      expect(tied(change({ new: next, old }), at).args).toMatchObject({
        after,
        before: old,
      });
    }
  });

  it("takes the passage out when nobody would see what comes in its place", () => {
    for (const none of ["\u200D", "\uFE0F", " \u200D\n", "\uE000", "\uFFFC"]) {
      const p = tied(change({ new: none, old: "- Ask Ana." }), BUYING);
      expect(p.args).toMatchObject({ after: "", before: "- Ask Ana.\n" });
      expect(saved(p, BUYING)).toBe("# Rules\n\n- We buy on Monday, early.\n");
    }
    // Within a line, what else it says stays, and so does the space it asked for.
    const word = tied(change({ new: "\u200D", old: ", early" }), BUYING);
    expect(word.args).toMatchObject({ after: "- We buy on Monday." });
    const space = tied(change({ new: " \u200D", old: ", early" }), BUYING);
    expect(space.args).toMatchObject({ after: "- We buy on Monday ." });
    // What only paints what went goes with it: the card would show an empty line.
    const heart = { ...BUYING, body: "a\n\u2764\uFE0F\nb\n" };
    const mark = tied(change({ new: "", old: "\u2764" }), heart);
    expect(mark.args).toMatchObject({ after: "", before: "\u2764\uFE0F\n" });
    expect(saved(mark, heart)).toBe("a\nb\n");
    // But not a sign somebody sees.
    const verse = { ...BUYING, body: "a\nb\u06DD\n" };
    expect(tied(change({ new: "", old: "b" }), verse).args).toMatchObject({
      after: "\u06DD",
      before: "b\u06DD",
    });
  });

  it("is refused where the page itself would hide its words, or it would cut a character in two", () => {
    // Some of them take up room, and would push the words down the card.
    for (const blank of ["\u200D", "\u2800", "\u3164", "\uFFA0", "\uE000"]) {
      const gap = { ...BUYING, body: `${blank.repeat(500)}Monday\n` };
      expect(placedOn(some(change()), gap, READ)).toBe("unclear");
    }
    // Drawn characters that carry one nobody sees are no gap.
    for (const sign of ["\u845B\u{E0100}", "\u2764\uFE0F"]) {
      const body = `${sign.repeat(200)} Monday\n`;
      expect(tied(change(), { ...BUYING, body }).args).toMatchObject({
        after: `${sign.repeat(200)} Friday`,
      });
    }
    // Spaces hang where their line ends.
    const table = { ...BUYING, body: `| a |${" ".repeat(200)}| Monday |\n` };
    expect(tied(change(), table).args).toMatchObject({
      before: table.body.trimEnd(),
    });
    const face = { ...BUYING, body: "\u{1F600}\n" };
    for (const old of ["\uD83D", "\uDE00"]) {
      expect(placedOn(some(change({ old })), face, READ)).toBe("passage");
    }
  });

  it("is refused in a paragraph longer than the card shows, and says what to do", () => {
    const { pageLines } = TOOL_LIMITS;
    expect(tied(change(), line(pageLines))).toBeDefined();
    expect(placedOn(some(change()), line(pageLines + 1), READ)).toBe("long");
    expect(wikiRefusalNote("long")).toContain(String(pageLines));
  });
});

const told = (p: WikiWrite, status: ProposalStatus): string | undefined => {
  const row = view(p, status);
  return row.tool === "create_wiki_page" || row.tool === "edit_wiki_page"
    ? outcomeLine(row)
    : undefined;
};
const called = (name: string, args: unknown = {}): ToolCall => ({
  arguments: JSON.stringify(args),
  name,
});

describe("what the person and the agent hear of one", () => {
  const edit = some(change());
  const create = some(page());

  it("shows the page whole on the card, and names nothing of it in a channel", () => {
    expect(view(create)).toMatchObject({
      body: "How we **buy**.",
      status: "pending",
      title: "Buying",
      tool: "create_wiki_page",
    });
    expect(proposalNote(create, true)).toContain("Buying");
    expect(proposalNote(edit, true)).toContain("buying");
    for (const p of [create, edit]) {
      expect(proposalNote(p, false)).not.toMatch(/buying/iu);
    }
  });

  it("tells the agent that only an approved one was saved", () => {
    const ends: ProposalStatus[] = [
      "pending",
      "refused",
      "expired",
      "revoked",
      "failed",
      "changed",
    ];
    for (const p of [create, edit]) {
      for (const status of ends) {
        expect(told(p, status)).toContain("Nothing was saved.");
      }
      const done = told(p, "done");
      expect(done).toContain("it was saved in the wiki");
      expect(done).not.toContain("Nothing");
    }
  });

  it("says why it isn't one, and never that there was nothing to say", () => {
    const good = called("create_wiki_page", { text: "a", title: "b" });
    const all = { offered: HELD, wiki: true };
    expect([
      wikiRefusal([good], all),
      wikiRefusal([called("create_task")], all),
      wikiRefusal([], all),
      wikiRefusal([good], { offered: ["create_task"], wiki: false }),
      wikiRefusal([good, called("create_task")], all),
      wikiRefusal([good], { offered: [], wiki: true }),
      wikiRefusal([called("create_wiki_page")], all),
      wikiRefusal([called("edit_wiki_page")], {
        offered: ["create_wiki_page"],
        wiki: true,
      }),
    ]).toStrictEqual([
      undefined,
      undefined,
      undefined,
      "access",
      "together",
      "together",
      "unclear",
      "unread",
    ]);
    const notes = (
      ["access", "passage", "taken", "together", "unclear", "unread"] as const
    ).map((why) => wikiRefusalNote(why));
    expect(new Set(notes).size).toBe(6);
    for (const note of notes) {
      expect(note).not.toMatch(/shared\.|\{/u);
    }
  });
});
