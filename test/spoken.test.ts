import { describe, expect, it } from "vitest";

import {
  aloud,
  firstSentences,
  unlabeled,
  voiceHint,
} from "../src/core/spoken";

describe("written words as a voice says them", () => {
  it("drops what only a screen shows, and ends each line", () => {
    const written = [
      "## Resumo",
      "",
      "O **prazo** é `sexta`, veja [o contrato](https://example.com/a).",
      "- Falta a assinatura",
      "1. Falta o anexo",
      "",
      "| Item | Valor |",
      "| --- | --- |",
      "| Taxa | 10 |",
      "```sql",
      "SELECT 1;",
      "```",
      "https://example.com/b",
    ].join("\n");
    expect(aloud(written)).toBe(
      "Resumo. O prazo é sexta, veja o contrato. Falta a assinatura. Falta o anexo."
    );
  });

  it("says nothing of an answer that is only code", () => {
    expect(aloud("```\nx\n```")).toBe("");
  });

  it("keeps the whole sentences that fit, and says that it stopped", () => {
    expect(firstSentences("Um. Dois. Três.", 100)).toStrictEqual({
      cut: false,
      text: "Um. Dois. Três.",
    });
    expect(firstSentences("Um. Dois. Três.", 10)).toStrictEqual({
      cut: true,
      text: "Um. Dois.",
    });
    expect(firstSentences("abcdefghij", 4)).toStrictEqual({
      cut: true,
      text: "abcd",
    });
  });

  it.each([
    ["Clara", "feminine"],
    ["Ana Paula", "feminine"],
    ["Hugo", "masculine"],
    ["Financeiro", "masculine"],
  ])("guesses a voice for %s", (name, voice) => {
    expect(voiceHint(name)).toBe(voice);
  });
});

describe("an answer that begins with the person's name", () => {
  it.each([
    ["Ana Lima: Dá 42.", "Dá 42."],
    ["[[react: smile]] Ana Lima: Dá 42.", "[[react: smile]] Dá 42."],
    ["Ana Lima, dá 42.", "Ana Lima, dá 42."],
    ["Dá 42, Ana Lima: certo?", "Dá 42, Ana Lima: certo?"],
    ["Anabela chega às 15.", "Anabela chega às 15."],
    ["", ""],
  ])("says %j as %j", (written, said) => {
    expect(unlabeled(written, "Ana Lima")).toBe(said);
  });

  it("waits while the first words may still be the name, and takes nothing back", () => {
    const whole = "[[react: smile]] Ana Lima: Dá 42.";
    const said = Array.from(whole, (_, i) =>
      unlabeled(whole.slice(0, i + 1), "Ana Lima")
    ).filter((one) => one !== undefined);
    expect(said.at(-1)).toBe("[[react: smile]] Dá 42.");
    expect(
      said.filter((one, i) => !one.startsWith(said[i - 1] ?? ""))
    ).toStrictEqual([]);
  });
});
