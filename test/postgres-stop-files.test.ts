// The server stops while a file of the wiki or of Documents waits for its
// turn, is being opened or was just read (src/core/postgres/documents-rules.ts
// bodyOf): it is let go of and leaves nothing behind, or it is saved. The
// readers wait as a server's do (src/server/document-reader.ts), and each says
// what a file has when the test tells it. The stop of the whole server, with
// its own reader, is in postgres-stop-links.test.ts. Only fabricated content.
// Run with POSTGRES_PROOF=1.
import {
  appendFileSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as wait } from "node:timers/promises";

import { Pool } from "pg";
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from "vitest";

import { readAttachments } from "../src/core/postgres/attachments";
import { PostgresChat } from "../src/core/postgres/chat";
import { DOCS_LOCK, PostgresDocuments } from "../src/core/postgres/documents";
import { WIKI_LOCK } from "../src/core/postgres/wiki";
import {
  documentReader,
  readersWaitOn,
  serverReadings,
} from "../src/server/document-reader";
import { turns } from "../src/server/opening-turns";
import type { PostgresMethod } from "../src/server/postgres-chat";
import { serveDocuments } from "../src/server/postgres-documents";
import { serveWikiSources } from "../src/server/postgres-wiki-sources";
import { L, setLang } from "../src/shared/lang";
import {
  cleanProof,
  connection,
  defaultRevocations,
  discardRevocations,
  FIXTURE,
  loadProof,
  prepareProof,
  revocationsOf,
  startInstallation,
} from "./helpers/postgres-proof";

const { general, member, owner } = FIXTURE;
const MINUTE = 60_000;
const WORDS = "Its words";
const pdf = (what: string) => ({
  data: Buffer.from(`%PDF-1.4 ${what}`).toString("base64"),
  name: `${what}.pdf`,
});
let free = (): void => {};

// A server's readers. Each says that it was given a file, and what is in it once the test says so.
const slowFiles = () => {
  const dir = mkdtempSync(path.join(tmpdir(), "pg-stop-files-"));
  const entry = path.join(dir, "reader.mjs");
  const log = path.join(dir, "opening");
  const read = path.join(dir, "read");
  appendFileSync(log, "");
  writeFileSync(
    entry,
    `import { appendFileSync, existsSync } from "node:fs";
process.once("message", () => {
  appendFileSync(${JSON.stringify(log)}, process.pid + "\\n");
  const look = setInterval(() => {
    if (!existsSync(${JSON.stringify(read)})) return;
    clearInterval(look);
    process.send(${JSON.stringify(WORDS)});
  }, 20);
});
process.once("disconnect", () => process.exit());
`
  );
  // The turns of a server, with how many were asked for and how often one was given back.
  const seen = { asked: 0, back: 0 };
  const all = turns(2);
  free = readersWaitOn(
    serverReadings(
      {
        ...all,
        take: async (who, limitMs) => {
          seen.asked += 1;
          const give = await all.take(who, limitMs);
          return (unused) => {
            seen.back += 1;
            give(unused);
          };
        },
      },
      {
        downloads: turns(1),
        room: () => true,
        turnMs: MINUTE,
        waitMs: 20_000,
      }
    )
  );
  // The processes that were given a file.
  const readers = (): number[] =>
    readFileSync(log, "utf-8").split("\n").slice(0, -1).map(Number);
  return {
    extract: documentReader(entry),
    // Resolves once so many readers have a file.
    opened: async (times: number): Promise<void> => {
      await vi.waitUntil(() => readers().length === times, {
        timeout: 20_000,
      });
    },
    read: (): void => {
      writeFileSync(read, "");
    },
    readers,
    seen,
  };
};

const alive = (pid: number): boolean => {
  try {
    return process.kill(pid, 0);
  } catch {
    return false;
  }
};

// What it comes to, unless it takes nearly as long as a reader may.
const soon = async (told: Promise<unknown>): Promise<unknown> =>
  await Promise.race([told, wait(10_000).then(() => "still waits")]);

// Why it was not saved.
const refusalOf = async (added: Promise<unknown>): Promise<unknown> => {
  try {
    await added;
    return "saved";
  } catch (error) {
    return error;
  }
};

describe.skipIf(process.env.POSTGRES_PROOF !== "1")(
  "a file being read when the server stops, on PostgreSQL",
  () => {
    let root = "";
    let pool: Pool;
    let sql: Pool;
    let docs: PostgresDocuments;
    // The member's personal folder.
    let folderId = "";
    // A file of a conversation the member is in.
    let artifactId = "";
    // A document of the member's, for its next version.
    let kept = "";

    // Everything a file could leave behind.
    const all = async (): Promise<unknown> => {
      const { rows } = await sql.query(
        `SELECT (SELECT json_agg(json_build_object('id', id, 'version', version, 'hash', hash, 'body', body) ORDER BY id) FROM documents) AS files,
          (SELECT count(*) FROM document_versions) AS versions,
          (SELECT count(*) FROM document_folders) AS folders,
          (SELECT count(*) FROM document_events) AS events,
          (SELECT count(*) FROM document_arrivals) AS arrivals,
          (SELECT count(*) FROM document_attachments) AS links,
          (SELECT count(*) FROM wiki_sources) AS sources`
      );
      return rows;
    };

    // How many files have the words these readers say.
    const withWords = async (): Promise<number> => {
      const { rowCount } = await sql.query(
        "SELECT id FROM documents WHERE body = $1 UNION ALL SELECT id FROM wiki_sources WHERE body = $1",
        [WORDS]
      );
      return rowCount ?? 0;
    };

    // The methods of a server with these readers. `heard`: what its pages were told.
    const serving = ({ extract }: ReturnType<typeof slowFiles>) => {
      const stopped = new AbortController();
      const methods = new Map<string, PostgresMethod>();
      const heard: unknown[] = [];
      const pages = {
        onAccess: (): void => {},
        register: (method: string, answer: PostgresMethod): void => {
          methods.set(method, answer);
        },
        tell: (event: unknown): void => {
          heard.push(event);
        },
      };
      serveWikiSources(pages, pool, { extract });
      serveDocuments(pages, pool, { extract });
      return {
        call: async (method: string, params: unknown): Promise<unknown> =>
          await methods.get(method)?.({
            now: 5,
            params,
            person: { about: "", id: member, name: "Bia", role: "member" },
            stopped: stopped.signal,
          }),
        heard,
        stop: (): void => {
          stopped.abort();
        },
      };
    };

    beforeAll(async () => {
      setLang("en");
      root = mkdtempSync(path.join(tmpdir(), "pg-stop-files-proof-"));
      await prepareProof(root);
      const [alpha] = loadProof(root);
      if (alpha === undefined) {
        throw new Error("No installation");
      }
      pool = await startInstallation(alpha);
      sql = new Pool(connection(alpha, "admin"));
      docs = new PostgresDocuments(pool, {
        extract: async () => await Promise.resolve("The first words"),
      });
      const { folders } = await docs.tree(member);
      folderId = folders.find((f) => f.privateTo === member)?.id ?? "";
      ({ id: kept } = await docs.add(member, { folderId, ...pdf("kept") }));
      const chat = new PostgresChat(pool, {
        deliver: () => {},
        revocations: revocationsOf(alpha),
      });
      const sent = await chat.sendMessage(
        { id: owner },
        {
          attachments: readAttachments([], [pdf("sent")]),
          conversationId: general,
          text: "A file",
        },
        1
      );
      artifactId = sent?.attachments?.[0]?.id ?? "";
    }, 300_000);

    afterEach(() => {
      free();
    });

    afterAll(async () => {
      await Promise.all([pool?.end(), sql?.end()]);
      await cleanProof(root);
      discardRevocations(defaultRevocations(root));
    }, 120_000);

    const CALLS = [
      {
        does: "added to the wiki",
        method: "wikiAddFile",
        params: () => pdf("source"),
        version: undefined,
      },
      {
        does: "added to a folder",
        method: "docAdd",
        params: () => ({ folderId, ...pdf("added") }),
        version: 1,
      },
      {
        does: "sent to Chegada",
        method: "docInboxAdd",
        params: () => pdf("arrived"),
        version: 1,
      },
      {
        does: "saved from a conversation",
        method: "docSaveArtifact",
        params: () => ({ artifactId, consent: true, folderId }),
        version: 1,
      },
      {
        does: "sent as a new version",
        method: "docAddVersion",
        params: () => ({
          expectedVersion: 1,
          folderId,
          id: kept,
          ...pdf("next"),
        }),
        version: 2,
      },
    ];

    it.each(CALLS)(
      "is let go of when $does, being opened or in line, and leaves nothing",
      async ({ method, params }) => {
        const before = await all();
        const files = slowFiles();
        const { call, heard, stop } = serving(files);
        const opening = refusalOf(call(method, params()));
        await files.opened(1);
        const inLine = refusalOf(call(method, params()));
        await vi.waitUntil(() => files.seen.asked === 2, { timeout: 20_000 });
        stop();
        const told = {
          message: L("core.postgresDocuments.fileCutShort"),
          name: "Refusal",
        };
        await expect(
          soon(Promise.all([opening, inLine]))
        ).resolves.toMatchObject([told, told]);
        expect(files.readers().map(alive)).toStrictEqual([false]);
        // Both turns are free again: the one of the file being opened, and the one that came for nobody.
        await vi.waitUntil(() => files.seen.back === 2, { timeout: 20_000 });
        // One that comes now is told the same, and no reader starts.
        free();
        await expect(
          soon(refusalOf(call(method, params())))
        ).resolves.toMatchObject(told);
        expect(files.readers()).toHaveLength(1);
        expect(files.seen).toStrictEqual({ asked: 2, back: 2 });
        expect(heard).toStrictEqual([]);
        await expect(all()).resolves.toStrictEqual(before);
      },
      MINUTE
    );

    it.each(CALLS)(
      "is saved when $does and already read",
      async ({ method, params, version }) => {
        const before = await withWords();
        const files = slowFiles();
        const { call, stop } = serving(files);
        const saved = call(method, params());
        await files.opened(1);
        // Whoever saves waits here, with the file already read.
        const holder = await sql.connect();
        try {
          await holder.query(
            "SELECT pg_advisory_lock($1::bigint), pg_advisory_lock($2::int, 0)",
            [WIKI_LOCK, DOCS_LOCK]
          );
          files.read();
          await vi.waitUntil(
            async () => {
              const { rowCount } = await sql.query(
                "SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND NOT granted"
              );
              return rowCount === 1;
            },
            { timeout: 20_000 }
          );
          stop();
          await holder.query("SELECT pg_advisory_unlock_all()");
          await expect(soon(saved)).resolves.toMatchObject(
            version === undefined ? { kind: "file" } : { kind: "pdf", version }
          );
        } finally {
          holder.release(true);
        }
        await expect(withWords()).resolves.toBe(before + 1);
      },
      MINUTE
    );
  }
);
