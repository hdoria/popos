// Signing in by email on a server with an SMTP server (docs/adr/0013): the
// codes, each person's own address, and the queue that sends what they ask for.
import type { Pool } from "pg";

import { smtpMailer } from "../core/mail/smtp";
import { EmailOutbox } from "../core/postgres/email-outbox";
import { emailSecrets } from "../core/postgres/email-secrets";
import { EmailSignIn } from "../core/postgres/email-sign-in";
import { PostgresMyEmail } from "../core/postgres/my-email";
import type { PostgresPeople } from "../core/postgres/people";
import type { MailConfig } from "./mail-config";
import { emailText } from "./sign-in-email";

export interface Emails {
  mine: PostgresMyEmail;
  signIn: EmailSignIn;
  stop: () => Promise<void>;
}

export function startEmails(
  pool: Pool,
  o: {
    brand: string;
    installationId: string;
    key: Buffer;
    mail: MailConfig;
    people: PostgresPeople;
    // This person's own pages read their address again.
    told: (personId: string) => void;
  }
): Emails {
  const secrets = emailSecrets(o.key, o.installationId);
  const outbox = new EmailOutbox(pool, {
    log: (line) => {
      // Never the address or the code: only that a message failed, and why in a word.
      // oxlint-disable-next-line no-console -- the server's log is its output
      console.error(line);
    },
    mailer: smtpMailer(o.mail, o.brand),
    secrets,
    told: o.told,
    write: emailText,
  });
  outbox.start();
  const kick = (): void => {
    outbox.kick();
  };
  return {
    mine: new PostgresMyEmail(pool, { kick, secrets }),
    signIn: new EmailSignIn(pool, { kick, people: o.people, secrets }),
    stop: async () => {
      await outbox.stop();
    },
  };
}
