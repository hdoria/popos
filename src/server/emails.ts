// What a server with an SMTP server sends (docs/adr/0013): the codes to sign in,
// each person's own address, the invites, and the queue they all wait in.
import type { Pool } from "pg";

import { smtpMailer } from "../core/mail/smtp";
import { EmailOutbox } from "../core/postgres/email-outbox";
import { emailSecrets } from "../core/postgres/email-secrets";
import { EmailSignIn } from "../core/postgres/email-sign-in";
import { queueInviteEmail } from "../core/postgres/invite-email";
import type { InviteEmails } from "../core/postgres/invite-email";
import { PostgresMyEmail } from "../core/postgres/my-email";
import type { PostgresPeople } from "../core/postgres/people";
import type { MailConfig } from "./mail-config";
import { emailWriter } from "./sign-in-email";

export interface Emails {
  invites?: InviteEmails;
  mine: PostgresMyEmail;
  signIn: EmailSignIn;
  stop: () => Promise<void>;
}

// Never the address or the code: only that a message failed, and why in a word.
const log = (line: string): void => {
  // oxlint-disable-next-line no-console -- the server's log is its output
  console.error(line);
};

export function startEmails(
  pool: Pool,
  o: {
    brand: string;
    installationId: string;
    // Every page with the invites reads them again.
    invited: () => void;
    key: Buffer;
    mail: MailConfig;
    people: PostgresPeople;
    // The address people open, when the operator said it: an invite's message
    // says where to go, and where this process listens means nothing outside.
    site?: string | undefined;
    // This person's own pages read their address again.
    told: (personId: string) => void;
  }
): Emails {
  const secrets = emailSecrets(o.key, o.installationId);
  const { site } = o;
  if (site === undefined) {
    log(
      "[email] invites are not emailed: TUCANO_URL is no address people open"
    );
  }
  const outbox = new EmailOutbox(pool, {
    invited: o.invited,
    log,
    mailer: smtpMailer(o.mail, o.brand),
    secrets,
    told: o.told,
    write: emailWriter(site),
  });
  outbox.start();
  const kick = (): void => {
    outbox.kick();
  };
  return {
    ...(site === undefined
      ? {}
      : {
          invites: {
            kick,
            queue: async (c, invite) =>
              await queueInviteEmail(c, secrets, invite),
          },
        }),
    mine: new PostgresMyEmail(pool, { kick, secrets }),
    signIn: new EmailSignIn(pool, { kick, people: o.people, secrets }),
    stop: async () => {
      await outbox.stop();
    },
  };
}
