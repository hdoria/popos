import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { describe, expect, it } from "vitest";

import { voiceConfig } from "../src/server/voice-config";

const TOKEN = "k".repeat(32);
const GOOD = {
  TUCANO_LIVEKIT_URL: "http://10.0.0.2:7880",
  TUCANO_VOICE_TOKEN: TOKEN,
  TUCANO_VOICE_URL: "http://10.0.0.2:7890",
};

describe("the settings of calls", () => {
  it("offers no calls without any of them", () => {
    expect(voiceConfig({})).toBeUndefined();
    expect(voiceConfig({ TUCANO_VOICE_URL: "  " })).toBeUndefined();
  });

  it("reads the two addresses and the token, from the setting or a file", () => {
    const file = path.join(mkdtempSync(path.join(tmpdir(), "voice-")), "token");
    writeFileSync(file, `${TOKEN}\n`);
    const { TUCANO_VOICE_TOKEN: _token, ...rest } = GOOD;
    for (const env of [GOOD, { ...rest, TUCANO_VOICE_TOKEN_FILE: file }]) {
      const config = voiceConfig(env);
      expect(config?.token).toBe(TOKEN);
      expect(config?.service.href).toBe("http://10.0.0.2:7890/");
      expect(config?.livekit.href).toBe("http://10.0.0.2:7880/");
    }
  });

  it("gives agents a voice only with a token of the voice service's own", () => {
    expect(voiceConfig(GOOD)?.bridge).toBeUndefined();
    const bridge = "b".repeat(32);
    const file = path.join(mkdtempSync(path.join(tmpdir(), "voice-")), "token");
    writeFileSync(file, `${bridge}\n`);
    for (const env of [
      { ...GOOD, TUCANO_VOICE_BRIDGE_TOKEN: bridge },
      { ...GOOD, TUCANO_VOICE_BRIDGE_TOKEN_FILE: file },
    ]) {
      expect(voiceConfig(env)?.bridge).toBe(bridge);
    }
  });

  it.each([
    [{ TUCANO_VOICE_URL: undefined }, "TUCANO_VOICE_URL is missing"],
    [{ TUCANO_LIVEKIT_URL: undefined }, "TUCANO_LIVEKIT_URL is missing"],
    [{ TUCANO_VOICE_TOKEN: undefined }, "TUCANO_VOICE_TOKEN is missing"],
    [{ TUCANO_VOICE_TOKEN: "short" }, "TUCANO_VOICE_TOKEN must have at least"],
    [{ TUCANO_LIVEKIT_URL: "ws://10.0.0.2" }, "TUCANO_LIVEKIT_URL must be"],
    [
      { TUCANO_VOICE_URL: "http://me:hush@10.0.0.2" },
      "TUCANO_VOICE_URL must be",
    ],
    [{ TUCANO_VOICE_URL: "http://10.0.0.2/v1" }, "TUCANO_VOICE_URL must be"],
    [{ TUCANO_VOICE_TOKEN_FILE: "/x" }, "can't both be set"],
    [
      { TUCANO_VOICE_TOKEN: undefined, TUCANO_VOICE_TOKEN_FILE: "token" },
      "must be an absolute path",
    ],
    [
      { TUCANO_VOICE_TOKEN: undefined, TUCANO_VOICE_TOKEN_FILE: "/nowhere/x" },
      "names a file this server can't read",
    ],
    [
      { TUCANO_VOICE_BRIDGE_TOKEN: "short" },
      "TUCANO_VOICE_BRIDGE_TOKEN must have at least",
    ],
    [
      { TUCANO_VOICE_BRIDGE_TOKEN: TOKEN },
      "TUCANO_VOICE_BRIDGE_TOKEN must not be the same",
    ],
  ])("refuses %o and names the setting, never what it says", (change, why) => {
    const read = () => voiceConfig({ ...GOOD, ...change });
    expect(read).toThrow(why);
    expect(read).not.toThrow(/hush|short|kkkk/u);
  });
});
