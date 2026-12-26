// What reads a link for the wiki (src/server/read-document.ts), run here in place of its process: it goes only where it
// is told it may, and never to an address that isn't the public internet's.
import { once } from "node:events";
import { createServer } from "node:http";

import { expect, test, vi } from "vitest";

import { safeFetch } from "../src/core/safe-fetch";
import { read } from "../src/server/read-document";
import { readOne } from "../src/server/reader-process";
import { ANY_DESTINATION } from "../src/shared/destinations";

vi.mock(import("../src/server/reader-process"), async (original) => {
  const real = await original();
  return { ...real, readOne: vi.fn<typeof real.readOne>() };
});

vi.mock(import("../src/core/safe-fetch"), async (original) => {
  const real = await original();
  return {
    ...real,
    safeFetch: vi.fn<typeof real.safeFetch>(real.safeFetch),
  };
});

// What the file reads with once it is a process, taken before a test counts calls.
const [asProcess] = vi.mocked(readOne).mock.calls[0] ?? [];

test("downloads a page, and opens it only once its turn comes", async () => {
  const steps: string[] = [];
  vi.mocked(safeFetch).mockReturnValueOnce(async () => {
    steps.push("downloaded");
    return new Response("Notes", { headers: { "content-type": "text/plain" } });
  });
  const reached = async (step: string): Promise<void> => {
    await vi.waitUntil(() => steps.includes(step), { timeout: 20_000 });
  };
  // As its own process asks it.
  const asked = asProcess?.(
    { destinations: ANY_DESTINATION, url: "https://example.com/notes.txt" },
    async () => {
      steps.push("waits");
      await reached("its turn");
    }
  );
  const said = asked?.then((page) => {
    steps.push("opened");
    return page;
  });
  await reached("waits");
  // Nothing else keeps it: it would be opened by now.
  await new Promise((resolve) => {
    setTimeout(resolve, 100);
  });
  expect(steps).toStrictEqual(["downloaded", "waits"]);
  steps.push("its turn");
  await expect(said).resolves.toMatchObject({ text: "Notes" });
});

test("says only where a link would have gone when the team leaves it out", async () => {
  const asked = read({
    destinations: { domains: ["example.com"], restricted: true, revision: 1 },
    // No such name anywhere: asked for by mistake, it still reaches nothing.
    url: "https://other.invalid/private-path?token=private",
  });
  await expect(asked).resolves.toStrictEqual({ blocked: "other.invalid" });
});

test("says each place it was led through for a page, and never the whole address", async () => {
  const site = createServer((request, response) => {
    if (request.url?.startsWith("/from") === true) {
      response.writeHead(302, { location: `http://second.example:${port}/to` });
      response.end();
      return;
    }
    response.writeHead(200, { "content-type": "text/plain" }).end("Notes");
  }).listen(0, "127.0.0.1");
  await once(site, "listening");
  const at = site.address();
  const port = typeof at === "object" && at !== null ? at.port : 0;
  const real = await vi.importActual<typeof import("../src/core/safe-fetch")>(
    "../src/core/safe-fetch"
  );
  // The same, but for where the site of the test is.
  vi.mocked(safeFetch).mockImplementation((given) =>
    real.safeFetch({
      ...given,
      blocked: () => false,
      resolve: async () =>
        await Promise.resolve([{ address: "127.0.0.1", family: 4 }]),
      standardPortsOnly: false,
    })
  );
  const from = `first.example:${port}`;
  const to = `second.example:${port}`;
  const asked = async (domains: string[]): Promise<unknown> =>
    await read({
      destinations: { domains, restricted: true, revision: 1 },
      url: `http://${from}/from?token=private`,
    });
  await expect(asked([from, to])).resolves.toStrictEqual({
    led: [`http://${from}`, `http://${to}`],
    text: "Notes",
    title: "to",
  });
  await expect(asked([from])).resolves.toStrictEqual({ blocked: to });
  vi.mocked(safeFetch).mockImplementation(real.safeFetch);
  site.close();
});

// The last six pass for public in blockedAddress, which the desktop app keeps.
test.each([
  "127.0.0.1",
  "169.254.169.254",
  "168.63.129.16",
  "192.0.2.1",
  "[64:ff9b:1::1]",
  "[2001::1]",
  "[::ffff:0:a00:1]",
  "[fec0::1]",
])("never asks %s for a page", async (host) => {
  const asked = read({
    destinations: ANY_DESTINATION,
    url: `http://${host}/`,
  });
  await expect(asked).rejects.toThrow(/rede interna/u);
});
