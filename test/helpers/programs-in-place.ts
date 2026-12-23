// Loaded with `node --import` into a server a test starts in its container
// (test/postgres-web-ai-accounts-ui.test.ts), never into a real one. It answers
// the server's downloads of Claude Code, Codex and Grok Build with stand-ins,
// FAKE_CLAUDE, FAKE_CODEX and FAKE_GROK, and has the built server expect those files' hashes and
// sizes. All else is the server's own: it fetches, unpacks, checks, confines
// and runs them as it would the published ones.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { zstdCompressSync } from "node:zlib";

const standIn = (file = "") => {
  const bytes = readFileSync(file);
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  return { bytes, release: `sha256: "${sha256}",$<gap>size: ${bytes.length}` };
};
const claude = standIn(process.env.FAKE_CLAUDE);
const codex = standIn(process.env.FAKE_CODEX);
const grok = standIn(process.env.FAKE_GROK);
// The three programs, for both processors.
const RELEASES = 6;
const original = globalThis.fetch;
const local = /^http:\/\/127\.0\.0\.1:\d+\//u;

registerHooks({
  load: (url, context, nextLoad) => {
    const loaded = nextLoad(url, context);
    if (!url.endsWith("/out/main/server.js")) {
      return loaded;
    }
    const source = readFileSync(new URL(url), "utf-8");
    let found = 0;
    const expected = source.replaceAll(
      /sha256: "[0-9a-f]{64}",(?<gap>\s+)size: \d+(?=,\s+url: `\$\{(?<from>\w+)\})/gu,
      (_all, gap: string, from: string) => {
        found += 1;
        const { release } =
          { CODEX_FROM: codex, GROK_FROM: grok }[from] ?? claude;
        return release.replace("$<gap>", gap);
      }
    );
    if (found !== RELEASES) {
      throw new Error("The built server names other releases than these three");
    }
    return { ...loaded, source: expected };
  },
});

globalThis.fetch = async (input, init) => {
  const address = input instanceof Request ? input.url : String(input);
  if (address.startsWith("https://downloads.claude.ai/")) {
    return new Response(claude.bytes);
  }
  if (address.startsWith("https://github.com/openai/codex/")) {
    return new Response(zstdCompressSync(codex.bytes));
  }
  if (address.startsWith("https://x.ai/cli/")) {
    return new Response(grok.bytes);
  }
  if (!local.test(address)) {
    throw new Error("This test server reaches no one outside this machine");
  }
  return await original(input, init);
};
process.stdout.write("[test] stand-ins of Claude Code, Codex and Grok Build\n");
