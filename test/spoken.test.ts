import { describe, expect, it } from "vitest";

import { aloud, firstSentences, voiceHint } from "../src/core/spoken";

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
