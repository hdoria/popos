// The phones' own line (mobile/android/src/core/Link.ts) with the built server.
// Both apps leave the parameters out of a call that has none, so the server gets
// nothing where a page sends an empty object, and a stand-in server can't show
// what that breaks. The calls come from the apps' code: a new one is tried here
// too. Needs `npm run build` and Docker: runs only with POSTGRES_PROOF=1.
import { randomBytes } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { hashSecret } from "../src/core/people-rules";
import { builtServer, builtServerReady } from "./helpers/built-server";
import type { BuiltServer } from "./helpers/built-server";
import { phoneApp } from "./helpers/phone-app";
import type {
  PhoneApp,
  PhoneHttp,
  PhoneLink,
  PhoneSummary,
} from "./helpers/phone-app";

const root = path.join(import.meta.dirname, "..");
const WITHOUT_PARAMS = {
  ".swift":
    /\b(?:request|perform|call|ServerCall)\(\s*"(?<name>\w+)"\s*(?:\)|,\s*(?:as|failed):|,\s*\[:\])/gu,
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

let app: PhoneApp;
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
  const { Link, fetchHttp } = app;
  const http: PhoneHttp = {
    request: async (asked) => {
      if (typeof asked.body === "string") {
        sent.push(asked.body);
      }
      return await fetchHttp.request(asked);
    },
    stream: fetchHttp.stream.bind(fetchHttp),
  };
  const link = new Link(server.url, key, null, undefined, http);
  links.push(link);
  link.incoming(() => {
    // Only the answers matter here.
  });
  return { link, sent };
};

describe.skipIf(!builtServerReady)("a phone's line with the server", () => {
  let owner = "";

  beforeAll(async () => {
    app = await phoneApp();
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
    const { served } = await link.call("snapshot", {}, app.Snapshot);
    const bare = new Set([
      ...calledBare("mobile/android/src", WITHOUT_PARAMS[".ts"]),
      ...calledBare("mobile/ios/Tucano", WITHOUT_PARAMS[".swift"]),
      ...calledBare("mobile/ios/Core/Sources", WITHOUT_PARAMS[".swift"]),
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
    await expect(link.call("inbox", {}, app.Inbox)).resolves.toBeInstanceOf(
      app.Inbox
    );
    await expect(
      link.call("listRoutines", {}, app.Routine.list)
    ).resolves.toStrictEqual([]);
  }, 60_000);

  it("has the four areas, and refuses by itself what the server doesn't list", async () => {
    const { link, sent } = await phone(owner);
    const { served } = await link.call("snapshot", {}, app.Snapshot);
    const areas = ["memory", "routines", "skills", "wiki"] as const;
    expect(areas.filter((area) => !served.has(area))).toStrictEqual([]);
    expect(served.all("connectorCatalog")).toBeFalsy();
    const before = sent.length;
    await expect(link.call("connectorCatalog", {})).rejects.toBeInstanceOf(
      app.Link.Failure.Refused
    );
    expect(sent).toHaveLength(before);
    await expect(link.call("wiki", {})).resolves.toBeDefined();
    expect(sent).toHaveLength(before + 1);
  }, 60_000);

  it("lets a member leave", async () => {
    await server.admin.query(
      "INSERT INTO people (id, name, role, created_at) VALUES ('bia', 'Bia Lima', 'member', 1)"
    );
    const { link } = await phone("bia");
    await link.call("snapshot", {}, app.Snapshot);
    await link.call("leave", {});
    const { rows } = await server.admin.query(
      "SELECT 1 FROM people WHERE id = 'bia' AND active"
    );
    expect(rows).toStrictEqual([]);
  }, 60_000);

  it("takes a channel's summary with the time it was read at", async () => {
    const { link } = await phone(owner);
    const { conversations } = await link.call("snapshot", {}, app.Snapshot);
    const conversationId = conversations.find((c) => c.isChannel)?.id ?? "";
    const read = async (): Promise<PhoneSummary> =>
      app.OpenSummary.channel(
        conversationId,
        await link.call(
          "channelSummary",
          { conversationId },
          app.ChannelSummary
        )
      );
    const first = await read();
    await link.call("editSummary", first.changed("One"));
    // Read before that one: refused, and nothing is lost.
    await expect(
      link.call("editSummary", first.changed("Two"))
    ).rejects.toBeInstanceOf(app.Link.Failure.Refused);
    const second = await read();
    expect(second.text).toBe("One");
    await link.call("editSummary", second.changed("Two"));
    await expect(read()).resolves.toMatchObject({ text: "Two" });
  }, 60_000);
});
