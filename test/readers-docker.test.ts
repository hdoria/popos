// Readers that take all the memory of the server's container, with its base and the limits of deploy/compose.yaml: the
// system ends them, and never the server. Needs Docker and runs only with CONFINED_PROOF=1.
import { expect, test } from "vitest";

import { serverContainer } from "./helpers/server-container";

test.skipIf(process.env.CONFINED_PROOF !== "1")(
  "outlives readers that leave its container with no memory",
  async () => {
    const container = await serverContainer("readers-driver.ts");
    try {
      // And there is room for the next one.
      expect(container.run([], ["--memory-swap", "1g"])).toBe(
        '{"after":"read","lost":true}'
      );
    } finally {
      container.close();
    }
  },
  240_000
);
