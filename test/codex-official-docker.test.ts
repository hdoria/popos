// The published Codex, signed in to a made-up ChatGPT account, in the server's
// container and with a stand-in for OpenAI at its own names (chatgpt.com and
// auth.openai.com): what a workspace sends, a sign-in from its page to its
// record, one renewed as its reply is stopped. Needs Docker and openssl, and
// runs only with CONFINED_PROOF=1 and CODEX_PROGRAM, the path of the published
// program for Linux.
import { execFileSync } from "node:child_process";
import { chmodSync, writeFileSync } from "node:fs";
import path from "node:path";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { serverContainer } from "./helpers/server-container";
import type { ServerContainer } from "./helpers/server-container";

const { CODEX_PROGRAM: codex = "", CONFINED_PROOF: proof } = process.env;

const CNF = `[req]
distinguished_name = dn
prompt = no
[dn]
CN = popos test
[ca]
basicConstraints = critical, CA:TRUE
keyUsage = critical, keyCertSign, cRLSign
subjectKeyIdentifier = hash
[leaf]
basicConstraints = critical, CA:FALSE
extendedKeyUsage = serverAuth
subjectAltName = DNS:chatgpt.com, DNS:*.chatgpt.com, DNS:openai.com, DNS:*.openai.com, DNS:*.example
`;

// An authority of the test's own and a certificate for OpenAI's names, which
// nothing outside the container is ever given.
function certificates(dir: string): void {
  const ssl = (args: string): void => {
    execFileSync("openssl", args.split(" "), { cwd: dir, stdio: "pipe" });
  };
  writeFileSync(path.join(dir, "x.cnf"), CNF);
  ssl(
    "req -x509 -newkey rsa:2048 -nodes -days 2 -config x.cnf -extensions ca -keyout ca.key -out ca.pem"
  );
  ssl(
    "req -new -newkey rsa:2048 -nodes -config x.cnf -keyout leaf.key -out leaf.csr"
  );
  ssl(
    "x509 -req -in leaf.csr -CA ca.pem -CAkey ca.key -CAcreateserial -days 2 -extfile x.cnf -extensions leaf -out leaf.pem"
  );
  writeFileSync(path.join(dir, "resolv.conf"), "nameserver 127.0.0.1\n");
  for (const file of ["ca.pem", "leaf.key", "leaf.pem", "resolv.conf"]) {
    chmodSync(path.join(dir, file), 0o644);
  }
}

describe.skipIf(proof !== "1" || codex === "")(
  "the published Codex and OpenAI's own addresses",
  () => {
    let container: ServerContainer | undefined;
    const inside = (how: string): unknown =>
      JSON.parse(
        container?.run(
          [how],
          [
            "--volume",
            `${codex}:/program:ro`,
            "--volume",
            `${container?.dir}/resolv.conf:/etc/resolv.conf:ro`,
          ]
        ) ?? "null"
      );

    beforeAll(async () => {
      container = await serverContainer("codex-official-driver.ts");
      certificates(container.dir);
    }, 60_000);

    afterAll(() => {
      container?.close();
    });

    it("sends nothing through an account whose workspace sets how it runs", () => {
      const nothing = { ran: false, sent: 0, strangers: [] };
      expect(inside("workspace")).toStrictEqual({
        business: { ...nothing, answer: "answered", bundle: true, sent: 1 },
        hook: { ...nothing, answer: "managed", bundle: true },
        otel: { ...nothing, answer: "managed", bundle: true },
        // One person's own plan is sent none.
        plus: { ...nothing, answer: "answered", bundle: false, sent: 1 },
        silent: { ...nothing, answer: "unavailable", bundle: true },
      });
    }, 180_000);

    it("signs in at the page, and refuses there what could never answer", () => {
      const refused = { kept: 0, left: "declined", revoked: 0 };
      expect(inside("signIn")).toMatchObject({
        403: refused,
        404: refused,
        500: refused,
        answer: "answered",
        business: { kept: 1, left: "done", revoked: 0 },
        managed: { kept: 0, left: "managed", revoked: 1 },
        plus: { kept: 1, left: "done", revoked: 0 },
      });
    }, 180_000);

    // Codex leaves with 0 when it is ended, whatever it was doing.
    it("keeps nothing of a sign-in given up while it was being made", () => {
      expect(inside("stopped")).toStrictEqual({
        giving: { recorded: false, revoked: 0 },
        written: { recorded: false, revoked: 1 },
      });
    }, 180_000);

    it("runs with nothing a call before it left in the folder", () => {
      expect(inside("planted")).toStrictEqual({
        answer: "answered",
        left: [],
        planted: false,
        sent: 1,
        strangers: [],
      });
    }, 180_000);

    it("keeps a sign-in it was renewing when its reply was stopped", () => {
      const said = inside("renewal");
      expect(said).toMatchObject({
        first: "unavailable",
        next: "answered",
        // The person waits for nothing of it.
        prompt: true,
        renewed: 1,
      });
    }, 180_000);
  }
);
