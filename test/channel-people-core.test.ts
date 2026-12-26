// Who comes in and who goes out of a closed channel (setChannelPeople), as the core on SQLite answers it, with fake
// engines. test/postgres-channel-people-both.test.ts asks the same of PostgreSQL. One core for the whole file.
import { beforeAll, describe, expect, it } from "vitest";

import { paramsError } from "../src/shared/rpc-shapes";
import type { Conversation, Person } from "../src/shared/types";
import { bootCore } from "./helpers/core";
import type { Client, TestCore } from "./helpers/core";

const NOT_YOURS = "Só quem criou o canal ou um admin";
let core: TestCore;
let ana: Client;
let [anaId, bruno, carla, davi, id] = ["", "", "", "", ""];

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
const people = async (channel = id): Promise<string[] | undefined> => {
  const { conversations } = await ana.call<{ conversations: Conversation[] }>(
    "snapshot"
  );
  return conversations
    .find((c) => c.id === channel)
    ?.people?.map((p) => p.id)
    .toSorted();
};
const room = async (name: string, inside?: string[]): Promise<string> =>
  await ana.call<string>("createChannel", {
    name,
    ...(inside && { people: inside }),
  });

describe("who comes in and who goes out of a closed channel on SQLite", () => {
  beforeAll(async () => {
    core = await bootCore({ server: true });
    ana = core.connect();
    const { you } = await ana.call<{ you: string }>("snapshot");
    anaId = you;
    bruno = await join("Bruno", "member");
    carla = await join("Carla", "admin");
    davi = await join("Davi", "member");
    id = await room("both", [bruno, carla]);
  }, 60_000);

  it("keeps out whoever left, and whoever looks after it in", async () => {
    await core.connect(bruno).call("leaveChannel", { id });
    await ana.call("setChannelPeople", { add: [davi, "gone"], id });
    await expect(people()).resolves.toStrictEqual(
      [anaId, carla, davi].toSorted()
    );
    await ana.call("setChannelPeople", {
      add: [bruno],
      id,
      remove: [anaId, davi, "gone"],
    });
    await expect(people()).resolves.toStrictEqual(
      [anaId, bruno, carla].toSorted()
    );
  });

  it("refuses anyone else, as with the whole list", async () => {
    const before = await people();
    for (const [who, why] of [
      [bruno, NOT_YOURS],
      [carla, NOT_YOURS],
      [davi, NOT_YOURS],
    ] as const) {
      const page = core.connect(who);
      for (const change of [
        { add: [davi] },
        { remove: [carla] },
        { people: [bruno, davi] },
      ]) {
        // oxlint-disable-next-line no-await-in-loop -- one channel, in order
        await expect(
          page.call("setChannelPeople", { ...change, id })
        ).rejects.toThrow(why);
      }
    }
    await expect(people()).resolves.toStrictEqual(before);
  });

  it("never closes an open channel, nor opens a closed one", async () => {
    const open = await room("open");
    for (const change of [{ add: [bruno] }, { remove: [carla] }]) {
      // oxlint-disable-next-line no-await-in-loop -- one channel, in order
      await expect(
        ana.call("setChannelPeople", { ...change, id: open })
      ).rejects.toThrow("Este canal está aberto pra todo mundo agora");
    }
    await expect(people(open)).resolves.toBeUndefined();
    const alone = await room("alone", []);
    for (const params of [
      { add: [bruno], id: alone, people: null },
      { add: [bruno], id: alone, people: [carla] },
      { add: null, id: alone },
      { id: alone },
    ]) {
      expect(paramsError("setChannelPeople", params)).toContain("(people)");
      // oxlint-disable-next-line no-await-in-loop -- one channel, in order
      await expect(ana.call("setChannelPeople", params)).rejects.toThrow(
        "(people)"
      );
    }
    await expect(people(alone)).resolves.toStrictEqual([anaId]);
    // Asked by itself, it opens and closes.
    await ana.call("setChannelPeople", { add: null, id: alone, people: null });
    await expect(people(alone)).resolves.toBeUndefined();
    await ana.call("setChannelPeople", { id: alone, people: [bruno] });
    await expect(people(alone)).resolves.toStrictEqual(
      [anaId, bruno].toSorted()
    );
  });
});
