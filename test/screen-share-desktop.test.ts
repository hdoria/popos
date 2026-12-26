// What is shared in a call, in a real Electron: how long the app keeps showing
// it, by what the page does with it. Needs a screen, and a Mac that lets the
// program that runs this see it: runs only with POSTGRES_PROOF=1, as the call
// from the desktop app does (postgres-calls-desktop.test.ts).
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";

import { build } from "vite";
import { afterAll, describe, expect, it } from "vitest";

const ready =
  process.env.POSTGRES_PROOF === "1" &&
  (process.platform !== "linux" || process.env.DISPLAY !== undefined);

describe.skipIf(!ready)("a window shared in a call", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "popos-screen-share-"));

  afterAll(() => {
    rmSync(dir, { force: true, recursive: true });
  });

  it("is shown while the page keeps any copy of it, and no longer", async () => {
    await build({
      build: {
        lib: {
          entry: path.join(import.meta.dirname, "helpers/screen-share-app.ts"),
          fileName: () => "main.cjs",
          formats: ["cjs"],
        },
        outDir: dir,
        rolldownOptions: { external: ["electron", /^node:/u] },
      },
      configFile: false,
      logLevel: "error",
    });
    const electron: unknown = createRequire(import.meta.url)("electron");
    const { ELECTRON_RUN_AS_NODE: _, ...env } = process.env;
    const told = execFileSync(
      String(electron),
      [path.join(dir, "main.cjs"), `--user-data-dir=${path.join(dir, "data")}`],
      { encoding: "utf-8", env, timeout: 90_000 }
    );
    const said: unknown = JSON.parse(
      /^SAID (?<json>.+)$/mu.exec(told)?.groups?.json ?? "null"
    );
    const shown = { inSight: [true], windows: 2 };
    const none = { inSight: [], windows: 0 };
    expect(said).toMatchObject({
      // The app's window closed under each question, and the next can be asked.
      closed: {
        camera: { left: 0, said: "false" },
        choice: { left: 0, said: "undefined" },
        choiceUp: { left: 0, said: "undefined" },
        notShared: { left: 0, said: "undefined" },
      },
      copyKept: { ...shown, copy: "live" },
      // The page got nothing before the sign was in sight.
      given: shown,
      letGo: none,
      // Right after they come up, neither a click nor a key picks anything.
      picks: {
        click: { picked: true, stayed: false },
        clickAtOnce: { picked: false, stayed: true },
        keys: { picked: true, stayed: false },
        keysAtOnce: { picked: false, stayed: true },
      },
      signCrashed: { ...none, copy: "ended" },
      stopped: { ...none, copy: "ended" },
      taken: shown,
      ...(process.platform === "darwin"
        ? {
            afterSlides: shown,
            // The sign is over another app that fills the screen.
            behindSlides: { ...shown, copy: "live" },
            hidden: { ...none, copy: "ended" },
            hiddenMeanwhile: { ...none, copy: "ended", hid: true },
          }
        : {}),
    });
  }, 120_000);
});
