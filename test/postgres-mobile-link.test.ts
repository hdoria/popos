// The phones' own line (mobile/android/src/core/Link.ts) with the built server.
// Both apps leave the parameters out of a call that has none, so the server gets
// nothing where a page sends an empty object, and a stand-in server can't show
// what that breaks. The calls come from the apps' code: a new one is tried here
// too. Needs `npm run build` and Docker: runs only with POSTGRES_PROOF=1.
import { randomBytes } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { hashSecret } from "../src/core/people-rules";
import { builtServer, builtServerReady } from "./helpers/built-server";
import type { BuiltServer } from "./helpers/built-server";

// What this test uses of the app. Its code is checked with the app's own types
// (mobile/android/tsconfig.json), so it is loaded by its path, not imported.
type Decoder<T> = { decode: (json: never) => T } | ((json: never) => T);
interface PhoneLink {
  call: <T>(method: string, params: object, as?: Decoder<T>) => Promise<T>;
  incoming: (hear: () => void) => () => void;
  stop: () => void;
}
interface Asked {
  body?: unknown;
}
interface Http {
  request: (asked: Asked) => Promise<unknown>;
  stream: (asked: Asked) => Promise<unknown>;
}
interface Summary {
  changed: (text: string) => object;
  text: string;
}
const { fetchHttp } = await vi.importActual<{ fetchHttp: Http }>(
  "../mobile/android/src/core/Http"
);
const { Link } = await vi.importActual<{
  Link: {
    new (
      origin: string,
      key: string,
      pin: null,
      opening: number,
      http: Http
    ): PhoneLink;
    Failure: { Refused: new () => Error };
    OPENING: number;
  };
}>("../mobile/android/src/core/Link");
const { Inbox, Routine, Snapshot } = await vi.importActual<{
  Inbox: Decoder<object> & (new () => object);
  Routine: { list: Decoder<object[]> };
  Snapshot: Decoder<{
    conversations: { id: string; isChannel: boolean }[];
    served: { methods: Set<string> | null };
  }>;
}>("../mobile/android/src/core/Models");
const { ChannelSummary, OpenSummary } = await vi.importActual<{
  ChannelSummary: Decoder<object>;
  OpenSummary: { channel: (id: string, summary: object) => Summary };
}>("../mobile/android/src/core/Summaries");

const root = path.join(import.meta.dirname, "..");
const WITHOUT_PARAMS = {
  ".swift":
    /\b(?:request|perform|call)\(\s*"(?<name>\w+)"\s*(?:\)|,\s*(?:as|failed):|,\s*\[:\])/gu,
  ".ts":
    /\b(?:request|act|call)\(\s*'(?<name>\w+)'\s*(?:\)|,\s*(?:\{\s*\}|[A-Z]))/gu,
};

/** Every method an app calls with no parameters. */
const calledBare = (folder: string, pattern: RegExp): string[] =>
  readdirSync(path.join(root, folder), { encoding: "utf-8", recursive: true })
    .filter((file) => /\.(?:swift|tsx?)$/u.test(file))
    .filter((file) => !file.includes("__tests__"))
    .map((file) => readFileSync(path.join(root, folder, file), "utf-8"))
    .flatMap((source) => [...source.matchAll(pattern)])
    .map((found) => found.groups?.name ?? "");

let server: BuiltServer;
const links: PhoneLink[] = [];

/** A phone signed in as this person, with each body it sent. */
const phone = async (
  personId: string
): Promise<{ link: PhoneLink; sent: string[] }> => {
  const key = `p_${randomBytes(32).toString("base64url")}`;
  await server.admin.query(
    "INSERT INTO person_keys (hash, person_id, created_at) VALUES ($1, $2, $3)",
    [hashSecret(key), personId, Date.now()]
  );
  const sent: string[] = [];
  const http: Http = {
    request: async (asked) => {
      if (typeof asked.body === "string") {
        sent.push(asked.body);
      }
      return await fetchHttp.request(asked);
    },
    stream: fetchHttp.stream.bind(fetchHttp),
  };
  const link = new Link(server.url, key, null, Link.OPENING, http);
  links.push(link);
  link.incoming(() => {
    // Only the answers matter here.
  });
  return { link, sent };
};

describe.skipIf(!builtServerReady)("a phone's line with the server", () => {
  let owner = "";

  beforeAll(async () => {
    server = await builtServer("Pomar");
    server.command("owner", "Ana Prado");
    await server.start({});
    const { rows } = await server.admin.query<{ id: string }>(
      "SELECT id FROM people WHERE role = 'owner'"
    );
    owner = rows[0]?.id ?? "";
  }, 300_000);

  afterAll(async () => {
    for (const link of links) {
      link.stop();
    }
    await server?.clean();
  }, 120_000);

  it("answers every call the apps make with no parameters", async () => {
    const { link, sent } = await phone(owner);
    const { served } = await link.call("snapshot", {}, Snapshot);
    const bare = new Set([
      ...calledBare("mobile/android/src", WITHOUT_PARAMS[".ts"]),
      ...calledBare("mobile/ios/Tucano", WITHOUT_PARAMS[".swift"]),
    ]);
    // Leaving ends the line: the next test.
    bare.delete("leave");
    const methods = [...bare].filter(
      (name) => served.methods?.has(name) === true
    );
    expect(methods).toStrictEqual(
      expect.arrayContaining([
        "inbox",
        "listRoutines",
        "snapshot",
        "wiki",
        "wikiReview",
        "wikiRunReview",
        "wikiSchema",
        "wikiSources",
      ])
    );
    const refused: string[] = [];
    for (const method of methods) {
      try {
        // oxlint-disable-next-line no-await-in-loop -- one at a time, as each may change what the next reads
        await link.call(method, {});
      } catch (error) {
        refused.push(`${method}: ${String(error)}`);
      }
      const body: unknown = JSON.parse(sent.at(-1) ?? "{}");
      expect(body).toMatchObject({ method });
      expect(body).not.toHaveProperty("params");
    }
    expect(refused).toStrictEqual([]);
    // What these answer is what the apps read.
    await expect(link.call("inbox", {}, Inbox)).resolves.toBeInstanceOf(Inbox);
    await expect(
      link.call("listRoutines", {}, Routine.list)
    ).resolves.toStrictEqual([]);
  }, 60_000);

  it("lets a member leave", async () => {
    await server.admin.query(
      "INSERT INTO people (id, name, role, created_at) VALUES ('bia', 'Bia Lima', 'member', 1)"
    );
    const { link } = await phone("bia");
    await link.call("snapshot", {}, Snapshot);
    await link.call("leave", {});
    const { rows } = await server.admin.query(
      "SELECT 1 FROM people WHERE id = 'bia' AND active"
    );
    expect(rows).toStrictEqual([]);
  }, 60_000);

  it("takes a channel's summary with the time it was read at", async () => {
    const { link } = await phone(owner);
    const { conversations } = await link.call("snapshot", {}, Snapshot);
    const conversationId = conversations.find((c) => c.isChannel)?.id ?? "";
    const read = async (): Promise<Summary> =>
      OpenSummary.channel(
        conversationId,
        await link.call("channelSummary", { conversationId }, ChannelSummary)
      );
    const first = await read();
    await link.call("editSummary", first.changed("One"));
    // Read before that one: refused, and nothing is lost.
    await expect(
      link.call("editSummary", first.changed("Two"))
    ).rejects.toBeInstanceOf(Link.Failure.Refused);
    const second = await read();
    expect(second.text).toBe("One");
    await link.call("editSummary", second.changed("Two"));
    await expect(read()).resolves.toMatchObject({ text: "Two" });
  }, 60_000);
});
