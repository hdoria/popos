// Which people a message calls with @name: where each name is read, and what
// reading a long message costs. The rest of the rule is in people-roles.test.ts,
// team-rules.test.ts and team-round4.test.ts.
import { describe, expect, it, vi } from "vitest";

import { mentionedPeople } from "../src/core/person-mentions";
import type { Person } from "../src/shared/types";

const person = (id: string, name: string): Person => ({
  about: "",
  id,
  name,
  role: "member",
});
const everyone = [
  person("ana", "Ana"),
  person("teste", "Ana Teste"),
  person("joao", "João Lima"),
];
const called = (text: string): string[] =>
  mentionedPeople(text, everyone, []).map(({ id }) => id);

describe("the people a message calls", () => {
  it("reads each name in its own place, whatever accents, spaces, code and other @ come before it", () => {
    expect(
      called(
        "ação  é a@example.com @@ `@Ana` @ @João  Lima, e @Ana\t Te\u0301ste"
      )
    ).toStrictEqual(["joao", "teste"]);
    expect(called("@João @ab  é @ana testes")).toStrictEqual(["ana"]);
  });

  // It is read while the message is being sent. Counted, not timed.
  it("reads a message once, however many @ it has", () => {
    const text = `${"@ab ".repeat(20_000)}@Ana Teste`;
    const folds = vi.spyOn(String.prototype, "normalize");
    const found = called(text);
    let read = 0;
    for (const folded of folds.mock.contexts) {
      read += String(folded).length;
    }
    folds.mockRestore();
    expect(found).toStrictEqual(["teste"]);
    expect(read).toBeLessThan(2 * text.length);
  });
});
