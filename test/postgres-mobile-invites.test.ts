// Inviting and taking an invite back as the Android app does it: its own Store,
// Link and desk, against the built server and a real PostgreSQL. The iPhone's
// desk asks for the same and reads the same answers. Needs `npm run build` and
// Docker: runs only with POSTGRES_PROOF=1.
import { randomUUID } from "node:crypto";

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { PostgresAdministration } from "../src/core/postgres/administration";
import { PostgresPeople } from "../src/core/postgres/people";
import { PostgresTeams } from "../src/core/postgres/teams";
import { builtServer, builtServerReady } from "./helpers/built-server";
import type { BuiltServer } from "./helpers/built-server";
import { withoutFirstSetup } from "./helpers/first-setup";
import { phoneApp } from "./helpers/phone-app";
import type {
  PhoneApp,
  PhoneInvite,
  PhoneInviteDesk,
  PhoneStore,
} from "./helpers/phone-app";

const SOON = { interval: 50, timeout: 20_000 };

const listed = (desk: PhoneInviteDesk, name: string): PhoneInvite => {
  const found = desk.list?.find((invite) => invite.name === name);
  if (found === undefined) {
    throw new Error(`the phone lists no invite for ${name}`);
  }
  return found;
};

describe.skipIf(!builtServerReady)("the invites on a phone", () => {
  let app: PhoneApp;
  let server: BuiltServer;
  let admin: PostgresAdministration;
  let people: PostgresPeople;
  let ownerId = "";
  let store: PhoneStore;

  /** A desk of the phone. `before` runs as each request leaves. */
  const deskOf = (
    before: (method: string) => Promise<void> = async () => {}
  ): PhoneInviteDesk =>
    new app.InviteDesk(
      {
        request: async (method, params) => {
          await before(method);
          return await store.request(method, params);
        },
      },
      server.url
    );

  const isOpen = async (link: string): Promise<boolean> =>
    await people.inviteOpen(new URL(link).searchParams.get("invite") ?? "");

  beforeAll(async () => {
    app = await phoneApp();
    server = await builtServer("Pomar");
    server.command("owner", "Ana Prado");
    await withoutFirstSetup(server.admin);
    const { rows } = await server.admin.query<{ id: string }>(
      "SELECT id FROM people WHERE role = 'owner'"
    );
    ownerId = rows[0]?.id ?? "";
    admin = new PostgresAdministration(server.admin);
    people = new PostgresPeople(server.admin);
    await server.start({});
    const mine = await people.deviceKey(ownerId, "phone");
    store = new app.Store(
      { id: randomUUID(), origin: server.url, pin: null },
      mine?.key ?? ""
    );
    store.start();
    await vi.waitFor(() => {
      if (store.phase !== "live") {
        throw new Error(`the phone is ${store.phase}`);
      }
    }, SOON);
  }, 300_000);

  afterAll(async () => {
    store?.stop();
    await server?.clean();
  }, 120_000);

  it("takes one back, and its link stops", async () => {
    const { code } = await admin.createInvite(ownerId, {
      name: "Bia",
      role: "member",
    });
    const desk = deskOf();
    await desk.read();
    const invite = listed(desk, "Bia");
    await expect(desk.revoke(invite)).resolves.toBe("done");
    await expect(people.inviteOpen(code)).resolves.toBeFalsy();
    // Asked again, whoever did it isn't told that nothing was cancelled.
    await expect(desk.revoke(invite)).resolves.toBe("done");
  }, 60_000);

  it("says that nothing was cancelled when another link was made at the same moment, and lists the new one", async () => {
    const { id } = await admin.createInvite(ownerId, {
      name: "Caio",
      role: "member",
    });
    let renewed: { code: string; id: string } | undefined;
    // After the phone looked at the list, and before the server hears the cancel.
    const desk = deskOf(async (method) => {
      if (method === "revokeInvite") {
        renewed = await admin.renewInvite(ownerId, id);
      }
    });
    await desk.read();
    await expect(desk.revoke(listed(desk, "Caio"))).resolves.toBe("gone");
    expect(listed(desk, "Caio").id).toBe(renewed?.id);
    await expect(people.inviteOpen(renewed?.code ?? "")).resolves.toBeTruthy();
  }, 60_000);

  it("cancelled again after the answer was lost, it only says that it is closed", async () => {
    await admin.createInvite(ownerId, { name: "Davi", role: "member" });
    let asked = 0;
    const desk = new app.InviteDesk(
      {
        request: async (method, params) => {
          if (method === "revokeInvite") {
            asked += 1;
            if (asked === 1) {
              throw Object.assign(new Error("lost"), { offline: true });
            }
            // The first one gets there just before the second.
            await store.request(method, params);
          }
          return await store.request(method, params);
        },
      },
      server.url
    );
    await desk.read();
    await expect(desk.revoke(listed(desk, "Davi"))).rejects.toThrow("lost");
    await desk.read();
    await expect(desk.revoke(listed(desk, "Davi"))).resolves.toBe("closed");
    expect(desk.list?.map((invite) => invite.name)).not.toContain("Davi");
  }, 60_000);

  it("the link made says the names the server kept, and the team as it is called now", async () => {
    const teams = new PostgresTeams(server.admin);
    const { team } = await teams.createTeam(ownerId, { name: "Vendas" });
    const seen = app.InviteTeam.list(await store.request("teams"));
    const rights = app.InviteRights.decode(await store.request("myAccess"));
    await teams.renameTeam(ownerId, team.id, {
      name: "Comercial",
      seen: "Vendas",
    });
    const desk = deskOf();
    const made = await desk.make(
      new app.InviteDraft({ name: " Eva   Lima ", teams: [team.id] }),
      rights,
      rights,
      { agents: [], channels: [], teams: seen }
    );
    expect(made?.name).toBe("Eva Lima");
    await vi.waitFor(() => {
      expect(desk.link?.summary.teams).toStrictEqual(["Comercial"]);
    }, SOON);
    expect(desk.link?.name).toBe(listed(desk, "Eva Lima").name);
    await expect(isOpen(desk.link?.link ?? "")).resolves.toBeTruthy();
  }, 60_000);
});
