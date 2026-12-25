// Readers that take what they may in the server's container, with its base and the limits of deploy/compose.yaml: there is
// room for them there, and in a smaller one the system ends them, and never the server. Needs Docker and runs only with
// CONFINED_PROOF=1.
import { expect, test } from "vitest";

import { serverContainer } from "./helpers/server-container";

test.skipIf(process.env.CONFINED_PROOF !== "1")(
  "has room for the readers in its container, and outlives them where there is none",
  async () => {
    const container = await serverContainer("readers-driver.ts");
    try {
      expect(container.run([], ["--memory-swap", "1g"])).toBe(
        '{"after":"read","lost":false}'
      );
      // And the next one is read.
      const small = ["--memory", "384m", "--memory-swap", "384m"];
      expect(container.run([], small)).toBe('{"after":"read","lost":true}');
    } finally {
      container.close();
    }
  },
  240_000
);
