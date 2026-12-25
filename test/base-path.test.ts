// A server that answers in a folder of its host (TUCANO_URL=https://acme.example/os, behind a proxy
// that takes the folder off), beside another application at the root: what the browser keeps for it
// stays in the folder. At the root nothing changes. Every name and address here is made up.
import { once } from "node:events";
import { createServer } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { runInNewContext } from "node:vm";

import { describe, expect, it, vi } from "vitest";

import { EmailSignIn } from "../src/core/postgres/email-sign-in";
import {
  brandAt,
  brandIndex,
  DEFAULT_PAGE_BRAND,
  loadServerBrand,
  webManifest,
} from "../src/server/brand";
import type { ServerBrand } from "../src/server/brand";
import { Doors } from "../src/server/guard";
import { cookieFor, pairPost } from "../src/server/pair-http";
import type { PairDoor } from "../src/server/pair-http";
import { invitePage } from "../src/server/people";
import { signInPost } from "../src/server/sign-in-http";
import type { SignInDoor } from "../src/server/sign-in-http";
import { ACCESS_SHIM } from "../src/server/web-shim";
import { basePath, folderOf } from "../src/shared/base-path";
import { readPublicBrand } from "../src/shared/brand";

const HTML =
  '<html lang="pt-BR"><head><link rel="icon" href="./favicon.png" /><title>x</title></head></html>';

const branded = (): ServerBrand => {
  const plain = loadServerBrand({ pageDir: tmpdir() });
  return {
    ...plain,
    icon: { body: Buffer.alloc(1), etag: "abc_1", size: 192 },
    public: {
      ...plain.public,
      custom: true,
      icon: "/brand/icon.png?v=abc_1",
      legal: { terms: "/brand/legal/terms" },
    },
  };
};

// What a door answers a browser's form, behind a proxy with HTTPS.
const posted = async (
  path: string,
  fields: Record<string, string>,
  answer: (req: IncomingMessage, res: ServerResponse) => Promise<void>
): Promise<Response> => {
  const server = createServer((req, res) => {
    void answer(req, res);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (address === null || typeof address === "string") {
    throw new Error("no port");
  }
  const at = `http://127.0.0.1:${address.port}`;
  try {
    return await fetch(`${at}${path}`, {
      body: new URLSearchParams(fields).toString(),
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        origin: at,
        "x-forwarded-proto": "https",
      },
      method: "POST",
      redirect: "manual",
    });
  } finally {
    server.closeAllConnections();
    server.close();
  }
};

// POST /pair, with a one-time code that is good.
const paired = async (base: string): Promise<Response> => {
  const door: PairDoor = {
    base,
    codes: {
      peek: () => ({ person: null }),
      spend: () => ({ madeAt: 1, person: null }),
    },
    doors: new Doors(),
    mint: async () => "key-1",
    nameOf: () => "Ana",
    owner: () => "Ana",
  };
  return await posted("/pair", { code: "one" }, async (req, res) => {
    await pairPost(door, req, res, "10.0.0.1");
  });
};

// POST /sign-in, with a code by email that is good. The database is replaced.
const signedIn = async (base: string): Promise<Response> => {
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the three calls of this door are replaced below
  const emails = Object.create(EmailSignIn.prototype) as EmailSignIn;
  vi.spyOn(emails, "flow").mockResolvedValue(undefined);
  vi.spyOn(emails, "use").mockResolvedValue({ key: "key-2", status: "in" });
  vi.spyOn(emails, "remember").mockResolvedValue("known-1");
  const fields = { code: "123456", do: "code" };
  return await posted("/sign-in", fields, async (req, res) => {
    const door: SignInDoor = {
      base,
      brand: DEFAULT_PAGE_BRAND,
      company: false,
      emails,
      langOf: () => "en",
      me: vi.fn<SignInDoor["me"]>(),
    };
    await signInPost({ door, ip: "10.0.0.1", req, res });
  });
};

// The picture a page shows when its access ends, for this address of the icon.
const lastPicture = (icon: string): string | undefined => {
  interface Made {
    append: () => void;
    src?: string;
    style: Record<string, string>;
    tag: string;
  }
  const made: Made[] = [];
  const document = {
    body: { replaceChildren: () => {} },
    createElement: (tag: string): Made => {
      const node: Made = { append: () => {}, style: {}, tag };
      made.push(node);
      return node;
    },
    documentElement: { lang: "en" },
    getElementById: () => ({
      textContent: JSON.stringify({ icon, name: "Acme" }),
    }),
  };
  const window = { dispatchEvent: () => true };
  runInNewContext(`${ACCESS_SHIM}; access.answer(401)`, {
    document,
    Event,
    window,
  });
  return made.find((node) => node.tag === "img")?.src;
};

describe("the folder of a server's address", () => {
  it("is the root without a folder, and always starts and ends with a slash", () => {
    expect(basePath("https://acme.example")).toBe("/");
    expect(basePath("https://acme.example/")).toBe("/");
    expect(basePath("https://acme.example/os")).toBe("/os/");
    expect(basePath("https://acme.example/os/")).toBe("/os/");
    expect(basePath("https://acme.example/team/os")).toBe("/team/os/");
  });

  it("is the root for no address, or one that is not an address", () => {
    expect(basePath(undefined)).toBe("/");
    expect(basePath("")).toBe("/");
    expect(basePath("acme.example")).toBe("/");
  });

  it("is the root for the addresses that always worked, with slashes at the end or no https:// before the port", () => {
    expect(basePath("https://acme.example//")).toBe("/");
    expect(basePath("acme.example:8443")).toBe("/");
    expect(basePath("localhost:7337")).toBe("/");
    expect(basePath("https://acme.example/os//")).toBe("/os/");
  });

  it("refuses a folder without https:// in front, instead of taking it for the root", () => {
    for (const address of [
      "acme.example/os",
      "acme.example:8443/os/",
      "localhost:7337/os",
      "//acme.example/os",
      "ftp://acme.example/os",
      "https//acme.example/os",
      "https://acme.example:99999/os",
    ]) {
      expect(() => basePath(address)).toThrow(
        `TUCANO_URL: ${address} has a folder, and isn't a whole address, with https:// in front`
      );
    }
    for (const address of ["acme.example/", "acme.example:8443//"]) {
      expect(basePath(address)).toBe("/");
    }
  });

  it("refuses what could leave the cookie, the header or the page it goes into", () => {
    for (const path of ["/a;b", "/a,b", "//evil.example", "/a%22b", "/v1.2"]) {
      expect(() => basePath(`https://acme.example${path}`)).toThrow(
        /TUCANO_URL/u
      );
    }
  });

  it("is the page's own, for the link of an invite", () => {
    expect(folderOf("/")).toBe("/");
    expect(folderOf("/index.html")).toBe("/");
    expect(folderOf("/os/")).toBe("/os/");
    expect(folderOf("/os/index.html")).toBe("/os/");
  });
});

describe("what the browser keeps", () => {
  it("the cookie of a sign-in is only sent inside the folder", async () => {
    const inFolder = await paired("/os/");
    expect(inFolder.status).toBe(302);
    expect(inFolder.headers.get("location")).toBe("/os/");
    expect(inFolder.headers.get("set-cookie")).toMatch(
      /^tucano-folder=key-1; HttpOnly; SameSite=Lax; Path=\/os\/; Max-Age=\d+; Secure$/u
    );
    const atRoot = await paired("/");
    expect(atRoot.status).toBe(302);
    expect(atRoot.headers.get("location")).toBe("/");
    expect(atRoot.headers.get("set-cookie")).toMatch(
      /^tucano=key-1; HttpOnly; SameSite=Lax; Path=\/; /u
    );
    expect(cookieFor({ headers: {} }, "k", "/")).toContain("; Path=/; ");
  });

  it.each([
    ["/", "tucano"],
    ["/os/", "tucano-folder"],
  ])("so is the cookie of a sign-in by email, in %s", async (base, name) => {
    const answer = await signedIn(base);
    expect(answer.status).toBe(303);
    expect(answer.headers.get("location")).toBe("./");
    const [key] = answer.headers.getSetCookie();
    expect(
      key?.startsWith(`${name}=key-2; HttpOnly; SameSite=Lax; `)
    ).toBeTruthy();
    expect(key).toContain(`; Path=${base}; `);
  });

  it("the web app opens and stays in the folder", () => {
    const manifest: unknown = JSON.parse(
      webManifest(brandAt(branded(), "/os/"))
    );
    expect(manifest).toMatchObject({
      icons: [{ src: "/os/brand/icon.png?v=abc_1" }],
      id: "/os/",
      scope: "/os/",
      start_url: "/os/",
    });
    expect(JSON.parse(webManifest(branded()))).toMatchObject({
      icons: [{ src: "/brand/icon.png?v=abc_1" }],
      id: "/",
      scope: "/",
      start_url: "/",
    });
  });

  it("the page reads the brand from the folder, and the brand itself stays as it was", () => {
    const brand = branded();
    const page = brandIndex(HTML, brandAt(brand, "/os/"));
    expect(page).toContain(
      '<link rel="manifest" href="/os/manifest.webmanifest" />'
    );
    expect(page).toContain('href="/os/brand/icon.png?v=abc_1"');
    expect(brand.public.icon).toBe("/brand/icon.png?v=abc_1");
    expect(brandAt(brand, "/").public).toStrictEqual(brand.public);
    expect(brandIndex(HTML, brandAt(brand, "/"))).toBe(brandIndex(HTML, brand));
  });
});

describe("the brand a page takes", () => {
  it("comes from this server, at its root or in a folder", () => {
    for (const base of ["/", "/os/"]) {
      const { icon, legal } = brandAt(branded(), base).public;
      expect(readPublicBrand(brandAt(branded(), base).public)).toMatchObject({
        icon,
        legal,
      });
      expect(lastPicture(icon!)).toBe(icon);
    }
  });

  it("never comes from another one", () => {
    for (const icon of [
      "//evil.example/brand/icon.png",
      "//evil/brand/icon.png?v=a",
      "https://evil.example/brand/icon.png?v=a",
      "/os/../brand/icon.png?v=a",
    ]) {
      expect(readPublicBrand({ ...branded().public, icon }).icon).toBeNull();
      expect(lastPicture(icon)).toBeUndefined();
    }
    expect(
      readPublicBrand({
        ...branded().public,
        legal: { terms: "//evil/brand/legal/terms" },
      }).legal
    ).toStrictEqual({});
  });
});

describe("a dead invite", () => {
  it("goes back to this server, not to the root of its host", () => {
    const page = invitePage({ code: "x", info: {}, lang: "en", owner: "Ana" });
    expect(page).toContain('<a href="./">');
    expect(page).not.toContain('href="/"');
  });
});
