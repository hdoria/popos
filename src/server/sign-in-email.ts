// What the emails say, the codes in the language of whoever asked. Plain text,
// no link that signs in and nothing anyone typed: whoever asks for a code or
// makes an invite picks the address, so a word of theirs in here would reach a
// stranger under this server's name.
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

type Said = EmailSays & { site: string };

const write = {
  changed: () => ({
    subject: L("server.email.changedSubject"),
    text: paragraphs(
      L("server.email.changed"),
      L("server.email.changedNotYou")
    ),
  }),
  confirm: ({ code = "", device = "" }: Said) => ({
    subject: L("server.email.confirmSubject"),
    text: paragraphs(
      L("server.email.confirm"),
      code,
      L("server.email.codeRules", { device }),
      L("server.email.confirmNotYou")
    ),
  }),
  invite: ({ site }: Said) => ({
    subject: L("server.email.inviteSubject"),
    text: paragraphs(
      L("server.email.invite"),
      site,
      L("server.email.inviteHow"),
      L("server.email.inviteNotYou")
    ),
  }),
  "sign-in": ({ code = "", device = "" }: Said) => ({
    subject: L("server.email.signInSubject"),
    text: paragraphs(
      L("server.email.signIn"),
      code,
      L("server.email.codeRules", { device }),
      L("server.email.signInNotYou")
    ),
  }),
};

// `site`: the address people open, which only an invite needs.
export const emailText = (says: EmailSays, site = ""): Omit<Mail, "to"> =>
  inLang(says.lang, () => write[says.kind]({ ...says, site }));

// The messages of a server people open at `site`. Without one there is no
// invite to write: it would say to open nothing.
export const emailWriter =
  (site: string | undefined) =>
  (says: EmailSays): Omit<Mail, "to"> | undefined =>
    says.kind === "invite" && site === undefined
      ? undefined
      : emailText(says, site);
