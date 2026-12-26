// The connected services as the phone apps ask for them, through the Android
// app's own Link and against the built server, on PostgreSQL. A made-up server
// takes a call with no parameters however it is written, and the app's Link
// leaves an empty `{}` out of the request. Needs `npm run build` and Docker:
// runs only with POSTGRES_PROOF=1.
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { PostgresPeople } from "../src/core/postgres/people";
import { builtServer, builtServerReady } from "./helpers/built-server";
import type { BuiltServer } from "./helpers/built-server";
import { fakeRemote } from "./helpers/fake-remote-mcp";
import type { FakeRemote } from "./helpers/fake-remote-mcp";
import { phoneApp } from "./helpers/phone-app";
import type {
  PhoneApp,
  PhoneConnections,
  PhoneLink,
} from "./helpers/phone-app";
import { waitFor } from "./helpers/postgres-page";

// A fixture: no service ever gave it.
const TOKEN = "fixture-service-token-that-opens-nothing-Mb1";
const NOT_YOURS = "Você não tem permissão pra fazer isso.";
const TOOLS = [
  { annotations: { readOnlyHint: true }, name: "find_issues" },
  { name: "create_issue" },
];

const idOf = (made: unknown): string => {
  const id =
    typeof made === "object" && made !== null && "id" in made ? made.id : "";
  if (typeof id !== "string" || id === "") {
    throw new TypeError("What was made has no id");
  }
  return id;
};

describe.skipIf(!builtServerReady)("connected services on a phone", () => {
  let server: BuiltServer;
  let keyed: FakeRemote;
  let signsIn: FakeRemote;
  let app: PhoneApp;
  const links: PhoneLink[] = [];
  const news: string[] = [];

  let owner: PhoneLink;
  let member: PhoneLink;
  let admin: PhoneLink;

  const phone = (key: string): PhoneLink => {
    const link = new app.Link(server.url, key, null, undefined, app.fetchHttp);
    links.push(link);
    link.incoming((incoming) => {
      if (incoming.event) {
        news.push(incoming.event.kind);
      }
    });
    return link;
  };
  const listed = async (link: PhoneLink): Promise<PhoneConnections> =>
    await link.call("connections", app.Connections);

  /** Asks for a sign-in, and gives what the form waits for and where the service would send the browser back. */
  const ask = async (by: PhoneLink) => {
    const out = await by.call(
      "connectService",
      app.connectParams(
        { kind: "address" },
        { name: "Notas", url: signsIn.url }
      ),
      app.connectOutcome
    );
    if (out.kind !== "page") {
      throw new Error("No page to sign in at");
    }
    const there = await fetch(out.page, { redirect: "manual" });
    const waited = { page: out.page, signIn: out.signIn, since: Date.now() };
    return { at: new URL(there.headers.get("location") ?? ""), waited };
  };
  const begin = async (): Promise<URL> => {
    const { at } = await ask(owner);
    return at;
  };

  beforeAll(async () => {
    app = await phoneApp();
    keyed = await fakeRemote({ auth: { token: TOKEN }, tools: TOOLS });
    signsIn = await fakeRemote({ auth: "oauth", tools: TOOLS });
    server = await builtServer("Pomar");
    server.command("owner", "Ana Ficticia");
    await server.start({
      TUCANO_CONNECTOR_INTERNAL_ORIGINS: `${keyed.origin},${signsIn.origin}`,
    });
    const code =
      /\?code=(?<code>[\w-]+)/u.exec(server.command("pair"))?.groups?.code ??
      "";
    owner = phone(await app.Pairing.redeem(server.url, code, "Fone"));
    // As the app opens: the news comes only after it.
    await owner.call("snapshot");
    const people = new PostgresPeople(server.admin);
    const team = await people.people();
    const ana = team.find((p) => p.role === "owner");
    if (ana === undefined) {
      throw new Error("The owner is missing");
    }
    const invite = await people.createInvite(ana, { role: "member" });
    member = phone(
      await app.Pairing.join(server.url, invite.code, "Bruno Ficticio")
    );
    const second = await people.createInvite(ana, { role: "admin" });
    admin = phone(
      await app.Pairing.join(server.url, second.code, "Caio Ficticio")
    );
  }, 300_000);

  afterAll(async () => {
    for (const link of links) {
      link.stop();
    }
    await server?.clean();
    await keyed?.close();
    await signsIn?.close();
  }, 120_000);

  it("are listed by a call that carries no parameters, written either way", async () => {
    const none = await listed(owner);
    expect(none.list).toStrictEqual([]);
    await expect(
      owner.call("connections", {}, app.Connections)
    ).resolves.toStrictEqual(none);
    // The company's own app is made with this address.
    expect(none.callback).toBe(`${server.url}/connectors/callback`);
  });

  it("are connected, checked, renamed, given to an agent and removed with what the app sends", async () => {
    const typed = { auth: "token", name: "Tracker", url: keyed.url };
    const connect = async (token: string) =>
      await owner.call(
        "connectService",
        app.connectParams({ kind: "address" }, { ...typed, token }),
        app.connectOutcome
      );
    await expect(connect("wrong")).rejects.toBeInstanceOf(
      app.Link.Failure.Refused
    );
    await expect(connect(TOKEN)).resolves.toStrictEqual({ kind: "connected" });
    await waitFor("the news of it", () => news.includes("connections"));
    const before = await listed(owner);
    const [made] = before.list;
    if (made === undefined) {
      throw new Error("Nothing was connected");
    }
    expect(made).toMatchObject({ name: "Tracker", reads: 1, writes: 1 });

    const { id } = made;
    const tools = await owner.call(
      "connectionTools",
      { id },
      app.ConnectionTool.list
    );
    expect(
      Object.fromEntries(tools.map((t) => [t.name, t.reads]))
    ).toStrictEqual({ create_issue: false, find_issues: true });
    await owner.call("checkConnection", { id });
    await owner.call("renameConnection", { id, name: "Chamados" });
    const agentId = await owner.call("createAgent", { name: "Nina" }, idOf);
    await owner.call("setConnectionAccess", { agentId, id, level: "read" });
    const after = await listed(owner);
    expect(after.find(id)).toMatchObject({
      access: { [agentId]: "read" },
      name: "Chamados",
    });
    const again = app.connectParams(
      { connection: made, entry: null, kind: "again" },
      { token: TOKEN }
    );
    await expect(
      owner.call("reconnectService", again, app.connectOutcome)
    ).resolves.toStrictEqual({ kind: "connected" });

    // A member gets a no to each of them, and changes nothing.
    const refused = await Promise.allSettled([
      member.call("connections"),
      member.call(
        "connectService",
        app.connectParams({ kind: "address" }, { ...typed, token: TOKEN })
      ),
      member.call("reconnectService", again),
      member.call("connectionTools", { id }),
      member.call("checkConnection", { id }),
      member.call("renameConnection", { id, name: "Meu" }),
      member.call("setConnectionAccess", { agentId, id, level: "write" }),
      member.call("removeConnection", { id }),
    ]);
    // One reason for them all: who asks, and not what was sent.
    const reasons = refused.map((r) =>
      r.status === "rejected" && r.reason instanceof app.Link.Failure.Refused
        ? r.reason.message
        : "it was not refused"
    );
    expect(new Set(reasons)).toStrictEqual(new Set([NOT_YOURS]));
    const kept = await listed(owner);
    expect(kept.find(id)).toMatchObject({
      access: { [agentId]: "read" },
      name: "Chamados",
    });

    await owner.call("removeConnection", { id });
    const left = await listed(owner);
    expect(left.list).toStrictEqual([]);
    expect(server.log()).not.toContain(TOKEN);
  }, 60_000);

  it("are signed in to at their own page, and finished by the link that opens the app", async () => {
    const out = await owner.call(
      "connectService",
      app.connectParams(
        { kind: "address" },
        { name: "Linear", url: signsIn.url }
      ),
      app.connectOutcome
    );
    if (out.kind !== "page") {
      throw new Error("No page to sign in at");
    }
    const there = await fetch(out.page, { redirect: "manual" });
    // The phone's browser, where nobody is signed in to the server.
    const page = await fetch(there.headers.get("location") ?? "", {
      headers: { accept: "text/html" },
    });
    const html = await page.text();
    const [link = ""] = /popos:\/\/sign-in-return[^"]*/u.exec(html) ?? [];
    const back = app.SignInReturn.parse(link.replaceAll("&amp;", "&"));
    if (back === null) {
      throw new Error("The page has no way back to the app");
    }
    // Only whoever started it finishes it.
    await expect(member.finishSignIn(back, "pt-BR")).resolves.toMatchObject({
      kind: "refused",
    });
    // The link given twice at once, and again after its answer was lost.
    const yes = { kind: "connected", name: "Linear" };
    const finish = async () => await owner.finishSignIn(back, "pt-BR");
    await expect(Promise.all([finish(), finish()])).resolves.toStrictEqual([
      yes,
      yes,
    ]);
    await expect(finish()).resolves.toStrictEqual(yes);
    await expect(member.finishSignIn(back, "pt-BR")).resolves.toMatchObject({
      kind: "refused",
    });
    const { list, signedIn } = await listed(owner);
    expect(list.filter((c) => c.name.startsWith("Linear"))).toHaveLength(1);
    expect(signedIn).toContain(out.signIn);
  }, 60_000);

  it("are told of a no at the service's page, which ends that sign-in alone", async () => {
    const finish = async (at: URL) => {
      const back = app.SignInReturn.parse(
        `popos://sign-in-return?url=${encodeURIComponent(server.url)}&${at.searchParams}`
      );
      if (back === null) {
        throw new Error("Not a way back");
      }
      return await owner.finishSignIn(back, "pt-BR");
    };
    const no = async (state: string, more: Record<string, string> = {}) => {
      const query = new URLSearchParams({
        error: "access_denied",
        state,
        ...more,
      });
      const answer = await fetch(`${server.url}/connectors/callback?${query}`, {
        headers: { accept: "text/html", "accept-language": "pt-BR" },
      });
      const { date: _, ...headers } = Object.fromEntries(answer.headers);
      return { headers, html: await answer.text(), status: answer.status };
    };
    const [refused, other] = [await begin(), await begin()];
    const state = refused.searchParams.get("state") ?? "";
    const said = await no(state);
    expect(said.status).toBe(401);
    expect(said.html).toContain("O serviço recusou a entrada");
    expect(said.html).not.toContain("popos://");
    // A state that is nobody's gets the same words: the page tells no one which exist.
    await expect(no("made-up")).resolves.toStrictEqual(said);
    await expect(finish(refused)).resolves.toMatchObject({ kind: "refused" });
    // With a code beside it there is something to finish with, and that sign-in goes on.
    await no(other.searchParams.get("state") ?? "", { code: "c" });
    await expect(finish(other)).resolves.toMatchObject({ kind: "connected" });
    expect(server.log()).not.toContain(state);
  }, 60_000);

  it("are said to be refused to the phone that waits for them, and to no other sign-in or person", async () => {
    const mine = await ask(owner);
    const another = await ask(owner);
    const theirs = await ask(admin);
    const wait = async (by: PhoneLink, { waited }: typeof mine) => {
      const { refused, signedIn } = await listed(by);
      const is = { refused: null, signedIn, turnedDown: refused };
      return app.signInWait(waited, { ...is, now: Date.now() }).kind;
    };
    const waits = async () => [
      await wait(owner, mine),
      await wait(owner, another),
      await wait(admin, theirs),
    ];
    await expect(waits()).resolves.toStrictEqual([
      "waiting",
      "waiting",
      "waiting",
    ]);

    news.length = 0;
    const words = "made-up-words-of-the-service";
    const query = new URLSearchParams({
      error: "access_denied",
      error_description: words,
      state: mine.at.searchParams.get("state") ?? "",
    });
    await fetch(`${server.url}/connectors/callback?${query}`, {
      headers: { accept: "text/html" },
    });
    await waitFor("the news of it", () => news.includes("connections"));
    await expect(waits()).resolves.toStrictEqual([
      "refused",
      "waiting",
      "waiting",
    ]);
    // Someone else who manages the services learns nothing of it, and the service's words go nowhere.
    const [said, others] = [await listed(owner), await listed(admin)];
    expect(said.refused).toContain(mine.waited.signIn);
    expect(others.refused).toStrictEqual([]);
    expect(JSON.stringify(said)).not.toContain(words);
    expect(server.log()).not.toContain(words);
  }, 60_000);
});
