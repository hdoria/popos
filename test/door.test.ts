// Signing in on the desktop app's own page (src/main/door.ts): which address it
// talks to, what it shows at each step and what it does with each answer.
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";

import { Door } from "../src/main/door";
import { ServerDoor } from "../src/main/server-door";
import { chosenServer } from "../src/main/server-setting";
import { langOf, setLang } from "../src/shared/lang";
import { parseProduct, PRODUCT } from "../src/shared/product";
import { typedServer } from "../src/shared/server-address";
import { inviteLink, parsePairing } from "../src/shared/servers";

setLang(langOf("en-US"));

const ORIGIN = "https://popos.example.com";
const FLOW = "f".repeat(43);
const PROVEN = "g".repeat(43);
const KEY = `p_${"k".repeat(43)}`;
const HELLO = { email: true, name: "Pomar", server: "popos" };

interface Sent {
  body: Record<string, unknown>;
  method: string;
  url: string;
}
type Reply = (sent: Sent) => [number, unknown] | undefined;

let sent: Sent[] = [];
let kept: [string, string][] = [];
const silent: Reply = () => {};
let reply = silent;
let changes = 0;
let canKeep = true;

const fetcher = async (
  input: URL | RequestInfo,
  init?: RequestInit
): Promise<Response> => {
  await Promise.resolve();
  const request = {
    body: z
      .record(z.string(), z.unknown())
      .parse(JSON.parse(typeof init?.body === "string" ? init.body : "{}")),
    method: init?.method ?? "GET",
    url: typeof input === "string" ? input : "",
  };
  sent.push(request);
  // Whatever the server answers, its redirects go nowhere.
  if (init?.redirect !== "manual") {
    throw new Error("a request that follows redirects");
  }
  const answer = reply(request);
  if (!answer) {
    throw new TypeError("no route");
  }
  const [status, said] = answer;
  return Response.json(said, { status });
};

const doorTo = (server?: string): Door =>
  new Door({
    canKeep: () => canKeep,
    changed: () => {
      changes += 1;
    },
    door: (origin) =>
      new ServerDoor(origin, { name: "Mac", platform: "macos" }, fetcher),
    keep: async (origin, key) => {
      await Promise.resolve();
      kept.push([origin, key]);
    },
    lang: () => "en",
    server: () => server,
  });

const server =
  (more: Partial<Record<string, [number, unknown]>> = {}): Reply =>
  ({ body, method, url }) => {
    if (method === "GET") {
      return url.includes("invite=")
        ? (more.invite ?? [200, {}])
        : (more.hello ?? [200, HELLO]);
    }
    const what = url.endsWith("/join") ? "join-invite" : String(body.do);
    return (
      more[what] ??
      (what === "email"
        ? [200, { email: body.email, flow: FLOW, resendIn: 30 }]
        : [200, { key: KEY }])
    );
  };

beforeEach(() => {
  sent = [];
  kept = [];
  changes = 0;
  canKeep = true;
  reply = server();
});
describe("the address", () => {
  it.each([
    ["popos.example.com", ORIGIN],
    [" https://popos.example.com/#/c/1?x=1 ", ORIGIN],
    ["localhost:8790", "http://localhost:8790"],
    ["http://127.0.0.1:8790/", "http://127.0.0.1:8790"],
    ["http://popos.example.com", undefined],
    ["http://127.0.0.1.example.com", undefined],
    ["https://popos.example.com@evil.example", undefined],
    ["ana@example.com", undefined],
    ["ftp://popos.example.com", undefined],
    ["file:///etc/passwd", undefined],
    ["two words", undefined],
    ["", undefined],
  ])("typed as %j is %j", (typed, origin) => {
    expect(typedServer(typed)).toBe(origin);
  });

  it("comes from the computer's file first, then from the build", () => {
    const data = mkdtempSync(path.join(tmpdir(), "door-"));
    expect(chosenServer(data, "")).toBeUndefined();
    expect(chosenServer(data, ORIGIN)).toBe(ORIGIN);
    const file = path.join(data, "desktop.json");
    writeFileSync(file, '{"server":"other.example.com"}');
    expect(chosenServer(data, ORIGIN)).toBe("https://other.example.com");
    for (const wrong of ['{"server":"http://x.example"}', "{", "[]"]) {
      writeFileSync(file, wrong);
      expect(chosenServer(data, ORIGIN)).toBe(ORIGIN);
    }
  });

  it("is empty in this repository, and one the app wouldn't use stops the build", () => {
    expect(PRODUCT.server).toBe("");
    expect(parseProduct({ ...PRODUCT, server: ORIGIN }).server).toBe(ORIGIN);
    for (const wrong of ["http://popos.example.com", `${ORIGIN}/x`, 1]) {
      expect(() => parseProduct({ ...PRODUCT, server: wrong })).toThrow(
        /server must be/u
      );
    }
  });
});

describe("the first screen", () => {
  it("asks for the address when the app has none, and checks who is there", async () => {
    const door = doorTo();
    expect(door.view()).toMatchObject({ go: { do: "address" } });
    reply = () => [200, "<html>"];
    const other = await door.act({ address: "example.com", do: "address" });
    expect(other).toMatchObject({ go: { do: "address" } });
    expect(other.error).toMatch(/example\.com/u);
    reply = silent;
    const down = await door.act({ address: "example.com", do: "address" });
    expect(down.error).toMatch(/didn’t answer/u);
    reply = server();
    const here = await door.act({
      address: "popos.example.com",
      do: "address",
    });
    expect(here).toMatchObject({
      go: { do: "email" },
      host: "popos.example.com",
      title: "Sign in to Pomar",
    });
    expect(kept).toStrictEqual([]);
  });

  it("starts at the email when the app has an address, saying nothing to it before someone asks", async () => {
    const door = doorTo(ORIGIN);
    expect(door.view()).toMatchObject({
      go: { do: "email" },
      host: "popos.example.com",
      links: [{ do: "elsewhere" }],
    });
    expect(sent).toHaveLength(0);
    const moved = await door.act({ do: "elsewhere" });
    expect(moved.fields[0]).toMatchObject({
      name: "address",
      value: "popos.example.com",
    });
  });

  it("offers no email where the server sends none", async () => {
    reply = server({ hello: [200, { ...HELLO, email: false }] });
    const door = doorTo(ORIGIN);
    const view = await door.act({ do: "email", email: "ana@example.com" });
    expect(view.fields).toStrictEqual([]);
    expect(view.go).toBeUndefined();
    expect(view.text).toMatch(/invite/u);
  });

  it("asks for no code when this computer can't keep the key", async () => {
    canKeep = false;
    const door = doorTo(ORIGIN);
    const view = await door.act({ do: "email", email: "ana@example.com" });
    expect(view.error).toMatch(/kept safely/u);
    expect(sent).toHaveLength(0);
  });
});

async function atCode(more?: Parameters<typeof server>[0]): Promise<Door> {
  reply = server(more);
  const door = doorTo(ORIGIN);
  await door.act({ do: "email", email: " Ana@Example.com " });
  return door;
}

describe("the code", () => {
  it("signs in with the secret of this app's own request, which the page never sees", async () => {
    const door = await atCode();
    const view = door.view();
    expect(view).toMatchObject({ go: { do: "code" } });
    expect(view.links[0]?.after?.seconds).toBeGreaterThan(25);
    expect(JSON.stringify(view)).not.toContain(FLOW);
    const after = await door.act({ code: "123 456", do: "code" });
    expect(sent.at(-1)?.body).toMatchObject({
      code: "123 456",
      do: "code",
      flow: FLOW,
      name: "Mac",
      platform: "macos",
    });
    expect(kept).toStrictEqual([[ORIGIN, KEY]]);
    expect(JSON.stringify(after)).not.toContain(KEY);
    expect(after).toMatchObject({ go: { do: "email" } });
  });

  it("says how many tries are left, and goes back to the email when there are none", async () => {
    const door = await atCode({ code: [400, { error: "code", left: 2 }] });
    const wrong = await door.act({ code: "000000", do: "code" });
    expect(wrong).toMatchObject({ go: { do: "code" } });
    expect(wrong.error).toMatch(/2 tries/u);
    reply = server({ code: [400, { error: "code", left: 0 }] });
    const over = await door.act({ code: "000000", do: "code" });
    expect(over.fields[0]).toMatchObject({
      name: "email",
      value: "ana@example.com",
    });
    expect(kept).toStrictEqual([]);
  });

  it("says a code used or out of time no longer works, and goes back to the email", async () => {
    const door = await atCode({ code: [410, { error: "gone" }] });
    const over = await door.act({ code: "123456", do: "code" });
    expect(over.error).toBe("That code no longer works. Ask for another one.");
    expect(over.fields[0]).toMatchObject({
      name: "email",
      value: "ana@example.com",
    });
    expect(kept).toStrictEqual([]);
  });

  it("asks the name when an invite waits for the email", async () => {
    const join = { by: "Bia", name: "Ana", role: "member" };
    const door = await atCode({ code: [200, { flow: PROVEN, join }] });
    const view = await door.act({ code: "123456", do: "code" });
    expect(view).toMatchObject({ go: { do: "join" } });
    expect(view.text).toMatch(/Bia/u);
    await door.act({ about: "Vendas", do: "join", person: "Ana Prado" });
    expect(sent.at(-1)?.body).toMatchObject({
      about: "Vendas",
      do: "join",
      flow: PROVEN,
      person: "Ana Prado",
    });
    expect(kept).toStrictEqual([[ORIGIN, KEY]]);
  });

  it("says when to try again after too many requests", async () => {
    const door = await atCode({ email: [429, { retryIn: 300 }] });
    expect(door.view().error).toMatch(/5 minutes/u);
    expect(door.view()).toMatchObject({ go: { do: "email" } });
  });

  it("takes no key that doesn't read as one", async () => {
    const door = await atCode({ code: [200, { key: "a b; Domain=x" }] });
    const view = await door.act({ code: "123456", do: "code" });
    expect(view.error).toBeDefined();
    expect(kept).toStrictEqual([]);
  });
});

describe("an invite's link", () => {
  const CODE = "c".repeat(32);

  it("reads as one, from https or this computer only", () => {
    const link = inviteLink(ORIGIN, CODE) ?? "";
    expect(link).toMatch(/^popos:\/\/connect\?/u);
    expect(parsePairing(link)).toStrictEqual({ invite: CODE, origin: ORIGIN });
    expect(parsePairing(`${ORIGIN}/?invite=${CODE}`)).toStrictEqual({
      invite: CODE,
      origin: ORIGIN,
    });
    expect(inviteLink("http://popos.example.com", CODE)).toBeUndefined();
    expect(inviteLink(ORIGIN, "short")).toBeUndefined();
    expect(parsePairing(`http://popos.example.com/?invite=${CODE}`)).toBeNull();
    expect(
      parsePairing(`https://a@popos.example.com/?invite=${CODE}`)
    ).toBeNull();
  });

  it("spends nothing before the name, then brings the key", async () => {
    reply = server({ invite: [200, { by: "Bia", role: "member" }] });
    const door = doorTo();
    await door.openInvite(ORIGIN, CODE);
    expect(changes).toBe(1);
    expect(sent.map(({ method }) => method)).toStrictEqual(["GET"]);
    expect(door.view()).toMatchObject({
      go: { do: "join" },
      host: "popos.example.com",
    });
    reply = server({ "join-invite": [400, { error: "That name is taken" }] });
    const taken = await door.act({ do: "join", person: "Ana" });
    expect(taken.error).toBe("That name is taken");
    expect(taken.fields[0]?.value).toBe("Ana");
    reply = server();
    await door.act({ do: "join", person: "Ana Prado" });
    expect(sent.at(-1)?.body).toMatchObject({ code: CODE, name: "Ana Prado" });
    expect(kept).toStrictEqual([[ORIGIN, KEY]]);
  });

  it("says what they join as, in the server's words and the app's language", async () => {
    const joinsAs = "You join as a Member";
    reply = server({ invite: [200, { by: "Bia", joinsAs, role: "member" }] });
    const door = doorTo();
    await door.openInvite(ORIGIN, CODE);
    expect(door.view().text).toBe(`Bia invited you. ${joinsAs}`);
    const asked = new URL(sent[0]?.url ?? "").searchParams;
    expect(Object.fromEntries(asked)).toStrictEqual({
      invite: CODE,
      lang: "en",
    });
  });

  it("that no longer works says so on the first screen", async () => {
    const door = doorTo(ORIGIN);
    await door.openInvite(ORIGIN, CODE);
    expect(door.view()).toMatchObject({ go: { do: "email" } });
    expect(door.view().error).toMatch(/no longer works/u);
  });
});
