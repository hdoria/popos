// Who comes in and who goes out of a channel (setChannelMembers), as the core on SQLite answers it, with fake
// engines. test/postgres-channel-agents-both.test.ts asks the same of PostgreSQL. One core for the whole file.
import { beforeAll, describe, expect, it } from "vitest";

import { paramsError } from "../src/shared/rpc-shapes";
import type { Agent, Conversation, Person } from "../src/shared/types";
import { bootCore } from "./helpers/core";
import type { Client, TestCore } from "./helpers/core";

let core: TestCore;
let ana: Client;
let bruno: Client;
let lia = "";
let caio = "";
let old = "";
let id = "";

const members = async (channel = id): Promise<string[] | undefined> => {
  const { conversations } = await ana.call<{ conversations: Conversation[] }>(
    "snapshot"
  );
  return conversations.find((c) => c.id === channel)?.members;
};
const join = async (name: string, role: Person["role"]): Promise<string> => {
  const { code } = await ana.call<{ code: string }>("createInvite", { role });
  const { data } = await core.ask<{ data: { person?: Person } }>(
    { code, name, type: "join" },
    "join-result"
  );
  if (data.person === undefined) {
    throw new Error(`${name} didn't come in`);
  }
  return data.person.id;
};

describe("two people changing the agents of a channel on SQLite", () => {
  beforeAll(async () => {
    core = await bootCore({ server: true });
    ana = core.connect();
    const { agents } = await ana.call<{ agents: Agent[] }>("snapshot");
    const team = agents.filter((a) => !a.archived && a.kind !== "tuca");
    [lia = "", caio = "", old = ""] = team.map((a) => a.id);
    if (old === "") {
      throw new Error("Three agents are needed");
    }
    id = await ana.call<string>("createChannel", { name: "both" });
    await ana.call("setChannelMembers", { agentIds: [lia, old], id });
    await ana.call("archiveAgent", { archived: true, id: old });
    bruno = core.connect(await join("Bruno", "admin"));
    await bruno.call("snapshot");
  }, 60_000);

  it("keeps what each of them changed, and the agent set aside", async () => {
    await expect(members()).resolves.toStrictEqual([lia, old]);
    await ana.call("setChannelMembers", { add: [caio], id });
    await bruno.call("setChannelMembers", { id, remove: [lia, old, "gone"] });
    await expect(members()).resolves.toStrictEqual([old, caio]);
    await bruno.call("setChannelMembers", { add: [lia, caio, "gone"], id });
    await expect(members()).resolves.toStrictEqual([old, caio, lia]);
  });

  it("neither puts nor takes out an agent the person doesn't see", async () => {
    const carla = await join("Carla", "member");
    const page = core.connect(carla);
    const hers = await page.call<string>("createChannel", { name: "hers" });
    await page.call("setChannelMembers", { agentIds: [lia], id: hers });
    await ana.call("setPersonAccess", {
      access: { agents: [caio], channels: [hers], mode: "picked", sectors: [] },
      id: carla,
    });
    await page.call("setChannelMembers", { add: [caio], id: hers });
    await page.call("setChannelMembers", { id: hers, remove: [lia, caio] });
    await expect(members(hers)).resolves.toStrictEqual([lia]);
    await ana.call("setChannelMembers", { id: hers, remove: [lia] });
    await page.call("setChannelMembers", { add: [lia, caio], id: hers });
    await expect(members(hers)).resolves.toStrictEqual([caio]);
  });

  it("refuses the list and the change together, or neither", async () => {
    const before = await members();
    for (const params of [
      { add: [caio], agentIds: [], id },
      { agentIds: [], id, remove: [lia] },
      { agentIds: null, id },
      { id },
    ]) {
      expect(paramsError("setChannelMembers", params)).toContain("(agentIds)");
      // oxlint-disable-next-line no-await-in-loop -- one channel, in order
      await expect(ana.call("setChannelMembers", params)).rejects.toThrow(
        "(agentIds)"
      );
    }
    for (const params of [
      { agentIds: [lia], id },
      { add: [caio], agentIds: null, id },
      { add: [], id },
      { add: [caio], id, remove: [lia] },
    ]) {
      expect(paramsError("setChannelMembers", params)).toBeUndefined();
    }
    await expect(members()).resolves.toStrictEqual(before);
  });
});
