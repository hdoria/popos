// What a phone keeps of a channel or of a permission its person lost, with the
// Android app's own Store and Link (mobile/android/src) and the built server.
// The server says only that the access went, so what came with it has to leave
// the screens and the phone's disk. The iPhone follows the same rules in its
// core (mobile/ios/Core HistoryTests). Needs `npm run build` and Docker: runs
// only with POSTGRES_PROOF=1.
import { randomBytes } from "node:crypto";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { hashSecret } from "../src/core/people-rules";
import { builtServer, builtServerReady } from "./helpers/built-server";
import type { BuiltServer } from "./helpers/built-server";
import { phoneApp } from "./helpers/phone-app";
import type { PhoneApp, PhoneLink, PhoneStore } from "./helpers/phone-app";
import { waitFor } from "./helpers/postgres-page";

const SECRET = "the price is 42";
const ORDERS = "Answer only about pruning";

let app: PhoneApp;
let server: BuiltServer;
let owner: PhoneLink;
let bia: PhoneStore;

const keyOf = async (personId: string): Promise<string> => {
  const key = `p_${randomBytes(32).toString("base64url")}`;
  await server.admin.query(
    "INSERT INTO person_keys (hash, person_id, created_at) VALUES ($1, $2, $3)",
    [hashSecret(key), personId, Date.now()]
  );
  return key;
};

const texts = (): string[] => [...bia.messages.values()].map((m) => m.text);
const messagesOf = (id: string): string[] =>
  [...bia.messages.values()]
    .filter((m) => m.conversationId === id && m.text === SECRET)
    .map((m) => m.text);
const has = (conversationId: string): boolean =>
  bia.conversations.some((c) => c.id === conversationId);
/** Everything the phone's own disk holds. */
const written = (): string =>
  [...app.disk.values(), ...app.storage.values()].join("\n");
/** The phone's copy is written in its own time. */
const copied = async (words: string): Promise<void> => {
  await waitFor(`a copy with "${words}"`, () => written().includes(words));
};

/** The app closed and opened again: the whole state comes, and its copy is written. */
const reopen = async (): Promise<void> => {
  bia?.close();
  bia = new app.Store(
    { id: "pomar", origin: server.url, pin: null },
    await keyOf("bia")
  );
  bia.start();
  await waitFor("the phone's line", () => bia.phase === "live");
};

describe.skipIf(!builtServerReady)("a phone whose person lost access", () => {
  beforeAll(async () => {
    app = await phoneApp();
    server = await builtServer("Pomar");
    server.command("owner", "Ana Prado");
    await server.start({});
    const { rows } = await server.admin.query<{ id: string }>(
      "SELECT id FROM people WHERE role = 'owner'"
    );
    await server.admin.query(
      "INSERT INTO people (id, name, role, created_at) VALUES ('bia', 'Bia Lima', 'member', 1)"
    );
    await server.admin.query(
      "INSERT INTO roles (id, name, permissions, created_at, updated_at) VALUES ('role-agents', 'Agentes', '{manage_agents}', 1, 1)"
    );
    await server.admin.query(
      "INSERT INTO person_roles (person_id, role_id, granted_at) VALUES ('bia', 'role-agents', 1)"
    );
    owner = new app.Link(
      server.url,
      await keyOf(rows[0]?.id ?? ""),
      null,
      undefined,
      app.fetchHttp
    );
    owner.incoming(() => {
      // Only the answers matter here.
    });
    await reopen();
  }, 300_000);

  afterAll(async () => {
    bia?.close();
    owner?.stop();
    await server?.clean();
  }, 120_000);

  it("keeps nothing of a channel it was taken out of, and reads it again when it is back", async () => {
    const id = await owner.call<string>("createChannel", {
      name: "obras",
      people: ["bia"],
    });
    await owner.call("sendMessage", { conversationId: id, text: SECRET });
    await waitFor("the message", () => texts().includes(SECRET));
    await reopen();
    bia.keepDraft(`About ${SECRET}?`, id, null);
    await copied(SECRET);
    await copied(`About ${SECRET}?`);

    await owner.call("setChannelPeople", { id, people: [] });
    await waitFor("the channel's end", () => !has(id));
    expect(texts()).not.toContain(SECRET);
    expect(bia.draft(id, null)).toBe("");
    await waitFor("the clean disk", () => !written().includes(SECRET));
    expect(written()).not.toContain(id);

    await owner.call("setChannelPeople", { id, people: ["bia"] });
    await waitFor("the channel's return", () => has(id));
    // Its messages come by themselves: the screen offers earlier ones only once it has some.
    await waitFor("its messages", () => texts().includes(SECRET));
  }, 60_000);

  it("keeps nothing of the agents in test, nor any instructions, without the role that manages agents", async () => {
    const make = async (name: string, testing: boolean): Promise<string> => {
      const { id } = await owner.call<{ id: string }>("createAgent", {
        instructions: ORDERS,
        name,
        testing,
      });
      return id;
    };
    const everyones = await make("Lia", false);
    const trial = await make("Teo", true);
    const agent = (id: string) => bia.agents.find((a) => a.id === id);
    await waitFor("both agents", () =>
      [everyones, trial].every((id) => agent(id) !== undefined)
    );
    const dm = await (async () => {
      const link = new app.Link(
        server.url,
        await keyOf("bia"),
        null,
        undefined,
        app.fetchHttp
      );
      link.incoming(() => {
        // Only the answers matter here.
      });
      try {
        const id = await link.call<string>("openDm", { agentId: trial });
        await link.call("sendMessage", { conversationId: id, text: SECRET });
        return id;
      } finally {
        link.stop();
      }
    })();
    await waitFor("the direct conversation", () => has(dm));
    await reopen();
    expect(bia.managesAgents).toBeTruthy();
    expect(agent(everyones)?.raw.instructions).toBe(ORDERS);
    expect(messagesOf(dm)).toStrictEqual([SECRET]);
    await copied(trial);
    await copied(dm);

    const role = { add: [], id: "bia", remove: ["role-agents"] };
    await owner.call("setPersonRoles", role);
    await waitFor("the role's end", () => !bia.managesAgents);
    expect(agent(trial)).toBeUndefined();
    expect(has(dm)).toBeFalsy();
    expect(agent(everyones)?.raw.instructions).toBe("");
    expect(messagesOf(dm)).toStrictEqual([]);
    await waitFor("the clean disk", () => !written().includes(trial));
    expect(written()).not.toContain(dm);
    expect(written()).toContain(everyones);

    await owner.call("setPersonRoles", {
      add: ["role-agents"],
      id: "bia",
      remove: [],
    });
    await waitFor("the agent in test again", () => agent(trial) !== undefined);
    await waitFor("its conversation again", () => has(dm));
  }, 60_000);
});
