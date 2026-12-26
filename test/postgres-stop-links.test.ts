// The server is told to stop while links of the wiki are being read and their
// site says nothing. The built server from outside, as whoever updates an
// installation has it: it ends with code 0 only once notices, WhatsApp, the
// database's connections and the installation's lock were put away, in that
// order (shutdown, src/server/index.ts). Its reader is the real one, led to a
// site of the test's own. Needs `npm run build` and Docker: runs only with
// POSTGRES_PROOF=1.
import { mkdtempSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { Server } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { PostgresPeople } from "../src/core/postgres/people";
import { INSTANCE_LOCK_APPLICATION } from "../src/server/instance-lock";
import { L, setLang } from "../src/shared/lang";
import { builtServer, builtServerReady } from "./helpers/built-server";
import type { BuiltServer } from "./helpers/built-server";
import { openPage, waitFor } from "./helpers/postgres-page";
import type { Page } from "./helpers/postgres-page";

// A public address, so the reader takes it. Nothing leaves this machine: `ledHere` changes where it goes.
const SLOW = "http://93.184.215.14/slow";
const MINUTE = 60_000;

interface Site {
  asked: () => number;
  http: Server;
  port: number;
}

// The site: it takes what it is asked, and never answers.
const silentSite = async (): Promise<Site> => {
  let asked = 0;
  const http = createServer(() => {
    asked += 1;
  });
  await new Promise<void>((resolve) => {
    http.listen(0, "127.0.0.1", resolve);
  });
  const at = http.address();
  if (at === null || typeof at === "string") {
    throw new Error("The site has no port");
  }
  return { asked: () => asked, http, port: at.port };
};

// What the server is started with, so that its readers ask this port instead of the address they are given. All the
// rest is as it is built.
const ledHere = (port: number): string => {
  const dir = mkdtempSync(path.join(tmpdir(), "pg-stop-links-"));
  const file = (name: string, text: string): string => {
    writeFileSync(path.join(dir, name), text);
    return pathToFileURL(path.join(dir, name)).href;
  };
  const reader = file(
    "reader.mjs",
    `import http from "node:http";
import { syncBuiltinESMExports } from "node:module";
const { request } = http;
http.request = (asked, told) => request({ ...asked, hostname: "127.0.0.1", lookup: undefined, port: ${port} }, told);
syncBuiltinESMExports();
`
  );
  const server = file(
    "server.mjs",
    `import child from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
const { spawn } = child;
child.spawn = (command, args, options) =>
  spawn(command, args?.at(-1)?.endsWith("read-document.js") ? [...args.slice(0, -1), "--import=${reader}", args.at(-1)] : args, options);
syncBuiltinESMExports();
`
  );
  return `--import=${server}`;
};

// What a call was answered: the words of its refusal.
const refusalOf = async (call: Promise<unknown>): Promise<string> => {
  try {
    await call;
    return "";
  } catch (error) {
    return error instanceof Error ? error.message : "";
  }
};

describe.skipIf(!builtServerReady)(
  "a server that stops while links are being read",
  () => {
    let server: BuiltServer;
    let site: Site;

    const pageOf = async (key = ""): Promise<Page> =>
      await openPage(server.url, { cookie: `tucano=${key}` });

    beforeAll(async () => {
      setLang("pt");
      site = await silentSite();
      server = await builtServer("Pomar");
      server.command("owner", "Ana Prado");
      await server.start({ NODE_OPTIONS: ledHere(site.port) });
    }, 300_000);

    afterAll(async () => {
      site?.http.closeAllConnections();
      site?.http.close();
      await server?.clean();
    }, 120_000);

    it(
      "lets go of them at once, tells whoever added them, and ends as it should",
      async () => {
        const people = new PostgresPeople(server.admin);
        const { rows } = await server.admin.query<{ id: string }>(
          "SELECT id FROM people WHERE role = 'owner'"
        );
        const owner = { id: rows[0]?.id ?? "" };
        const mine = await people.deviceKey(owner.id, "phone");
        const { code } = await people.createInvite(owner, { role: "member" });
        const joined = await people.join(code, "Bia");
        if ("error" in joined) {
          throw new Error(joined.error);
        }
        const first = await pageOf(mine?.key);
        const second = await pageOf(joined.key);

        // One whose site was asked, and another that stands in line behind it.
        const asked = refusalOf(first.call("wikiAddLink", { url: SLOW }));
        await waitFor("the site being asked", () => site.asked() === 1);
        // Of two by the same person one is refused at once, and by then the other was taken.
        const inLine = [1, 2].map(
          async () => await refusalOf(second.call("wikiAddLink", { url: SLOW }))
        );
        const busy = L("core.postgresWiki.linksBusy");
        await expect(Promise.race(inLine)).resolves.toBe(busy);

        const began = performance.now();
        const ended = await server.stop();
        const took = performance.now() - began;
        expect(ended).toBe(0);
        // It gives up at 20 s, and closes what is still open at 10.
        expect(took).toBeLessThan(10_000);
        const words = L("core.postgresWiki.linkCutShort");
        await expect(asked).resolves.toBe(words);
        const told = await Promise.all(inLine);
        expect(told.toSorted()).toStrictEqual([busy, words].toSorted());
        expect(first.ended() && second.ended()).toBeTruthy();
        expect(site.asked()).toBe(1);

        const left = await server.admin.query(
          "SELECT 1 FROM pg_stat_activity WHERE application_name = $1",
          [INSTANCE_LOCK_APPLICATION]
        );
        expect(left.rowCount).toBe(0);
        const saved = await server.admin.query("SELECT 1 FROM wiki_sources");
        expect(saved.rowCount).toBe(0);
      },
      2 * MINUTE
    );
  }
);
