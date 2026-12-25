// Docker on a Mac runs in a virtual machine that forwards each published port. When that forwarding breaks, PostgreSQL
// runs but nothing reaches it. A stand-in `docker` starts nothing, so the port it was given refuses every connection.
import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { pauseBetweenTries } from "./helpers/postgres-forwarding";
import { ensureRoot, prepareProof } from "./helpers/postgres-proof";

const STAND_IN = `#!/bin/sh
case "$1 $2" in
  "container inspect") echo "Error: No such container" >&2; exit 1 ;;
  "volume inspect") echo "$STAND_IN_PROOF" ;;
  exec\\ *)
    echo asked >> "$STAND_IN_DIR/$2.asked"
    [ "$(wc -l < "$STAND_IN_DIR/$2.asked")" -le "$STAND_IN_ANSWERS" ] ;;
esac
`;

// The waits below last up to 90 s, so the clock runs faster than the machine's.
const hurry = (times: number): void => {
  const { now } = Date;
  const start = now();
  vi.spyOn(Date, "now").mockImplementation(() => {
    const passed = now() - start;
    return start + passed * times;
  });
};

describe.skipIf(process.platform === "win32")(
  "a server whose port refuses connections",
  () => {
    let root = "";

    beforeEach(() => {
      const dir = mkdtempSync(path.join(tmpdir(), "stand-in-"));
      writeFileSync(path.join(dir, "docker"), STAND_IN);
      chmodSync(path.join(dir, "docker"), 0o755);
      root = mkdtempSync(path.join(dir, "proof-"));
      vi.stubEnv("PATH", `${dir}${path.delimiter}${process.env.PATH ?? ""}`);
      vi.stubEnv("STAND_IN_DIR", dir);
      vi.stubEnv("STAND_IN_PROOF", ensureRoot(root).id);
    });

    afterEach(() => {
      vi.restoreAllMocks();
      vi.unstubAllEnvs();
    });

    it("says that Docker doesn't forward the port once PostgreSQL answers inside its container", async () => {
      vi.stubEnv("STAND_IN_ANSWERS", "99");
      hurry(20);
      await expect(prepareProof(root)).rejects.toThrow(
        /alpha answers inside its container, but 127\.0\.0\.1:\d+ refuses connections.*forward/u
      );
    }, 20_000);

    it.each([
      ["never answers inside its container", "0"],
      ["answered there only once", "1"],
    ])(
      "keeps waiting while PostgreSQL %s",
      async (_, answers) => {
        vi.stubEnv("STAND_IN_ANSWERS", answers);
        hurry(60);
        await expect(prepareProof(root)).rejects.toThrow(
          /alpha did not start in time/u
        );
      },
      20_000
    );

    describe("between tries", () => {
      const asked = vi.fn<(args: string[]) => Promise<string>>();

      // Three failed tries, with time for the container to be asked after the last two.
      const tries = async (code: string): Promise<void> => {
        const start = Date.now();
        const pause = pauseBetweenTries(asked, {
          container: "alpha-server",
          name: "alpha",
          port: 5432,
        });
        for (const after of [0, 11_000, 17_000]) {
          vi.spyOn(Date, "now").mockReturnValue(start + after);
          // oxlint-disable-next-line eslint/no-await-in-loop -- one try after the other
          await pause(Object.assign(new Error(code), { code }));
        }
      };

      beforeEach(() => {
        asked.mockReset().mockResolvedValue("");
      });

      it("asks the container when the port refuses", async () => {
        await expect(tries("ECONNREFUSED")).rejects.toThrow(
          /isn't forwarding/u
        );
        expect(asked).toHaveBeenCalledTimes(2);
      });

      it.each(["ECONNRESET", "ETIMEDOUT"])(
        "doesn't ask it after %s, which says nothing of the forwarding",
        async (code) => {
          await tries(code);
          expect(asked).not.toHaveBeenCalled();
        }
      );
    });
  }
);
