// The operator's SMTP server, over nodemailer. Outside this machine nothing is
// said before TLS with a certificate that checks out. Every step has a limit,
// and nothing in a message can make it read a file or an address.
import { setTimeout } from "node:timers/promises";

import { createTransport } from "nodemailer";

import type { MailConfig } from "../../server/mail-config";
import type { Mail, Mailer } from "./mailer";
import { MailRefusedError } from "./mailer";

const STEP_MS = 15_000;
// Under what the queue holds a message for (email-outbox.ts).
const SEND_MS = 45_000;

// The server's answer that will not change: a wrong address, a refused message.
// A refused sign-in or missing TLS is the operator's to fix, so it is tried again.
function finalAnswer(error: unknown): number | undefined {
  if (!(error instanceof Error)) {
    return undefined;
  }
  const code = "code" in error ? error.code : undefined;
  const responseCode = "responseCode" in error ? error.responseCode : undefined;
  return code !== "EAUTH" &&
    code !== "ETLS" &&
    typeof responseCode === "number" &&
    responseCode >= 500
    ? responseCode
    : undefined;
}

class LateError extends Error {
  readonly code = "ETIMEDOUT";
  override name = "LateError";
}

async function inTime(work: Promise<unknown>): Promise<void> {
  const limit = new AbortController();
  const late = async (): Promise<never> => {
    await setTimeout(SEND_MS, undefined, { ref: false, signal: limit.signal });
    throw new LateError("late");
  };
  try {
    await Promise.race([work, late()]);
  } finally {
    limit.abort();
  }
}

export function smtpMailer(config: MailConfig, brand: string): Mailer {
  const { from, host, password, port, security, user } = config;
  const transport = createTransport({
    connectionTimeout: STEP_MS,
    disableFileAccess: true,
    disableUrlAccess: true,
    dnsTimeout: STEP_MS,
    greetingTimeout: STEP_MS,
    host,
    port,
    requireTLS: security === "starttls",
    secure: security === "tls",
    socketTimeout: STEP_MS,
    ...(security === "none" ? { ignoreTLS: true } : {}),
    ...(user === undefined ? {} : { auth: { pass: password ?? "", user } }),
    tls: { minVersion: "TLSv1.2", rejectUnauthorized: true },
  });
  return {
    close: () => {
      transport.close();
    },
    send: async ({ subject, text, to }: Mail) => {
      try {
        await inTime(
          transport.sendMail({
            envelope: { from, to: [to] },
            from: { address: from, name: brand },
            headers: { "Auto-Submitted": "auto-generated" },
            subject,
            text,
            to: { address: to, name: "" },
          })
        );
      } catch (error) {
        const refused = finalAnswer(error);
        throw refused === undefined
          ? error
          : new MailRefusedError("refused", { cause: refused });
      }
    },
  };
}
