// Loaded with `node --import` into a server a test starts in its container
// (test/postgres-web-ai-accounts-ui.test.ts), never into a real one. It answers
// the server's download of Claude Code with a stand-in, FAKE_CLAUDE, and has the
// built server expect that file's hash and size. All else is the server's own:
// it fetches, checks, confines and runs it as it would the published one.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";

const bytes = readFileSync(process.env.FAKE_CLAUDE ?? "");
const hash = createHash("sha256").update(bytes).digest("hex");
const original = globalThis.fetch;
const local = /^http:\/\/127\.0\.0\.1:\d+\//u;

registerHooks({
  load: (url, context, nextLoad) => {
    const loaded = nextLoad(url, context);
    if (!url.endsWith("/out/main/server.js")) {
      return loaded;
    }
    const source = readFileSync(new URL(url), "utf-8");
    const expected = source.replaceAll(
      /sha256: "[0-9a-f]{64}",(?<gap>\s+)size: \d+/gu,
      `sha256: "${hash}",$<gap>size: ${bytes.length}`
    );
    if (expected === source) {
      throw new Error("The built server names no release of Claude Code");
    }
    return { ...loaded, source: expected };
  },
});

globalThis.fetch = async (input, init) => {
  const address = input instanceof Request ? input.url : String(input);
  if (address.startsWith("https://downloads.claude.ai/")) {
    return new Response(bytes);
  }
  if (!local.test(address)) {
    throw new Error("This test server reaches no one outside this machine");
  }
  return await original(input, init);
};
process.stdout.write("[test] a stand-in of Claude Code\n");
