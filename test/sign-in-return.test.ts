// The way back from a service's sign-in, handed from a browser to the desktop
// app: the link (src/shared/sign-in-return.ts), what the app asks the server
// (src/main/finish-sign-in.ts) and what the person hears (src/main/servers.ts).
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { IncomingMessage, Server } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { L } from "../src/shared/lang";
import {
  parseSignInReturn,
  signInReturnLink,
} from "../src/shared/sign-in-return";

const ELECTRON = "electron";
const { showMessageBox } = vi.hoisted(() => ({
  showMessageBox:
    vi.fn<
      (options: {
        detail: string;
        message: string;
      }) => Promise<{ response: number }>
    >(),
}));
// Only what this uses: anything else of Electron fails the test.
vi.doMock(ELECTRON, () => ({ dialog: { showMessageBox } }));
const { Servers } = await import("../src/main/servers");

const heard = (): string[] =>
  showMessageBox.mock.calls.map(([{ detail }]) => detail);

const TEAM = "https://popos.example.com";
const CAME_BACK = new URLSearchParams({
  code: "a+b/c=&d",
  iss: "https://service.example.com",
  state: "state-1",
});
const KEY = "p_first-key";

describe("the link", () => {
  it("carries what the service sent, as it was", () => {
    const link = signInReturnLink(TEAM, CAME_BACK) ?? "";
    expect(link.startsWith("popos://sign-in-return?")).toBeTruthy();
    expect(parseSignInReturn(link)).toStrictEqual({
      code: "a+b/c=&d",
      iss: "https://service.example.com",
      origin: TEAM,
      state: "state-1",
    });
  });

  it("is not offered with nothing to finish, or for a server the app can't reach", () => {
    expect(
      signInReturnLink(TEAM, new URLSearchParams({ state: "state-1" }))
    ).toBeUndefined();
    expect(
      signInReturnLink(TEAM, new URLSearchParams({ code: "code-1" }))
    ).toBeUndefined();
    expect(signInReturnLink(`${TEAM}/os`, CAME_BACK)).toBeUndefined();
  });

  it.each([
    "not a link",
    `popos://connect?url=${TEAM}&code=code-1&state=state-1`,
    `tucano://sign-in-return?url=${TEAM}&code=code-1&state=state-1`,
    "popos://sign-in-return?code=code-1&state=state-1",
    "popos://sign-in-return?url=http://popos.example.com&code=code-1&state=state-1",
    `popos://sign-in-return?url=${TEAM}/os&code=code-1&state=state-1`,
    "popos://sign-in-return?url=https://popos.example.com@evil.example&code=code-1&state=state-1",
    `popos://sign-in-return?url=${TEAM}&code=code-1`,
    `popos://sign-in-return?url=${TEAM}&code=${"c".repeat(4097)}&state=state-1`,
  ])("is refused when it is not one: %s", (link) => {
    expect(parseSignInReturn(link)).toBeUndefined();
  });
});

describe("the app that is handed one", () => {
  let server: Server;
  let origin = "";
  let dir = "";
  let asked: IncomingMessage[] = [];
  let answer = { body: "", status: 200 };
  let show = vi.fn<(id: string) => Promise<void>>();

  const open = async (
    at = origin,
    unseal = (sealed: string): string | null => sealed.replace("sealed:", "")
  ): Promise<void> => {
    const list = new Servers({
      changed: vi.fn<() => void>(),
      dataDir: () => dir,
      seal: (text) => `sealed:${text}`,
      showLocal: vi.fn<() => void>(),
      unseal,
      window: () => null,
    });
    show = vi.spyOn(list, "show").mockResolvedValue();
    await list.openLink(signInReturnLink(at, CAME_BACK) ?? "");
  };

  beforeEach(async () => {
    asked = [];
    showMessageBox.mockReset().mockResolvedValue({ response: 0 });
    server = createServer((req, res) => {
      asked.push(req);
      res.writeHead(answer.status).end(answer.body);
    });
    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", resolve);
    });
    const address = server.address();
    if (typeof address !== "object" || address === null) {
      throw new Error("The server has no address");
    }
    origin = `http://127.0.0.1:${address.port}`;
    dir = mkdtempSync(path.join(tmpdir(), "popos-sign-in-return-"));
    writeFileSync(
      path.join(dir, "servers.json"),
      JSON.stringify([{ id: "s1", origin, token: `sealed:${KEY}` }])
    );
  });
  afterEach(async () => {
    rmSync(dir, { force: true, recursive: true });
    server.closeAllConnections();
    await new Promise((resolve) => {
      server.close(resolve);
    });
  });

  it("finishes it as this computer, with the server on screen", async () => {
    answer = { body: JSON.stringify({ name: "Sentry" }), status: 200 };
    await open();
    expect(show.mock.calls).toStrictEqual([["s1"]]);
    expect(asked).toHaveLength(1);
    expect(asked[0]).toMatchObject({
      headers: { accept: "application/json", cookie: `tucano=${KEY}` },
      method: "GET",
    });
    const { pathname, searchParams } = new URL(asked[0]?.url ?? "", origin);
    expect(pathname).toBe("/connectors/callback");
    expect(Object.fromEntries(searchParams)).toStrictEqual(
      Object.fromEntries(CAME_BACK)
    );
    expect(heard()).toStrictEqual([]);
  });

  it("says why the server refused, and leaves the screen as it was", async () => {
    answer = {
      body: JSON.stringify({ error: "Passou do prazo." }),
      status: 400,
    };
    await open();
    expect(heard()).toStrictEqual(["Passou do prazo."]);
    expect(show).not.toHaveBeenCalled();
  });

  it.each([
    { body: "<h2>Sign in</h2>", status: 401 },
    { body: "<h2>From a proxy</h2>", status: 200 },
    { body: "{}", status: 200 },
    { body: "", status: 503 },
  ])(
    "claims nothing when the answer settles nothing: $status $body",
    async (said) => {
      answer = said;
      await open();
      expect(heard()).toStrictEqual([L("main.servers.signInInDoubt")]);
    }
  );

  it("sends nothing when the access it kept can't be opened", async () => {
    await open(origin, () => null);
    expect(asked).toStrictEqual([]);
    expect(heard()).toStrictEqual([
      L("main.servers.connectAgainWithTheServers"),
    ]);
  });

  it("sends nothing to a server it is not connected to", async () => {
    await open(TEAM);
    expect(asked).toStrictEqual([]);
    expect(show).not.toHaveBeenCalled();
    expect(heard()).toStrictEqual([
      L("main.servers.signInFromElsewhere", { name: "popos.example.com" }),
    ]);
  });
});
