// What the sign-in emails say, in the language of whoever asked. Plain text, no
// link and nothing anyone typed: whoever asks for a code picks the address, so
// a word of theirs in here would reach a stranger under this server's name.
import type { Mail } from "../core/mail/mailer";
import type { EmailSays } from "../core/postgres/email-outbox";
import { inLang, L } from "../shared/lang";
import { browserName } from "./pair-codes";

const APP_ON: Record<string, string> = {
  darwin: "macOS",
  linux: "Linux",
  win32: "Windows",
};

// Which device asked, always from a fixed list.
export const askedFrom = {
  app: (platform: unknown, product: string): string =>
    [
      product,
      typeof platform === "string" && Object.hasOwn(APP_ON, platform)
        ? APP_ON[platform]
        : undefined,
    ]
      .filter((word) => word !== undefined)
      .join(" · "),
  browser: (userAgent: string | undefined): string =>
    browserName(userAgent ?? ""),
};

const paragraphs = (...of: readonly string[]): string => `${of.join("\n\n")}\n`;

const write = {
  changed: () => ({
    subject: L("server.email.changedSubject"),
    text: paragraphs(
      L("server.email.changed"),
      L("server.email.changedNotYou")
    ),
  }),
  confirm: ({ code = "", device }: EmailSays) => ({
    subject: L("server.email.confirmSubject"),
    text: paragraphs(
      L("server.email.confirm"),
      code,
      L("server.email.codeRules", { device }),
      L("server.email.confirmNotYou")
    ),
  }),
  "sign-in": ({ code = "", device }: EmailSays) => ({
    subject: L("server.email.signInSubject"),
    text: paragraphs(
      L("server.email.signIn"),
      code,
      L("server.email.codeRules", { device }),
      L("server.email.signInNotYou")
    ),
  }),
};

export const emailText = (says: EmailSays): Omit<Mail, "to"> =>
  inLang(says.lang, () => write[says.kind](says));
