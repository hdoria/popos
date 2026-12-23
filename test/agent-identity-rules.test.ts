// What an agent's role and look may be, before anything is stored (src/core/postgres/agent-identity.ts).
import { describe, expect, it } from "vitest";

import { identityOf } from "../src/core/postgres/agent-identity";

describe(identityOf, () => {
  it("keeps a role on one line, without what nobody can see", () => {
    expect(
      identityOf({ role: "  Answers\n sup\u0000pliers\u200B\u202E " }).role
    ).toBe("Answers suppliers");
  });

  it("refuses a color or a picture that is not text, even when it reads as one", () => {
    for (const look of [
      { color: "sky", customColor: ["#ffffff"] },
      { color: "sky", picture: ["data:image/png;base64,AAAA"] },
    ]) {
      expect(() => identityOf({ look })).toThrow("not valid");
    }
  });
});
