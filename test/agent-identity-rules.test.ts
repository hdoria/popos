// What an agent's role and look may be, before anything is stored (src/core/postgres/agent-identity.ts).
import { describe, expect, it } from "vitest";

import { cleanLook } from "../src/core/agent-look";
import { identityOf } from "../src/core/postgres/agent-identity";
import { toAgent } from "../src/shared/agents";

describe(identityOf, () => {
  it("keeps a role on one line, without what nobody can see", () => {
    expect(
      identityOf({ role: "  Answers\n sup\u0000pliers\u200B\u202E " }).role
    ).toBe("Answers suppliers");
  });

  it("refuses a color that is not text, even when it reads as one", () => {
    expect(() =>
      identityOf({ look: { color: "sky", customColor: ["#ffffff"] } })
    ).toThrow("not valid");
  });
});

describe(cleanLook, () => {
  it("drops a picture that is not text, even when it reads as one", () => {
    const look: object = { picture: ["data:image/png;base64,AAAA"] };
    expect(cleanLook(look)).not.toHaveProperty("picture.0");
  });
});

describe(toAgent, () => {
  it("keeps who the agent is, whatever its stored look says", () => {
    const look = { color: "rose", id: "other", name: "Other" } as const;
    const agent = toAgent(
      {
        createdAt: 1,
        handle: "desk",
        id: "a1",
        instructions: "",
        look,
        name: "Desk",
        updatedAt: 1,
        wiki: "none",
      },
      false
    );
    expect(agent).toMatchObject({ color: "rose", id: "a1", name: "Desk" });
  });
});
