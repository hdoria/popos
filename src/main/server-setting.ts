// The server this app opens on, when someone chose it before the person did:
// desktop.json in the app's data folder ({"server": "https://popos.example.com"},
// for whoever installs the app on a company's computers), or the address the
// build was made with (docs/desktop-client.md). None: the app asks.
import { readFileSync } from "node:fs";
import path from "node:path";

import { typedServer } from "../shared/server-address";

export const SETTING_FILE = "desktop.json";

export function chosenServer(
  dataDir: string,
  built: string
): string | undefined {
  try {
    const setting: unknown = JSON.parse(
      readFileSync(path.join(dataDir, SETTING_FILE), "utf-8")
    );
    if (
      typeof setting === "object" &&
      setting !== null &&
      "server" in setting &&
      typeof setting.server === "string"
    ) {
      return typedServer(setting.server) ?? typedServer(built);
    }
  } catch {
    // No such file, or one that isn't JSON: the build's address counts.
  }
  return typedServer(built);
}
