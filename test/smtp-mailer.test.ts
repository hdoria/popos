// The SMTP adapter (src/core/mail/smtp.ts) against a server on 127.0.0.1:
// nothing is said before TLS with a certificate that checks out, and an answer
// that will not change is told apart from one that may.
import { readFileSync } from "node:fs";
import path from "node:path";

import { afterEach, expect, test } from "vitest";

import type { Mailer } from "../src/core/mail/mailer";
import { MailRefusedError } from "../src/core/mail/mailer";
import { smtpMailer } from "../src/core/mail/smtp";
import type { MailConfig } from "../src/server/mail-config";
import { fakeSmtp } from "./helpers/fake-smtp";
import type { FakeSmtp } from "./helpers/fake-smtp";

const fixture = (name: string): string =>
  readFileSync(path.join(import.meta.dirname, "fixtures", name), "utf-8");
const PAIR = { cert: fixture("test-root.crt"), key: fixture("test-root.key") };
const MAIL = {
  subject: "Seu código",
  text: "Olá\n\n012345\n",
  to: "ana@example.com",
};

let server: FakeSmtp | undefined;
let mailer: Mailer | undefined;

async function against(
  options: Parameters<typeof fakeSmtp>[0],
  security: MailConfig["security"]
) {
  const smtp = await fakeSmtp(options);
  server = smtp;
  mailer = smtpMailer(
    {
      from: "popos@example.com",
      host: "127.0.0.1",
      password: "hush",
      port: smtp.port,
      security,
      user: "popos",
    },
    "PopOS"
  );
  return { mailer, smtp };
}

afterEach(async () => {
  mailer?.close();
  await server?.close();
});

test("hands the message over as it is written", async () => {
  const { mailer: to, smtp } = await against({}, "none");
  await to.send(MAIL);
  expect(smtp.mails).toStrictEqual([
    {
      code: "012345",
      from: "popos@example.com",
      subject: MAIL.subject,
      text: MAIL.text.trimEnd(),
      to: MAIL.to,
    },
  ]);
});

test.each([
  ["offers no TLS", {}, /TLS/u],
  [
    "has a certificate nobody vouches for",
    { starttls: true, tls: PAIR },
    /certificate/u,
  ],
])(
  "says neither the password nor the message to a server that %s",
  async (_what, options, why) => {
    const { mailer: to, smtp } = await against(options, "starttls");
    await expect(to.send(MAIL)).rejects.toThrow(why);
    expect(smtp.mails).toHaveLength(0);
    expect(smtp.heard.join("\n")).not.toMatch(/AUTH|MAIL|RCPT/u);
  }
);

test("tells a final answer from one that may change", async () => {
  const { mailer: to, smtp } = await against({}, "none");
  smtp.refuse("550 no such box ana@example.com");
  await expect(to.send(MAIL)).rejects.toBeInstanceOf(MailRefusedError);
  await expect(to.send(MAIL)).rejects.not.toThrow("ana@example.com");
  smtp.refuse("451 later");
  await expect(to.send(MAIL)).rejects.not.toBeInstanceOf(MailRefusedError);
  // Taken, and gone before it said so: it went, and nobody here knows.
  smtp.refuse(undefined);
  smtp.hangUp(true);
  await expect(to.send(MAIL)).rejects.not.toBeInstanceOf(MailRefusedError);
  expect(smtp.mails).toHaveLength(1);
});
